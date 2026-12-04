#!/usr/bin/env python3
from __future__ import annotations

import base64
import io
import json
import secrets
import tarfile
import time
from pathlib import Path

import paramiko
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ed25519


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_ORIGIN = "https://v5-captcha.oxygenai.top"
HOST = "154.219.110.138"
USER = "root"
SSH_KEY = Path(r"C:\Users\Sails\.ssh\opencode_hk_tunnel")
REMOTE_ROOT = "/opt/oxygenchallenge-v5-test"
REMOTE_ARCHIVE = "/tmp/oxygenchallenge-v5-test.tar.gz"
PRIVATE_STATE = ROOT / "_devdocs" / "v5-test-deployment.local.json"
EDGE_PRIVATE = ROOT / "_devdocs" / "v5-test-edge-private.pem"


def random_base64(bytes_count: int) -> str:
    return base64.b64encode(secrets.token_bytes(bytes_count)).decode("ascii")


def ensure_edge_key() -> tuple[str, str, str]:
    key_id = "edge-hk-test-01"
    node_id = "edge-hk-test-01"
    if PRIVATE_STATE.exists() and EDGE_PRIVATE.exists():
        state = json.loads(PRIVATE_STATE.read_text(encoding="utf-8"))
        if (
            state.get("edgeKeyId") == key_id
            and state.get("edgeNodeId") == node_id
            and state.get("edgePrivateKeyPath") == str(EDGE_PRIVATE)
        ):
            private_key = serialization.load_pem_private_key(
                EDGE_PRIVATE.read_bytes(),
                password=None,
            )
            public_der = private_key.public_key().public_bytes(
                serialization.Encoding.DER,
                serialization.PublicFormat.SubjectPublicKeyInfo,
            )
            return key_id, node_id, base64.urlsafe_b64encode(public_der).decode().rstrip("=")

    private_key = ed25519.Ed25519PrivateKey.generate()
    public_der = private_key.public_key().public_bytes(
        serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    private_pem = private_key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    EDGE_PRIVATE.write_bytes(private_pem)
    return key_id, node_id, base64.urlsafe_b64encode(public_der).decode().rstrip("=")


def load_or_create_secrets() -> dict[str, str]:
    if PRIVATE_STATE.exists():
        state = json.loads(PRIVATE_STATE.read_text(encoding="utf-8"))
    else:
        state = {}
    state.setdefault("siteKey", "oc_v5_test")
    state.setdefault("siteSecret", secrets.token_urlsafe(32))
    state.setdefault("tokenSeedBase64", random_base64(32))
    state.setdefault("clearanceSecret", secrets.token_urlsafe(48))
    if state.get("origin") in (None, "https://v5.captcha.oxygenai.top"):
        state["origin"] = DEFAULT_ORIGIN
    state.setdefault("edgeKeyId", "edge-hk-test-01")
    state.setdefault("edgeNodeId", "edge-hk-test-01")
    state["edgePrivateKeyPath"] = str(EDGE_PRIVATE)
    return state


def merge_existing_sites(
    sftp: paramiko.SFTPClient,
    sites: list[dict[str, object]],
    env_lines: list[str],
) -> list[dict[str, object]]:
    try:
        with sftp.file(f"{REMOTE_ROOT}/.env", "r") as remote_env:
            current_env = remote_env.read().decode("utf-8")
    except IOError:
        return sites

    preserved_keys = {
        "OXY_V5_EDGE_KEYS_JSON",
        "OXY_V5_EDGE_REQUIRED",
        "OXY_V5_SHIELD_REQUIRED",
        "OXY_V5_ROLLOUT_MODE",
        "OXY_V5_ROLLOUT_JSON",
        "OXY_V5_BAN_ENABLED",
        "OXY_V5_AUDIT_RETENTION_DAYS",
    }
    existing_values = {
        line.split("=", 1)[0].strip(): line.split("=", 1)[1]
        for line in current_env.splitlines()
        if "=" in line and not line.lstrip().startswith("#")
    }
    for index, line in enumerate(env_lines):
        key = line.split("=", 1)[0].strip()
        if key in preserved_keys and key in existing_values:
            env_lines[index] = f"{key}={existing_values[key]}"
    raw_sites = next(
        (
            line.split("=", 1)[1]
            for line in current_env.splitlines()
            if line.startswith("OXY_SITES_JSON=")
        ),
        None,
    )
    if raw_sites is None:
        return sites
    try:
        existing = json.loads(raw_sites)
    except json.JSONDecodeError as error:
        raise RuntimeError("existing OXY_SITES_JSON is not valid JSON") from error
    if not isinstance(existing, list):
        raise RuntimeError("existing OXY_SITES_JSON must be an array")

    merged = list(sites)
    seen = {
        site["key"]
        for site in merged
        if isinstance(site.get("key"), str) and site["key"]
    }
    for site in existing:
        if not isinstance(site, dict):
            raise RuntimeError("existing OXY_SITES_JSON contains a non-object entry")
        key = site.get("key")
        if not isinstance(key, str) or not key:
            raise RuntimeError("existing OXY_SITES_JSON contains a site without a key")
        if key not in seen:
            merged.append(site)
            seen.add(key)
    return merged


def archive_project() -> io.BytesIO:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as output:
        for name in ("dist", "package.json", "package-lock.json"):
            output.add(ROOT / name, arcname=name)
        output.add(
            ROOT / "systemd" / "oxygenchallenge-v5-test.service",
            arcname="systemd/oxygenchallenge-v5-test.service",
        )
    buffer.seek(0)
    return buffer


def main() -> None:
    state = load_or_create_secrets()
    edge_key_id, edge_node_id, edge_public_key = ensure_edge_key()
    state["edgeKeyId"] = edge_key_id
    state["edgeNodeId"] = edge_node_id
    PRIVATE_STATE.write_text(json.dumps(state, indent=2), encoding="utf-8")

    sites = [
        {
            "key": state["siteKey"],
            "secret": state["siteSecret"],
            "origins": [
                state["origin"],
                "http://127.0.0.1:8795",
            ],
            "actions": ["submit", "authorize", "login"],
        }
    ]
    edge_keys = {
        edge_key_id: {
            "nodeId": edge_node_id,
            "publicKey": edge_public_key,
            "status": "active",
        }
    }
    env_lines = [
        "NODE_ENV=production",
        "HOST=127.0.0.1",
        "PORT=8795",
        f"PUBLIC_ORIGIN={state['origin']}",
        f"OXY_TOKEN_SEED_BASE64={state['tokenSeedBase64']}",
        f"OXY_SITES_JSON={json.dumps(sites, separators=(',', ':'))}",
        "OXY_PLATFORM_DATA_FILE=.data/platform.json",
        "OXY_V5_ENABLED=true",
        f"OXY_V5_PUBLIC_ORIGIN={state['origin']}",
        "OXY_V5_DATABASE_FILE=.data/v5.sqlite",
        f"OXY_V5_CLEARANCE_SECRET={state['clearanceSecret']}",
        "OXY_V5_TEST_MODE=true",
        "OXY_V5_AUDIT_RETENTION_DAYS=30",
        "OXY_V5_EDGE_REQUIRED=false",
        "OXY_V5_SHIELD_REQUIRED=false",
        "OXY_V5_ROLLOUT_MODE=enforce",
        "OXY_V5_ROLLOUT_JSON={}",
        f"OXY_V5_EDGE_KEYS_JSON={json.dumps(edge_keys, separators=(',', ':'))}",
        "OXY_V5_BAN_ENABLED=true",
        "OXY_V5_OBSERVE_THRESHOLD=20",
        "OXY_V5_CHALLENGE_THRESHOLD=40",
        "OXY_V5_ALLOW_TRUST_THRESHOLD=45",
        "OXY_V5_BAN_TRUST_THRESHOLD=25",
        "OXY_V5_MIN_CHALLENGE_STEPS=3",
        "OXY_V5_MAX_CHALLENGE_STEPS=8",
        "OXY_V5_TEST_CHALLENGE_TYPES=human_check,semantic_pick,rotate_align",
        "LOG_LEVEL=info",
    ]
    env_data = "\n".join(env_lines) + "\n"

    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    client.connect(
        HOST,
        username=USER,
        key_filename=str(SSH_KEY),
        look_for_keys=False,
        allow_agent=False,
        timeout=20,
        banner_timeout=20,
        auth_timeout=20,
    )
    try:
        sftp = client.open_sftp()
        sftp.get_channel().settimeout(180)
        try:
            sites = merge_existing_sites(sftp, sites, env_lines)
            for index, line in enumerate(env_lines):
                if line.startswith("OXY_SITES_JSON="):
                    env_lines[index] = (
                        f"OXY_SITES_JSON={json.dumps(sites, separators=(',', ':'))}"
                    )
                    break
            env_data = "\n".join(env_lines) + "\n"
            archive = archive_project()
            sftp.putfo(
                archive,
                REMOTE_ARCHIVE,
                file_size=archive.getbuffer().nbytes,
                confirm=True,
            )
            with sftp.file("/tmp/oxygenchallenge-v5-test.env", "w") as remote_env:
                remote_env.write(env_data)
            sftp.chmod("/tmp/oxygenchallenge-v5-test.env", 0o600)
        finally:
            sftp.close()

        timestamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
        unit_source = "/tmp/oxygenchallenge-v5-test/systemd/oxygenchallenge-v5-test.service"
        command = f"""
set -euo pipefail
root="{REMOTE_ROOT}"
dist_backup="$root/dist.backup-{timestamp}"
env_backup="$root/.env.backup-{timestamp}"
package_backup="$root/package.json.backup-{timestamp}"
lock_backup="$root/package-lock.json.backup-{timestamp}"
unit_backup="/etc/systemd/system/oxygenchallenge-v5-test.service.backup-{timestamp}"
id -u oxygenchallenge-v5 >/dev/null 2>&1 || \
  useradd --system --home-dir {REMOTE_ROOT} --shell /usr/sbin/nologin oxygenchallenge-v5
install -d -o oxygenchallenge-v5 -g oxygenchallenge-v5 -m 0750 "$root"
install -d -o oxygenchallenge-v5 -g oxygenchallenge-v5 -m 0750 "$root/.data"
rm -rf /tmp/oxygenchallenge-v5-test
mkdir -p /tmp/oxygenchallenge-v5-test
tar -xzf {REMOTE_ARCHIVE} -C /tmp/oxygenchallenge-v5-test
chown -R oxygenchallenge-v5:oxygenchallenge-v5 /tmp/oxygenchallenge-v5-test
if [ -d "$root/dist" ]; then mv "$root/dist" "$dist_backup"; fi
if [ -f "$root/.env" ]; then cp -a "$root/.env" "$env_backup"; fi
if [ -f "$root/package.json" ]; then cp -a "$root/package.json" "$package_backup"; fi
if [ -f "$root/package-lock.json" ]; then cp -a "$root/package-lock.json" "$lock_backup"; fi
if [ -f /etc/systemd/system/oxygenchallenge-v5-test.service ]; then
  cp -a /etc/systemd/system/oxygenchallenge-v5-test.service "$unit_backup"
fi
rollback() {{
  set +e
  if [ -d "$root/dist" ]; then mv "$root/dist" "$root/dist.failed-v5-{timestamp}"; fi
  if [ -d "$dist_backup" ]; then mv "$dist_backup" "$root/dist"; fi
  if [ -f "$env_backup" ]; then install -o oxygenchallenge-v5 -g oxygenchallenge-v5 -m 0600 "$env_backup" "$root/.env"; fi
  if [ -f "$package_backup" ]; then install -o oxygenchallenge-v5 -g oxygenchallenge-v5 -m 0640 "$package_backup" "$root/package.json"; fi
  if [ -f "$lock_backup" ]; then install -o oxygenchallenge-v5 -g oxygenchallenge-v5 -m 0640 "$lock_backup" "$root/package-lock.json"; fi
  if [ -f "$unit_backup" ]; then install -m 0644 "$unit_backup" /etc/systemd/system/oxygenchallenge-v5-test.service; fi
  systemctl daemon-reload
  systemctl restart oxygenchallenge-v5-test.service || true
}}
trap 'status=$?; if [ "$status" -ne 0 ]; then rollback; fi' EXIT
mv /tmp/oxygenchallenge-v5-test/dist "$root/dist"
install -o oxygenchallenge-v5 -g oxygenchallenge-v5 -m 0644 \
  /tmp/oxygenchallenge-v5-test/package.json "$root/package.json"
install -o oxygenchallenge-v5 -g oxygenchallenge-v5 -m 0644 \
  /tmp/oxygenchallenge-v5-test/package-lock.json "$root/package-lock.json"
install -o oxygenchallenge-v5 -g oxygenchallenge-v5 -m 0600 \
  /tmp/oxygenchallenge-v5-test.env "$root/.env"
install -m 0644 {unit_source} /etc/systemd/system/oxygenchallenge-v5-test.service
chown -R oxygenchallenge-v5:oxygenchallenge-v5 "$root/dist"
if [ ! -d "$root/node_modules" ]; then
  su -s /bin/bash oxygenchallenge-v5 -c \
    "cd $root && HOME=$root npm ci --omit=dev --no-audit --no-fund"
fi
systemctl daemon-reload
systemctl enable oxygenchallenge-v5-test.service
systemctl restart oxygenchallenge-v5-test.service
for _ in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:8795/healthz >/dev/null; then break; fi
  sleep 1
done
curl -fsS http://127.0.0.1:8795/healthz
curl -fsS http://127.0.0.1:8795/v5/meta
systemctl is-active oxygenchallenge-v5-test.service
trap - EXIT
rm -f {REMOTE_ARCHIVE} /tmp/oxygenchallenge-v5-test.env
rm -rf /tmp/oxygenchallenge-v5-test
"""
        _, stdout, stderr = client.exec_command(command, timeout=300)
        output = stdout.read().decode("utf-8", "replace")
        error = stderr.read().decode("utf-8", "replace")
        status = stdout.channel.recv_exit_status()
        print(output)
        if error.strip():
            print(error)
        if status != 0:
            raise SystemExit(status)
        print(f"v5 test service deployed to {REMOTE_ROOT}:8795")
    finally:
        client.close()


if __name__ == "__main__":
    main()

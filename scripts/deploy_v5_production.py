#!/usr/bin/env python3
from __future__ import annotations

import io
import json
import secrets
import tarfile
import time
from pathlib import Path

import paramiko


ROOT = Path(__file__).resolve().parents[1]
HOST = "154.219.110.138"
USER = "root"
SSH_KEY = Path(r"C:\Users\Sails\.ssh\opencode_hk_tunnel")
REMOTE_ROOT = "/opt/oxygenchallenge"
REMOTE_ARCHIVE = "/tmp/oxygenchallenge-v5-production.tar.gz"
REMOTE_ENV = "/tmp/oxygenchallenge-v5-production.env"
PRIVATE_STATE = ROOT / "_devdocs" / "v5-production-deployment.local.json"

V5_KEYS = {
    "OXY_V5_ENABLED",
    "OXY_V5_PUBLIC_ORIGIN",
    "OXY_V5_DATABASE_FILE",
    "OXY_V5_CLEARANCE_SECRET",
    "OXY_V5_AUDIT_RETENTION_DAYS",
    "OXY_V5_EDGE_KEYS_JSON",
    "OXY_V5_EDGE_REQUIRED",
    "OXY_V5_SHIELD_REQUIRED",
    "OXY_V5_ROLLOUT_MODE",
    "OXY_V5_ROLLOUT_JSON",
    "OXY_V5_BAN_ENABLED",
    "OXY_V5_TEST_MODE",
    "OXY_V5_TEST_CHALLENGE_TYPES",
    "OXY_V5_OBSERVE_THRESHOLD",
    "OXY_V5_CHALLENGE_THRESHOLD",
    "OXY_V5_ALLOW_TRUST_THRESHOLD",
    "OXY_V5_BAN_TRUST_THRESHOLD",
    "OXY_V5_MIN_CHALLENGE_STEPS",
    "OXY_V5_MAX_CHALLENGE_STEPS",
}


def load_state() -> dict[str, str]:
    if PRIVATE_STATE.exists():
        state = json.loads(PRIVATE_STATE.read_text(encoding="utf-8"))
    else:
        state = {}
    state.setdefault("clearanceSecret", secrets.token_urlsafe(48))
    state.setdefault("origin", "https://captcha.oxygenai.top")
    PRIVATE_STATE.write_text(json.dumps(state, indent=2), encoding="utf-8")
    return state


def archive_project() -> io.BytesIO:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as output:
        for name in ("dist", "package.json", "package-lock.json"):
            output.add(ROOT / name, arcname=name)
    buffer.seek(0)
    return buffer


def merged_env(existing: str, state: dict[str, str]) -> str:
    existing_values = {
        line.split("=", 1)[0].strip(): line.split("=", 1)[1]
        for line in existing.splitlines()
        if "=" in line and not line.lstrip().startswith("#")
    }
    values = {
        "OXY_V5_ENABLED": "true",
        "OXY_V5_PUBLIC_ORIGIN": state["origin"],
        "OXY_V5_DATABASE_FILE": "/opt/oxygenchallenge/data/v5.sqlite",
        "OXY_V5_CLEARANCE_SECRET": state["clearanceSecret"],
        "OXY_V5_AUDIT_RETENTION_DAYS": "30",
        "OXY_V5_EDGE_KEYS_JSON": "{}",
        "OXY_V5_EDGE_REQUIRED": "false",
        "OXY_V5_SHIELD_REQUIRED": "false",
        "OXY_V5_ROLLOUT_MODE": "shadow",
        "OXY_V5_ROLLOUT_JSON": "{}",
        "OXY_V5_BAN_ENABLED": "false",
        "OXY_V5_TEST_MODE": "false",
        "OXY_V5_TEST_CHALLENGE_TYPES": "",
        "OXY_V5_OBSERVE_THRESHOLD": "20",
        "OXY_V5_CHALLENGE_THRESHOLD": "40",
        "OXY_V5_ALLOW_TRUST_THRESHOLD": "55",
        "OXY_V5_BAN_TRUST_THRESHOLD": "25",
        "OXY_V5_MIN_CHALLENGE_STEPS": "3",
        "OXY_V5_MAX_CHALLENGE_STEPS": "8",
    }
    # A code deployment must not silently weaken or reset an accepted shield rollout.
    for key in (
        "OXY_V5_EDGE_KEYS_JSON",
        "OXY_V5_EDGE_REQUIRED",
        "OXY_V5_SHIELD_REQUIRED",
        "OXY_V5_ROLLOUT_MODE",
        "OXY_V5_ROLLOUT_JSON",
        "OXY_V5_BAN_ENABLED",
    ):
        if key in existing_values:
            values[key] = existing_values[key]
    lines = []
    seen: set[str] = set()
    for line in existing.splitlines():
        key = line.split("=", 1)[0].strip() if "=" in line else ""
        if key in V5_KEYS:
            continue
        lines.append(line)
        if "=" in line:
            seen.add(key)
    lines.extend(f"{key}={value}" for key, value in values.items() if key not in seen)
    return "\n".join(lines).rstrip() + "\n"


def main() -> None:
    state = load_state()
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
            with sftp.file(f"{REMOTE_ROOT}/.env", "r") as remote_env:
                existing = remote_env.read().decode("utf-8")
            archive = archive_project()
            sftp.putfo(
                archive,
                REMOTE_ARCHIVE,
                file_size=archive.getbuffer().nbytes,
                confirm=True,
            )
            with sftp.file(REMOTE_ENV, "w") as remote_merged_env:
                remote_merged_env.write(merged_env(existing, state))
            sftp.chmod(REMOTE_ENV, 0o600)
        finally:
            sftp.close()

        stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
        dist_backup = f"{REMOTE_ROOT}/dist.backup-v5-{stamp}"
        env_backup = f"{REMOTE_ROOT}/.env.backup-v5-{stamp}"
        package_backup = f"{REMOTE_ROOT}/package.json.backup-v5-{stamp}"
        lock_backup = f"{REMOTE_ROOT}/package-lock.json.backup-v5-{stamp}"
        command = f"""
set -euo pipefail
stamp="{stamp}"
root="{REMOTE_ROOT}"
archive="{REMOTE_ARCHIVE}"
new_env="{REMOTE_ENV}"
dist_backup="{dist_backup}"
env_backup="{env_backup}"
package_backup="{package_backup}"
lock_backup="{lock_backup}"
work="/tmp/oxygenchallenge-v5-production"
rm -rf "$work"
mkdir -p "$work"
tar -xzf "$archive" -C "$work"
install -d -o oxygenchallenge -g oxygenchallenge -m 0750 "$root/data"
db_backup="$root/data/v5.sqlite.backup-v5-$stamp"
if [[ -s "$root/data/v5.sqlite" ]]; then
  sqlite3 "$root/data/v5.sqlite" ".backup '$db_backup'"
  chmod 0600 "$db_backup"
fi
cp -a "$root/.env" "$env_backup"
cp -a "$root/package.json" "$package_backup"
cp -a "$root/package-lock.json" "$lock_backup"
if [ -d "$root/dist" ]; then mv "$root/dist" "$dist_backup"; fi
mv "$work/dist" "$root/dist"
install -o oxygenchallenge -g oxygenchallenge -m 0640 "$work/package.json" "$root/package.json"
install -o oxygenchallenge -g oxygenchallenge -m 0640 "$work/package-lock.json" "$root/package-lock.json"
install -o oxygenchallenge -g oxygenchallenge -m 0600 "$new_env" "$root/.env"
chown -R oxygenchallenge:oxygenchallenge "$root/dist"
find "$root/dist" -type d -exec chmod 0750 {{}} \\;
find "$root/dist" -type f -exec chmod 0640 {{}} \\;
systemctl restart oxygenchallenge
for _ in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:8791/healthz >/dev/null 2>&1; then break; fi
  sleep 1
done
if ! curl -fsS http://127.0.0.1:8791/healthz >/dev/null; then
  exit 1
fi
curl -fsS http://127.0.0.1:8791/v1/meta >/dev/null
curl -fsS http://127.0.0.1:8791/v2/meta >/dev/null
curl -fsS http://127.0.0.1:8791/v4/meta >/dev/null
curl -fsS -H 'X-Oxygen-Challenge-API-Version: 5.3' http://127.0.0.1:8791/v5/meta >/dev/null
echo "v5 production v1/v2/v4/v5 endpoints healthy"
rm -f "$archive" "$new_env"
rm -rf "$work"
"""
        _, stdout, stderr = client.exec_command(command, timeout=300)
        output = stdout.read().decode("utf-8", "replace")
        error = stderr.read().decode("utf-8", "replace")
        status = stdout.channel.recv_exit_status()
        if status != 0:
            rollback = f"""
set -eu
root="{REMOTE_ROOT}"
dist_backup="{dist_backup}"
env_backup="{env_backup}"
package_backup="{package_backup}"
lock_backup="{lock_backup}"
if [ -d "$root/dist" ]; then mv "$root/dist" "$root/dist.failed-v5-{stamp}"; fi
if [ -d "$dist_backup" ]; then mv "$dist_backup" "$root/dist"; fi
if [ -f "$env_backup" ]; then install -o oxygenchallenge -g oxygenchallenge -m 0600 "$env_backup" "$root/.env"; fi
if [ -f "$package_backup" ]; then install -o oxygenchallenge -g oxygenchallenge -m 0640 "$package_backup" "$root/package.json"; fi
if [ -f "$lock_backup" ]; then install -o oxygenchallenge -g oxygenchallenge -m 0640 "$lock_backup" "$root/package-lock.json"; fi
systemctl restart oxygenchallenge
"""
            _, rollback_stdout, rollback_stderr = client.exec_command(
                rollback,
                timeout=120,
            )
            rollback_output = rollback_stdout.read().decode("utf-8", "replace")
            rollback_error = rollback_stderr.read().decode("utf-8", "replace")
            rollback_status = rollback_stdout.channel.recv_exit_status()
            if rollback_output.strip():
                print(rollback_output, end="")
            if rollback_error.strip():
                print(rollback_error, end="")
            if rollback_status != 0:
                print("warning: automatic rollback command returned nonzero")
        print(output, end="")
        if error.strip():
            print(error, end="")
        if status != 0:
            raise SystemExit(status)
    finally:
        client.close()


if __name__ == "__main__":
    main()

from __future__ import annotations

import re
import tarfile
import time
from pathlib import Path

import paramiko


ROOT = Path(
    r"C:\Users\Sails\Documents\Workspace\01-Active\Domain-Projects"
    r"\OxyPrimaIDE-Workspace\OxygenChallenge"
)
SECRETS = Path(r"C:\Users\Sails\.codex\private\AGENTS-secrets.md")
SSH_KEY = Path(r"C:\Users\Sails\.ssh\opencode_hk_tunnel")
HOST = "154.219.110.138"
USER = "root"
REMOTE_ROOT = "/opt/oxygenchallenge"
NGINX_CONFIG = ROOT / "deploy" / "nginx-captcha.1panel.conf"
REMOTE_NGINX = "/tmp/oxygenchallenge-v26.0.10.conf"


def secret_section(text: str, heading: str) -> str:
    marker = f"### {heading}"
    start = text.index(marker)
    tail = text[start + len(marker) :]
    next_heading = re.search(r"\n#{2,3}\s", tail)
    return tail[: next_heading.start()] if next_heading else tail


secrets = SECRETS.read_text(encoding="utf-8")
password_match = re.search(
    r"^\s*[-*]?\s*密码[:：]\s*(\S.*?)\s*$",
    secret_section(secrets, "HK 服务器"),
    flags=re.MULTILINE,
)
if not password_match:
    raise SystemExit("HK server password not found")
password = password_match.group(1).strip().strip("`\"'")

archive = ROOT / "_devdocs" / "oxygenchallenge-v26.0.10.tar.gz"
with tarfile.open(archive, "w:gz") as output:
    for name in ("dist", "package.json", "package-lock.json"):
        output.add(ROOT / name, arcname=name)

client = paramiko.SSHClient()
client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
connect_options = (
    {"key_filename": str(SSH_KEY), "look_for_keys": False, "allow_agent": False}
    if SSH_KEY.exists()
    else {"password": password}
)
client.connect(
    HOST,
    username=USER,
    timeout=20,
    banner_timeout=20,
    auth_timeout=20,
    **connect_options,
)
try:
    sftp = client.open_sftp()
    try:
        sftp.put(str(archive), "/tmp/oxygenchallenge-v26.0.10.tar.gz")
        sftp.put(str(NGINX_CONFIG), REMOTE_NGINX)
    finally:
        sftp.close()

    timestamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    command = f"""
set -euo pipefail
cd {REMOTE_ROOT}
test -f .env
rm -rf /tmp/oxygenchallenge-v26.0.10
mkdir -p /tmp/oxygenchallenge-v26.0.10
tar -xzf /tmp/oxygenchallenge-v26.0.10.tar.gz -C /tmp/oxygenchallenge-v26.0.10
chown -R oxygenchallenge:oxygenchallenge /tmp/oxygenchallenge-v26.0.10
if [ -d dist ]; then mv dist dist.backup-{timestamp}; fi
mv /tmp/oxygenchallenge-v26.0.10/dist dist
install -o oxygenchallenge -g oxygenchallenge -m 0644 /tmp/oxygenchallenge-v26.0.10/package.json package.json
install -o oxygenchallenge -g oxygenchallenge -m 0644 /tmp/oxygenchallenge-v26.0.10/package-lock.json package-lock.json
chown -R oxygenchallenge:oxygenchallenge dist
systemctl restart oxygenchallenge
if [ -f /opt/1panel/www/conf.d/captcha.oxygenai.top.conf ]; then
  cp /opt/1panel/www/conf.d/captcha.oxygenai.top.conf \
    /opt/1panel/www/conf.d/captcha.oxygenai.top.conf.backup-{timestamp}
fi
install -m 0644 {REMOTE_NGINX} /opt/1panel/www/conf.d/captcha.oxygenai.top.conf
docker exec 1Panel-openresty-RXS6 openresty -t
docker exec 1Panel-openresty-RXS6 openresty -s reload
sleep 2
systemctl is-active oxygenchallenge
curl -fsS http://127.0.0.1:8791/healthz
curl -fsS http://127.0.0.1:8791/v1/meta
curl -fsS http://127.0.0.1:8791/v4/meta
rm -f /tmp/oxygenchallenge-v26.0.10.tar.gz
rm -rf /tmp/oxygenchallenge-v26.0.10
rm -f {REMOTE_NGINX}
"""
    _, stdout, stderr = client.exec_command(command, timeout=180)
    out = stdout.read().decode("utf-8", "replace")
    err = stderr.read().decode("utf-8", "replace")
    status = stdout.channel.recv_exit_status()
    print(out)
    if err.strip():
        print(err)
    raise SystemExit(status)
finally:
    client.close()

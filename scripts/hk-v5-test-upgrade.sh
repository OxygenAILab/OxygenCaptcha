#!/usr/bin/env bash
set -euo pipefail

archive=${1:?archive required}
edge_public_key=${2:?edge public key required}
root=/opt/oxygenchallenge-v5-test
stamp=$(date -u +%Y%m%dT%H%M%SZ)
stage="/tmp/oxygenchallenge-v5-test-$stamp"
dist_backup="$root/dist.backup-shield-$stamp"
env_backup="$root/.env.backup-shield-$stamp"

install -d -m 0750 "$stage"
tar -xzf "$archive" -C "$stage"
cp -a "$root/.env" "$env_backup"

EDGE_PUBLIC_KEY="$edge_public_key" python3 - "$root/.env" <<'PY'
import datetime
import json
import os
import sys
from pathlib import Path

path = Path(sys.argv[1])
lines = path.read_text().splitlines()
values = {}
for line in lines:
    if "=" in line and not line.lstrip().startswith("#"):
        key, value = line.split("=", 1)
        values[key] = value
keys = json.loads(values.get("OXY_V5_EDGE_KEYS_JSON") or "{}")
now = datetime.datetime.now(datetime.timezone.utc)
keys["edge-hk2-01"] = {
    "nodeId": "edge-hk2-01",
    "publicKey": os.environ["EDGE_PUBLIC_KEY"],
    "status": "active",
    "notBefore": (now - datetime.timedelta(hours=1)).isoformat().replace("+00:00", "Z"),
    "notAfter": (now + datetime.timedelta(days=90)).isoformat().replace("+00:00", "Z"),
}
updates = {
    "OXY_V5_EDGE_KEYS_JSON": json.dumps(keys, separators=(",", ":")),
    "OXY_V5_EDGE_REQUIRED": "true",
    "OXY_V5_SHIELD_REQUIRED": "true",
}
seen = set()
result = []
for line in lines:
    if "=" in line and not line.lstrip().startswith("#"):
        key = line.split("=", 1)[0]
        if key in updates:
            result.append(f"{key}={updates[key]}")
            seen.add(key)
            continue
    result.append(line)
for key, value in updates.items():
    if key not in seen:
        result.append(f"{key}={value}")
path.write_text("\n".join(result).rstrip() + "\n")
PY

if [[ -d "$root/dist" ]]; then
  mv "$root/dist" "$dist_backup"
fi
mv "$stage/dist" "$root/dist"
install -m 0640 "$stage/package.json" "$root/package.json"
install -m 0640 "$stage/package-lock.json" "$root/package-lock.json"
chown -R oxygenchallenge-v5:oxygenchallenge-v5 "$root/dist" "$root/package.json" "$root/package-lock.json" "$root/.env"
find "$root/dist" -type d -exec chmod 0750 {} \;
find "$root/dist" -type f -exec chmod 0640 {} \;
chmod 0600 "$root/.env"

systemctl restart oxygenchallenge-v5-test.service
healthy=0
for _ in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:8795/healthz >/dev/null 2>&1; then
    healthy=1
    break
  fi
  sleep 1
done
if [[ "$healthy" -ne 1 ]]; then
  mv "$root/dist" "$root/dist.failed-shield-$stamp"
  mv "$dist_backup" "$root/dist"
  cp -a "$env_backup" "$root/.env"
  systemctl restart oxygenchallenge-v5-test.service
  echo "V5_TEST_UPGRADE_ROLLED_BACK" >&2
  exit 1
fi
curl -fsS -H "X-Oxygen-Challenge-API-Version: 5.1" http://127.0.0.1:8795/v5/meta >/dev/null
rm -rf "$stage"
echo "V5_TEST_UPGRADE_OK stamp=$stamp"

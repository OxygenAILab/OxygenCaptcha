#!/usr/bin/env bash
set -euo pipefail

archive=${1:?archive required}
root=${2:-/opt/oxygenchallenge-v5-test}
service=${3:-oxygenchallenge-v5-test.service}
user=${4:-oxygenchallenge-v5}
port=${5:-8795}
stamp=$(date -u +%Y%m%dT%H%M%SZ)
stage="/tmp/oxygenchallenge-v5-dist-$stamp"
backup="$root/dist.backup-$stamp"

install -d -m 0750 "$stage"
tar -xzf "$archive" -C "$stage"
for asset in dist/server.js dist/public/guard.js dist/public/widget.js \
  dist/public/frame.js dist/public/openapi.v5.2.json; do
  if [[ ! -s "$stage/$asset" ]]; then
    echo "ARCHIVE_MISSING_ASSET $asset" >&2
    exit 1
  fi
done
if [[ -d "$root/dist" ]]; then
  mv "$root/dist" "$backup"
fi
mv "$stage/dist" "$root/dist"
install -m 0640 "$stage/package.json" "$root/package.json"
install -m 0640 "$stage/package-lock.json" "$root/package-lock.json"
chown -R "$user:$user" "$root/dist" "$root/package.json" "$root/package-lock.json"
find "$root/dist" -type d -exec chmod 0750 {} \;
find "$root/dist" -type f -exec chmod 0640 {} \;

systemctl restart "$service"
healthy=0
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$port/healthz" >/dev/null 2>&1; then
    healthy=1
    break
  fi
  sleep 1
done
if [[ "$healthy" -ne 1 ]]; then
  mv "$root/dist" "$root/dist.failed-$stamp"
  mv "$backup" "$root/dist"
  systemctl restart "$service"
  echo "DIST_UPGRADE_ROLLED_BACK" >&2
  exit 1
fi
curl -fsS "http://127.0.0.1:$port/guard.js" >/dev/null
meta=$(curl -fsS -H "X-Oxygen-Challenge-API-Version: 5.2" \
  "http://127.0.0.1:$port/v5/meta")
printf '%s' "$meta" | grep -F '"apiVersion":"5.2"' >/dev/null
printf '%s' "$meta" | grep -F '"shieldRequired":true' >/dev/null
rm -rf "$stage"
echo "DIST_UPGRADE_OK stamp=$stamp"

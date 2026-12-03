#!/usr/bin/env bash
set -euo pipefail

archive=${1:-/tmp/hk2-shield-runtime.tar.gz}
nginx_config=${2:-/tmp/nginx-hk2-shield.conf}
shield_env=${3:-/tmp/oxygenchallenge-shield.env}
stamp=$(date -u +%Y%m%dT%H%M%SZ)
stage="/tmp/oxygenchallenge-shield-$stamp"
root=/opt/oxygenchallenge-shield
config_root=/etc/oxygenchallenge-shield

if [[ ! -s "$archive" || ! -s "$nginx_config" || ! -s "$shield_env" ]]; then
  echo "missing deployment input" >&2
  exit 1
fi

install -d -m 0750 "$stage"
tar -xzf "$archive" -C "$stage"
install -d -m 0755 "$root" "$root/dist" "$root/data"
install -d -m 0700 "$config_root" "$config_root/tls"
install -d -m 0755 /etc/nginx/snippets

if [[ -d "$root/dist" && -n "$(ls -A "$root/dist" 2>/dev/null)" ]]; then
  cp -a "$root/dist" "$root/dist.backup-$stamp"
fi
if [[ -s "$root/.env" ]]; then
  cp -a "$root/.env" "$root/.env.backup-$stamp"
fi
if [[ -s /etc/nginx/sites-available/oxygenchallenge-shield.conf ]]; then
  cp -a /etc/nginx/sites-available/oxygenchallenge-shield.conf \
    "/etc/nginx/sites-available/oxygenchallenge-shield.conf.backup-$stamp"
fi

install -m 0640 -o oxygenchallenge-shield -g oxygenchallenge-shield \
  "$stage/dist/shield.js" "$root/dist/shield.js"
install -m 0640 -o oxygenchallenge-shield -g oxygenchallenge-shield \
  "$stage/package.json" "$root/package.json"
install -m 0600 -o oxygenchallenge-shield -g oxygenchallenge-shield \
  "$shield_env" "$root/.env"
ingress_token=$(sed -n 's/^OXY_SHIELD_INGRESS_TOKEN=//p' "$shield_env")
if [[ ! "$ingress_token" =~ ^[A-Za-z0-9_-]+$ ]]; then
  echo "invalid or missing OXY_SHIELD_INGRESS_TOKEN" >&2
  exit 1
fi
sed "s|__OXY_SHIELD_INGRESS_TOKEN__|$ingress_token|g" "$nginx_config" \
  > "$stage/oxygenchallenge-shield.conf"

install -m 0644 "$stage/systemd/oxygenchallenge-shield.service" \
  /etc/systemd/system/oxygenchallenge-shield.service
install -m 0644 "$stage/systemd/oxygenchallenge-shield-tunnel.service" \
  /etc/systemd/system/oxygenchallenge-shield-tunnel.service
install -m 0755 "$stage/deploy/refresh-cloudflare-ips.sh" \
  /usr/local/sbin/refresh-cloudflare-ips
install -m 0644 "$stage/systemd/oxygenchallenge-cloudflare-ips.service" \
  /etc/systemd/system/oxygenchallenge-cloudflare-ips.service
install -m 0644 "$stage/systemd/oxygenchallenge-cloudflare-ips.timer" \
  /etc/systemd/system/oxygenchallenge-cloudflare-ips.timer
install -m 0644 "$stage/oxygenchallenge-shield.conf" \
  /etc/nginx/sites-available/oxygenchallenge-shield.conf
ln -sfn /etc/nginx/sites-available/oxygenchallenge-shield.conf \
  /etc/nginx/sites-enabled/oxygenchallenge-shield.conf
unlink /etc/nginx/sites-enabled/default 2>/dev/null || true

curl -fsS https://www.cloudflare.com/ips-v4 > /tmp/cloudflare-ips-v4
curl -fsS https://www.cloudflare.com/ips-v6 > /tmp/cloudflare-ips-v6
{
  while read -r cidr; do
    [[ -n "$cidr" ]] && echo "set_real_ip_from $cidr;"
  done < <(cat /tmp/cloudflare-ips-v4; echo; cat /tmp/cloudflare-ips-v6)
  echo "real_ip_header CF-Connecting-IP;"
  echo "real_ip_recursive on;"
} > /etc/nginx/snippets/cloudflare-realip.conf
{
  echo "127.0.0.1/32 1;"
  echo "::1/128 1;"
  while read -r cidr; do
    [[ -n "$cidr" ]] && echo "$cidr 1;"
  done < <(cat /tmp/cloudflare-ips-v4; echo; cat /tmp/cloudflare-ips-v6)
} > /etc/nginx/snippets/cloudflare-allow.conf

if [[ ! -s "$config_root/tls/fullchain.pem" || ! -s "$config_root/tls/privkey.pem" ]]; then
  openssl req -x509 -nodes -newkey rsa:2048 -days 365 \
    -keyout "$config_root/tls/privkey.pem" \
    -out "$config_root/tls/fullchain.pem" \
    -subj "/CN=v5-captcha.oxygenai.top" \
    -addext "subjectAltName=DNS:v5-captcha.oxygenai.top" >/dev/null 2>&1
fi

chown -R oxygenchallenge-shield:oxygenchallenge-shield "$root"
chown -R oxygenchallenge-shield:oxygenchallenge-shield "$config_root"
chmod 0600 "$config_root/edge-private.pem" "$config_root/tunnel_ed25519" "$config_root/known_hosts"
chmod 0600 "$config_root/tls/privkey.pem"
chmod 0644 "$config_root/tls/fullchain.pem"

systemctl daemon-reload
systemctl enable oxygenchallenge-shield-tunnel.service oxygenchallenge-shield.service \
  nginx.service oxygenchallenge-cloudflare-ips.timer
systemctl restart oxygenchallenge-shield-tunnel.service
systemctl restart oxygenchallenge-shield.service
nginx -t
systemctl restart nginx.service
systemctl start oxygenchallenge-cloudflare-ips.service

for _ in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:8797/shield/ready >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
curl -fsS http://127.0.0.1:8797/shield/healthz >/dev/null
curl -fsS http://127.0.0.1:8797/shield/ready >/dev/null
curl -fsS http://127.0.0.1:8797/shield/meta >/dev/null
curl -fsS --resolve v5-captcha.oxygenai.top:443:127.0.0.1 \
  -k https://v5-captcha.oxygenai.top/shield/healthz >/dev/null
curl -fsS --resolve v5-captcha.oxygenai.top:443:127.0.0.1 \
  -k https://v5-captcha.oxygenai.top/shield/ready >/dev/null

rm -rf "$stage"
echo "HK2_SHIELD_DEPLOY_OK stamp=$stamp"

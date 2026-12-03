#!/usr/bin/env bash
set -euo pipefail

tmpdir=$(mktemp -d)
trap 'rm -rf "$tmpdir"' EXIT
curl -fsS https://www.cloudflare.com/ips-v4 > "$tmpdir/v4"
curl -fsS https://www.cloudflare.com/ips-v6 > "$tmpdir/v6"

if [[ $(wc -l < "$tmpdir/v4") -lt 5 || $(wc -l < "$tmpdir/v6") -lt 5 ]]; then
  echo "Cloudflare IP response was unexpectedly short" >&2
  exit 1
fi

{
  while read -r cidr; do
    [[ -n "$cidr" ]] && echo "set_real_ip_from $cidr;"
  done < <(cat "$tmpdir/v4"; echo; cat "$tmpdir/v6")
  echo "real_ip_header CF-Connecting-IP;"
  echo "real_ip_recursive on;"
} > "$tmpdir/cloudflare-realip.conf"
{
  echo "127.0.0.1/32 1;"
  echo "::1/128 1;"
  while read -r cidr; do
    [[ -n "$cidr" ]] && echo "$cidr 1;"
  done < <(cat "$tmpdir/v4"; echo; cat "$tmpdir/v6")
} > "$tmpdir/cloudflare-allow.conf"

cp -a /etc/nginx/snippets/cloudflare-realip.conf "$tmpdir/previous-realip.conf" 2>/dev/null || true
cp -a /etc/nginx/snippets/cloudflare-allow.conf "$tmpdir/previous-allow.conf" 2>/dev/null || true
install -m 0644 "$tmpdir/cloudflare-realip.conf" /etc/nginx/snippets/cloudflare-realip.conf
install -m 0644 "$tmpdir/cloudflare-allow.conf" /etc/nginx/snippets/cloudflare-allow.conf

if ! nginx -t; then
  cp -a "$tmpdir/previous-realip.conf" /etc/nginx/snippets/cloudflare-realip.conf
  cp -a "$tmpdir/previous-allow.conf" /etc/nginx/snippets/cloudflare-allow.conf
  echo "Nginx validation failed; restored previous Cloudflare ranges" >&2
  exit 1
fi
systemctl reload nginx.service
echo "Cloudflare IP ranges refreshed"

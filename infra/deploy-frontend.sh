#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
project="mountainwindninja"
zone="us-central1-c"
instance="mwn-beta"
ssh_target="dhughes@${instance}"
remote_stage="/tmp/mwn-frontend-deploy"
frontend_env="${repo_root}/frontend/.env"
public_hostname="mountainwindninja.com"
public_www_hostname="www.mountainwindninja.com"
public_ip="35.255.59.130"

ssh_vm() {
  gcloud compute ssh "$ssh_target" \
    --zone="$zone" \
    --project="$project" \
    --tunnel-through-iap \
    --quiet \
    --ssh-flag=-oBatchMode=yes \
    --command="$1"
}

if [ ! -f "$frontend_env" ]; then
  echo "frontend/.env is missing" >&2
  exit 1
fi

token="$(awk -F= '/^VITE_CESIUM_ION_TOKEN=/{print substr($0, index($0, "=") + 1)}' "$frontend_env" | tr -d '"' | tr -d "'" | tr -d '[:space:]')"
if [ -z "$token" ] || [ "$token" = "your-cesium-ion-token" ] || [ "$token" = "paste-your-token-here" ]; then
  echo "frontend/.env needs a Cesium ion token in VITE_CESIUM_ION_TOKEN" >&2
  exit 1
fi

if ! command -v dig >/dev/null 2>&1; then
  echo "dig is required to check that ${public_hostname} points at ${public_ip}" >&2
  exit 1
fi

require_hostname_ip() {
  local hostname="$1"
  local resolved_ips
  local aaaa_records
  resolved_ips="$(dig +short A "$hostname" | awk '/^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ { print }' | sort -u)"
  if [ "$resolved_ips" != "$public_ip" ]; then
    echo "${hostname} must resolve only to ${public_ip} before public HTTPS deploy" >&2
    if [ -n "$resolved_ips" ]; then
      echo "current A records:" >&2
      printf '%s\n' "$resolved_ips" >&2
    else
      echo "no A records found" >&2
    fi
    exit 1
  fi
  aaaa_records="$(dig +short AAAA "$hostname" | awk '/:/{ print }')"
  if [ -n "$aaaa_records" ]; then
    echo "${hostname} must not have AAAA records because the VM is IPv4-only" >&2
    printf '%s\n' "$aaaa_records" >&2
    exit 1
  fi
}

require_hostname_ip "$public_hostname"
require_hostname_ip "$public_www_hostname"

if [ ! -d "${repo_root}/frontend/node_modules" ]; then
  echo "frontend/node_modules is missing. Run npm ci in frontend/ first." >&2
  exit 1
fi

echo "Building the frontend"
(
  cd "${repo_root}/frontend"
  npm run lint
  npm run build
)

if [ ! -f "${repo_root}/frontend/dist/index.html" ]; then
  echo "frontend/dist/index.html is missing after the build" >&2
  exit 1
fi

echo "Staging the frontend build and Caddyfile on ${instance}"
ssh_vm "rm -rf ${remote_stage} && mkdir -p ${remote_stage}/frontend ${remote_stage}/infra"

COPYFILE_DISABLE=1 tar --no-xattrs -C "${repo_root}/frontend/dist" -czf - . \
  | ssh_vm "tar -C ${remote_stage}/frontend -xzf -"

gcloud compute scp \
  --zone="$zone" \
  --project="$project" \
  --tunnel-through-iap \
  --quiet \
  "${repo_root}/infra/caddy/Caddyfile" \
  "${ssh_target}:${remote_stage}/infra/Caddyfile"

echo "Installing Caddy and the frontend build"
ssh_vm "sudo -n bash -s" <<'EOF'
set -euo pipefail

if ! dpkg -s caddy >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    | tee /etc/apt/sources.list.d/caddy-stable.list
  chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  chmod o+r /etc/apt/sources.list.d/caddy-stable.list
  apt-get update
  apt-get install -y caddy
fi

install -d -m 755 /opt/mwn /opt/mwn/frontend
rsync -a --delete /tmp/mwn-frontend-deploy/frontend/ /opt/mwn/frontend/
chown -R root:root /opt/mwn/frontend
chmod -R a+rX /opt/mwn/frontend

caddy validate --config /tmp/mwn-frontend-deploy/infra/Caddyfile
install -m 644 /tmp/mwn-frontend-deploy/infra/Caddyfile /etc/caddy/Caddyfile
systemctl enable caddy
if ! systemctl reload caddy; then
  systemctl restart caddy
fi

for attempt in $(seq 1 60); do
  if curl -fsS --resolve mountainwindninja.com:443:127.0.0.1 https://mountainwindninja.com/api/health 2>/dev/null | grep -q '"status":"ok"' \
    && curl -fsS --resolve www.mountainwindninja.com:443:127.0.0.1 https://www.mountainwindninja.com/api/health 2>/dev/null | grep -q '"status":"ok"'; then
    break
  fi
  if [ "$attempt" -eq 60 ]; then
    systemctl status caddy --no-pager || true
    journalctl -u caddy -n 80 --no-pager || true
    exit 1
  fi
  sleep 2
done

rm -rf /tmp/mwn-frontend-deploy

if ! ss -lnt | grep -qE '(0\.0\.0\.0|\*|\[::\]):80[[:space:]]'; then
  echo "Caddy is not listening publicly on port 80" >&2
  ss -lntp || true
  exit 1
fi
if ! ss -lnt | grep -qE '(0\.0\.0\.0|\*|\[::\]):443[[:space:]]'; then
  echo "Caddy is not listening publicly on port 443" >&2
  ss -lntp || true
  exit 1
fi

http_apex="$(curl -sSI --max-time 10 http://127.0.0.1/ -H 'Host: mountainwindninja.com')"
http_www="$(curl -sSI --max-time 10 http://127.0.0.1/ -H 'Host: www.mountainwindninja.com')"
echo "$http_apex" | grep -q 'HTTP/1.1 308'
echo "$http_apex" | grep -qi 'Location: https://mountainwindninja.com/'
echo "$http_www" | grep -q 'HTTP/1.1 308'
echo "$http_www" | grep -qi 'Location: https://www.mountainwindninja.com/'

root_html="$(curl -fsS --resolve mountainwindninja.com:443:127.0.0.1 https://mountainwindninja.com/)"
dashboard_html="$(curl -fsS --resolve mountainwindninja.com:443:127.0.0.1 https://mountainwindninja.com/dashboard)"
www_html="$(curl -fsS --resolve www.mountainwindninja.com:443:127.0.0.1 https://www.mountainwindninja.com/)"
echo "$root_html" | grep -q 'id="root"'
echo "$dashboard_html" | grep -q 'id="root"'
echo "$www_html" | grep -q 'id="root"'

echo "Caddy: $(systemctl is-active caddy)"
echo "API through Caddy:"
curl -fsS --resolve mountainwindninja.com:443:127.0.0.1 https://mountainwindninja.com/api/health
echo
EOF

echo "Checking the public site"
curl -fsS --max-time 15 "https://${public_hostname}/api/health" | grep -q '"status":"ok"'
curl -fsS --max-time 15 "https://${public_www_hostname}/api/health" | grep -q '"status":"ok"'
curl -sSI --max-time 15 "http://${public_hostname}/" | grep -qi "Location: https://${public_hostname}/"
curl -sSI --max-time 15 "http://${public_www_hostname}/" | grep -qi "Location: https://${public_www_hostname}/"
echo "Public HTTPS is up"

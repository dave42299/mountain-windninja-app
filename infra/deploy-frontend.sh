#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
project="mountainwindninja"
zone="us-central1-c"
instance="mwn-beta"
ssh_target="dhughes@${instance}"
remote_stage="/tmp/mwn-frontend-deploy"
frontend_env="${repo_root}/frontend/.env"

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

install -m 644 /tmp/mwn-frontend-deploy/infra/Caddyfile /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile
systemctl enable caddy
if ! systemctl reload caddy; then
  systemctl restart caddy
fi

for attempt in $(seq 1 30); do
  if curl -fsS http://127.0.0.1/api/health 2>/dev/null | grep -q '"status":"ok"'; then
    break
  fi
  if [ "$attempt" -eq 30 ]; then
    systemctl status caddy --no-pager || true
    journalctl -u caddy -n 50 --no-pager || true
    exit 1
  fi
  sleep 1
done

rm -rf /tmp/mwn-frontend-deploy

if ! ss -lnt | grep -q '127.0.0.1:80[[:space:]]'; then
  echo "Caddy is not listening on 127.0.0.1:80" >&2
  ss -lntp || true
  exit 1
fi
if ss -lnt | grep -q '0.0.0.0:80[[:space:]]'; then
  echo "Caddy is listening on all interfaces" >&2
  ss -lntp || true
  exit 1
fi

root_html="$(curl -fsS -H 'Host: localhost' http://127.0.0.1/)"
dashboard_html="$(curl -fsS -H 'Host: localhost' http://127.0.0.1/dashboard)"
echo "$root_html" | grep -q 'id="root"'
echo "$dashboard_html" | grep -q 'id="root"'

echo "Caddy: $(systemctl is-active caddy)"
echo "API through Caddy:"
curl -fsS http://127.0.0.1/api/health
echo
EOF

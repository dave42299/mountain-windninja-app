#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
project="mountainwindninja"
zone="us-central1-c"
instance="mwn-beta"
ssh_target="dhughes@${instance}"
remote_stage="/tmp/mwn-api-deploy"

ssh_vm() {
  gcloud compute ssh "$ssh_target" \
    --zone="$zone" \
    --project="$project" \
    --tunnel-through-iap \
    --quiet \
    --ssh-flag=-oBatchMode=yes \
    --command="$1"
}

echo "Staging backend and service files on ${instance}"
ssh_vm "rm -rf ${remote_stage} && mkdir -p ${remote_stage}/backend ${remote_stage}/infra"

COPYFILE_DISABLE=1 tar --no-xattrs -C "${repo_root}/backend" -czf - \
  --exclude '.venv' \
  --exclude 'data' \
  --exclude 'tests' \
  --exclude '__pycache__' \
  --exclude '.pytest_cache' \
  --exclude '.mypy_cache' \
  --exclude '.ruff_cache' \
  --exclude '.env' \
  . | ssh_vm "tar -C ${remote_stage}/backend -xzf -"

gcloud compute scp \
  --zone="$zone" \
  --project="$project" \
  --tunnel-through-iap \
  --quiet \
  "${repo_root}/infra/api/mwn-api.service" \
  "${ssh_target}:${remote_stage}/infra/mwn-api.service"

echo "Installing packages, code, and the API service"
ssh_vm "sudo -n bash -s" <<'EOF'
set -euo pipefail

if ! dpkg -s python3.12-venv >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y python3.12-venv
fi

if ! id mwn >/dev/null 2>&1; then
  useradd --system --home /opt/mwn --shell /usr/sbin/nologin mwn
fi

if ! mountpoint -q /srv/mwn; then
  echo "/srv/mwn is not mounted" >&2
  exit 1
fi

install -d -m 755 /opt/mwn
chown root:root /opt/mwn
install -d -m 755 /opt/mwn/backend
install -d -m 755 /srv/mwn/data
install -d -o mwn -g mwn -m 755 \
  /srv/mwn/data/elevation \
  /srv/mwn/data/land_cover \
  /srv/mwn/data/output \
  /srv/mwn/data/weather
chown mwn:mwn /srv/mwn/data

rsync -a --delete /tmp/mwn-api-deploy/backend/ /opt/mwn/backend/
chown -R root:root /opt/mwn/backend
chmod -R a+rX /opt/mwn/backend

if [ ! -x /opt/mwn/venv/bin/python ]; then
  python3 -m venv /opt/mwn/venv
fi
/opt/mwn/venv/bin/pip install --quiet --upgrade pip
/opt/mwn/venv/bin/pip install --quiet -r /opt/mwn/backend/requirements.txt
chmod -R a+rX /opt/mwn/venv

if [ ! -f /etc/mwn/postgres.env ]; then
  echo "/etc/mwn/postgres.env is missing" >&2
  exit 1
fi
password="$(awk -F= '/^POSTGRES_PASSWORD=/{print $2}' /etc/mwn/postgres.env)"
if [ -z "$password" ]; then
  echo "POSTGRES_PASSWORD is empty" >&2
  exit 1
fi
umask 077
cat > /etc/mwn/api.env <<ENV
DATABASE_URL=postgresql+psycopg2://windninja:${password}@127.0.0.1:5432/windninja
DATA_DIR=/srv/mwn/data
SOLVER_IMAGE=mountain-windninja:4.0.0
SOLVER_THREADS=4
ENV
chown root:root /etc/mwn/api.env
chmod 600 /etc/mwn/api.env

install -m 644 /tmp/mwn-api-deploy/infra/mwn-api.service /etc/systemd/system/mwn-api.service
systemctl daemon-reload
systemctl enable mwn-api
if ! systemctl restart mwn-api; then
  systemctl status mwn-api --no-pager || true
  journalctl -u mwn-api -n 50 --no-pager || true
  exit 1
fi

for attempt in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:8000/health 2>/dev/null | grep -q '"status":"ok"'; then
    break
  fi
  if [ "$attempt" -eq 30 ]; then
    systemctl status mwn-api --no-pager || true
    journalctl -u mwn-api -n 50 --no-pager || true
    exit 1
  fi
  sleep 1
done

rm -rf /tmp/mwn-api-deploy /opt/mwn/.env /opt/mwn/alembic /opt/mwn/alembic.ini \
  /opt/mwn/config.py /opt/mwn/models /opt/mwn/requirements.txt /opt/mwn/__pycache__

health="$(curl -fsS http://127.0.0.1:8000/health)"
echo "API health:"
echo "$health"
echo "$health" | grep -q '"status":"ok"'
EOF

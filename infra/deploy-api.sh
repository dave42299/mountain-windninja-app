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
  "${repo_root}/infra/worker/mwn-worker.service" \
  "${repo_root}/infra/retain/mwn-retain.service" \
  "${repo_root}/infra/retain/mwn-retain.timer" \
  "${ssh_target}:${remote_stage}/infra/"

echo "Installing packages, code, and the API and worker services"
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
if ! id mwn-worker >/dev/null 2>&1; then
  useradd --system --home /opt/mwn --shell /usr/sbin/nologin --gid mwn mwn-worker
fi
if systemctl is-active --quiet mwn-worker; then
  systemctl stop mwn-worker
fi
install -d -o mwn-worker -g mwn -m 750 /var/lib/mwn-worker /var/lib/mwn-worker/cache
usermod --home /var/lib/mwn-worker --gid mwn mwn-worker
usermod --append --groups docker mwn-worker
if id --name --groups mwn | grep -qw docker; then
  gpasswd --delete mwn docker
fi

if ! mountpoint -q /srv/mwn; then
  echo "/srv/mwn is not mounted" >&2
  exit 1
fi

leftover_containers="$(docker ps -q --filter ancestor=mountain-windninja:4.0.0 || true)"
if [ -n "$leftover_containers" ]; then
  docker kill $leftover_containers
fi

install -d -m 755 /opt/mwn
chown root:root /opt/mwn
install -d -m 755 /opt/mwn/backend
install -d -o mwn -g mwn -m 2775 \
  /srv/mwn/data \
  /srv/mwn/data/elevation \
  /srv/mwn/data/land_cover \
  /srv/mwn/data/output \
  /srv/mwn/data/weather
chown -R mwn:mwn /srv/mwn/data
find /srv/mwn/data -type d -exec chmod 2775 {} +
find /srv/mwn/data -type f -exec chmod 664 {} +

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
SOLVER_THREADS=2
ENV
chown root:root /etc/mwn/api.env
chmod 600 /etc/mwn/api.env

set -a
. /etc/mwn/api.env
set +a
(
  cd /opt/mwn/backend
  /opt/mwn/venv/bin/alembic upgrade head
)

install -m 644 /tmp/mwn-api-deploy/infra/mwn-api.service /etc/systemd/system/mwn-api.service
install -m 644 /tmp/mwn-api-deploy/infra/mwn-worker.service /etc/systemd/system/mwn-worker.service
install -m 644 /tmp/mwn-api-deploy/infra/mwn-retain.service /etc/systemd/system/mwn-retain.service
install -m 644 /tmp/mwn-api-deploy/infra/mwn-retain.timer /etc/systemd/system/mwn-retain.timer
systemctl daemon-reload
systemctl enable mwn-api mwn-worker
systemctl enable --now mwn-retain.timer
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

if ! systemctl restart mwn-worker; then
  systemctl status mwn-worker --no-pager || true
  journalctl -u mwn-worker -n 50 --no-pager || true
  exit 1
fi
systemctl is-active --quiet mwn-worker

if sudo -u mwn docker info >/dev/null 2>&1; then
  echo "API user mwn can reach Docker" >&2
  exit 1
fi
if ! sudo -u mwn-worker docker info >/dev/null 2>&1; then
  echo "Worker user mwn-worker cannot reach Docker" >&2
  exit 1
fi

health="$(curl -fsS http://127.0.0.1:8000/health)"
echo "API health:"
echo "$health"
echo "$health" | grep -q '"status":"ok"'
echo "Worker: $(systemctl is-active mwn-worker)"
EOF

#!/usr/bin/env bash
#
# Adds the Zuri Studios API to the Contabo VPS that already runs Nichelle.
#
#   scp -r deploy/server deploy@SERVER_IP:/tmp/zuri-setup
#   ssh -t deploy@SERVER_IP 'sudo bash /tmp/zuri-setup/setup.sh'
#
# The server's base (deploy user, SSH keys only, UFW, fail2ban, automatic
# updates, swap, Node 22, Redis, Nginx, Certbot, the PostgreSQL client) was
# set up by nichelle-api's setup.sh, and nothing here changes it. This adds:
#
#   - the `zuri` user (runs the app; no login, cannot edit its code)
#   - the `zuri` database and role on the server's PostgreSQL (installed if none)
#   - /srv/zuri-api (releases) and /etc/zuri/api.env (settings)
#   - zuri-api under systemd, the Nginx site, a nightly backup timer, and age
#     (backups are encrypted to the owner's key)
#
# Safe to run again: each step checks before changing anything. Read
# docs/DEPLOYMENT.md first.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
API_DOMAIN="${API_DOMAIN:-api.zuristudios.com}"
APP_DIR=/srv/zuri-api
ENV_DIR=/etc/zuri

log() { printf '\n\033[1;33m==> %s\033[0m\n' "$*"; }

[ "$(id -u)" -eq 0 ] || { echo "Run with sudo."; exit 1; }
id deploy >/dev/null 2>&1 || { echo "No deploy user: set the server up with nichelle-api's setup.sh first."; exit 1; }
command -v node >/dev/null && command -v nginx >/dev/null || { echo "Node or Nginx is missing: run nichelle-api's setup.sh first."; exit 1; }

# ─── 1. The app user ─────────────────────────────────────────────────────────
log "Creating the zuri user"
if ! id zuri >/dev/null 2>&1; then
  adduser --system --group --no-create-home --shell /usr/sbin/nologin zuri
fi
usermod -aG zuri deploy   # deploy reads api.env (for migrations) through the group
install -m 440 "${HERE}/sudoers-zuri" /etc/sudoers.d/zuri-deploy
visudo -cf /etc/sudoers.d/zuri-deploy

# ─── 2. PostgreSQL ───────────────────────────────────────────────────────────
# The server's existing cluster is used whatever its version: it also holds other
# apps' databases, so it is never retuned or restarted here.
log "PostgreSQL"
export DEBIAN_FRONTEND=noninteractive
FRESH=0
if ! command -v pg_lsclusters >/dev/null || ! pg_lsclusters --no-header | awk '$4 == "online"' | grep -q .; then
  # Never add a second cluster beside one that is only stopped.
  if command -v pg_lsclusters >/dev/null && pg_lsclusters --no-header | grep -q .; then
    echo "PostgreSQL is installed but no cluster is online. Start it and run this again."; exit 1
  fi
  apt-get update -y
  apt-get install -y postgresql
  FRESH=1
fi
# The newest online cluster.
read -r PG_VER PG_CLUSTER PG_PORT _ < <(pg_lsclusters --no-header | awk '$4 == "online"' | sort -k1,1nr | head -1)
echo "Using PostgreSQL ${PG_VER}/${PG_CLUSTER} on port ${PG_PORT}"
if [ "${FRESH}" = 1 ]; then
  # Sized to share an 8 GB server: listens only on loopback.
  cat > "/etc/postgresql/${PG_VER}/${PG_CLUSTER}/conf.d/zuri.conf" <<'CONF'
# Managed by zuri deploy/server/setup.sh
listen_addresses = 'localhost'
shared_buffers = 768MB
effective_cache_size = 2GB
work_mem = 16MB
maintenance_work_mem = 256MB
CONF
  systemctl enable postgresql
  systemctl restart postgresql
fi

install -d -m 750 -o root -g zuri "${ENV_DIR}"
DB_PASSWORD_FILE="${ENV_DIR}/db-password"
if [ ! -s "${DB_PASSWORD_FILE}" ]; then
  openssl rand -hex 24 > "${DB_PASSWORD_FILE}"
  chmod 640 "${DB_PASSWORD_FILE}"
  chgrp zuri "${DB_PASSWORD_FILE}"
fi
DB_PASSWORD="$(cat "${DB_PASSWORD_FILE}")"
sudo -u postgres psql -p "${PG_PORT}" -v ON_ERROR_STOP=1 -q <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'zuri') THEN
    CREATE ROLE zuri LOGIN PASSWORD '${DB_PASSWORD}';
  ELSE
    ALTER ROLE zuri PASSWORD '${DB_PASSWORD}';
  END IF;
END \$\$;
SQL
sudo -u postgres psql -p "${PG_PORT}" -tAc "SELECT 1 FROM pg_database WHERE datname='zuri'" | grep -q 1 \
  || sudo -u postgres createdb -p "${PG_PORT}" -O zuri zuri
# neon-copy.sh and import-from-neon.sh read the port from here.
printf 'ZURI_DB_PORT=%s\n' "${PG_PORT}" > "${ENV_DIR}/db.env"

# ─── 3. Directories and settings ─────────────────────────────────────────────
log "Creating application directories"
install -d -m 755 -o deploy -g deploy "${APP_DIR}" "${APP_DIR}/releases"
if [ ! -f "${ENV_DIR}/api.env" ]; then
  # Shares Nichelle's Redis, in its own database (1), so queues never mix.
  REDIS_PASSWORD="$(cat /etc/nichelle/redis-password)"
  install -m 640 -o root -g zuri "${HERE}/api.env.example" "${ENV_DIR}/api.env"
  sed -i -e "s|__DB_PASSWORD__|${DB_PASSWORD}|" -e "s|127.0.0.1:5432|127.0.0.1:${PG_PORT}|" -e "s|__REDIS_PASSWORD__|${REDIS_PASSWORD}|" "${ENV_DIR}/api.env"
  echo "Wrote ${ENV_DIR}/api.env from the template. Fill in the secrets before the first deploy."
fi
install -d -m 750 -o zuri -g zuri /var/backups/zuri
# Backups are encrypted with age to the owner's public key (scripts/backup.sh).
command -v age >/dev/null || { apt-get update -y && apt-get install -y age; }

# ─── 4. systemd ──────────────────────────────────────────────────────────────
log "Installing systemd services"
for unit in zuri-api.service zuri-worker.service zuri-backup.service zuri-backup.timer; do
  install -m 644 "${HERE}/${unit}" "/etc/systemd/system/${unit}"
done
systemctl daemon-reload
systemctl enable zuri-api zuri-worker   # started by the first deploy
# The Neon restore copy and the one-off import (see docs/DEPLOYMENT.md).
install -m 755 "${HERE}/neon-copy.sh" /usr/local/sbin/zuri-neon-copy
install -m 755 "${HERE}/import-from-neon.sh" /usr/local/sbin/zuri-import-from-neon
systemctl enable --now zuri-backup.timer

# ─── 5. Nginx ────────────────────────────────────────────────────────────────
log "Configuring Nginx"
if [ ! -f /etc/nginx/sites-available/zuri-api.conf ]; then
  sed "s/__API_DOMAIN__/${API_DOMAIN}/g" "${HERE}/nginx/zuri-api.conf" > /etc/nginx/sites-available/zuri-api.conf
fi
ln -sf /etc/nginx/sites-available/zuri-api.conf /etc/nginx/sites-enabled/zuri-api.conf
nginx -t
systemctl reload nginx

log "Done"
cat <<NEXT

Next (docs/DEPLOYMENT.md):
  1. Point ${API_DOMAIN} at this server (A record), then:
       sudo certbot --nginx -d ${API_DOMAIN} --redirect -m YOUR_EMAIL --agree-tos -n
  2. Fill in the secrets:  sudoedit ${ENV_DIR}/api.env
  3. Run the production deploy from GitHub Actions.
NEXT

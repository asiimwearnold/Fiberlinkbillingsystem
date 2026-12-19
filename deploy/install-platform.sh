#!/usr/bin/env bash
# =============================================================================
# Installs the billing platform on Ubuntu 24.04: PostgreSQL, Node.js, the API as a
# systemd service, FreeRADIUS wired to the same database, and optional HTTPS.
#
# Run from inside the unzipped project:   sudo deploy/install-platform.sh install
#
#   install      First-time setup (safe to re-run; keeps your passwords and data)
#   update       Copy new code from this folder, rebuild, restart
#   add-router   add-router NAME TUNNEL_IP SHARED_SECRET   Register a router with FreeRADIUS
#   status       Quick health check
#
# Optional settings, given as environment variables to `install`:
#   DOMAIN=billing.example.com   Serve the API over HTTPS with Caddy (DNS must already point here)
#   SMS_PROVIDER=africastalking AT_USERNAME=... AT_API_KEY=... AT_SENDER_ID=...   Real SMS codes
# Without SMS settings, login codes are only printed to the service log (testing only).
# =============================================================================
set -euo pipefail

APP_DIR="/opt/billing-platform"
ENV_FILE="/etc/billing-platform.env"
STATE_FILE="/root/.billing-platform.secrets"
FR_DIR="/etc/freeradius/3.0"
FR_BACKUP="/root/freeradius-original-config.tar.gz"
DB_NAME="billing"
DB_USER="billing"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

log()  { printf '\n\033[1;32m==>\033[0m %s\n' "$*"; }
warn() { printf '\n\033[1;33m!!\033[0m %s\n' "$*"; }
die()  { printf '\n\033[1;31mxx\033[0m %s\n' "$*" >&2; exit 1; }
need_root() { if [[ $EUID -ne 0 ]]; then die "Run as root: sudo $0 ${1:-}"; fi; }

load_state() {
  if [[ -f "$STATE_FILE" ]]; then
    # shellcheck disable=SC1090
    . "$STATE_FILE"
  fi
}

create_state() {
  load_state
  if [[ -z "${DB_PASS:-}" ]]; then
    ( umask 077
      cat > "$STATE_FILE" <<EOS
DB_PASS=$(openssl rand -hex 16)
JWT_SECRET=$(openssl rand -base64 48 | tr -d '\n=/+')
PLATFORM_ADMIN_TOKEN=$(openssl rand -hex 24)
SECRETS_KEY=$(openssl rand -base64 32)
EOS
    )
    chmod 600 "$STATE_FILE"
    log "Generated passwords and keys, saved in $STATE_FILE (keep a safe offline copy of SECRETS_KEY)"
    load_state
  fi
}

node_supported() {
  if ! command -v node >/dev/null 2>&1; then return 1; fi
  local v major minor
  v="$(node -p 'process.versions.node')"
  major="${v%%.*}"
  minor="${v#*.}"
  minor="${minor%%.*}"
  (( major > 20 || (major == 20 && minor >= 11) ))
}

install_node() {
  if ! node_supported; then
    log "Installing Node.js 22 (the project needs Node.js 20.11 or newer)"
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
    apt-get install -y nodejs
  fi
}

sync_app() {
  log "Copying the application to $APP_DIR"
  id -u billing-app >/dev/null 2>&1 || useradd --system --home "$APP_DIR" --shell /usr/sbin/nologin billing-app
  mkdir -p "$APP_DIR"
  # Where the API leaves a note when routers change, so FreeRADIUS can be restarted to read the new list.
  install -d -o billing-app -g billing-app /var/lib/billing-platform
  touch /var/lib/billing-platform/radius-reload
  chown billing-app:billing-app /var/lib/billing-platform/radius-reload
  tar -C "$SRC_DIR" --exclude=node_modules --exclude=dist --exclude=.env -cf - . | tar -C "$APP_DIR" -xf -
  chown -R root:root "$APP_DIR"
  log "Installing dependencies and building"
  ( cd "$APP_DIR" && npm ci --no-audit --no-fund && npm run build && npm prune --omit=dev --no-audit --no-fund )
  log "Building the dashboard and customer portal"
  ( cd "$APP_DIR/web" && npm ci --no-audit --no-fund && npm run build && rm -rf node_modules )
}

write_env() {
  local base_url="" host_bind="0.0.0.0" sms="${SMS_PROVIDER:-console}"
  if [[ -n "${DOMAIN:-}" ]]; then base_url="https://${DOMAIN}"; host_bind="127.0.0.1"; fi
  ( umask 077
    cat > "$ENV_FILE" <<EOS
DATABASE_URL=postgres://${DB_USER}:${DB_PASS}@127.0.0.1:5432/${DB_NAME}
JWT_SECRET=${JWT_SECRET}
PLATFORM_ADMIN_TOKEN=${PLATFORM_ADMIN_TOKEN}
SECRETS_KEY=${SECRETS_KEY}
PORT=3000
HOST=${host_bind}
SMS_PROVIDER=${sms}
RADIUS_RELOAD_FILE=/var/lib/billing-platform/radius-reload
EOS
    if [[ -n "$base_url" ]]; then echo "PUBLIC_BASE_URL=${base_url}" >> "$ENV_FILE"; fi
    if [[ "$sms" == "africastalking" ]]; then
      { echo "AT_USERNAME=${AT_USERNAME:?AT_USERNAME is required}"; echo "AT_API_KEY=${AT_API_KEY:?AT_API_KEY is required}"; } >> "$ENV_FILE"
      if [[ -n "${AT_SENDER_ID:-}" ]]; then echo "AT_SENDER_ID=${AT_SENDER_ID}" >> "$ENV_FILE"; fi
    fi
  )
  chown root:billing-app "$ENV_FILE"
  chmod 640 "$ENV_FILE"
}

write_service() {
  cat > /etc/systemd/system/billing-platform.service <<EOS
[Unit]
Description=Billing platform API
After=network.target postgresql.service

[Service]
User=billing-app
WorkingDirectory=${APP_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=/usr/bin/node dist/index.js
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOS
  # FreeRADIUS only reads its router list when it starts, so a change to the list restarts it.
  cat > /etc/systemd/system/billing-radius-restart.path <<EOS
[Unit]
Description=Watch for router changes

[Path]
PathChanged=/var/lib/billing-platform/radius-reload

[Install]
WantedBy=multi-user.target
EOS
  cat > /etc/systemd/system/billing-radius-restart.service <<EOS
[Unit]
Description=Restart FreeRADIUS so it reads the new router list

[Service]
Type=oneshot
ExecStart=/bin/systemctl restart freeradius
EOS
  systemctl daemon-reload
  systemctl enable --now billing-radius-restart.path
}

psql_app() { PGPASSWORD="$DB_PASS" psql -h 127.0.0.1 -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 "$@"; }

setup_database() {
  log "Creating the PostgreSQL database"
  systemctl enable --now postgresql
  if ! runuser -u postgres -- psql -tAc "select 1 from pg_roles where rolname='${DB_USER}'" | grep -q 1; then
    runuser -u postgres -- psql -v ON_ERROR_STOP=1 -c "create role ${DB_USER} login password '${DB_PASS}'"
  else
    runuser -u postgres -- psql -v ON_ERROR_STOP=1 -c "alter role ${DB_USER} password '${DB_PASS}'"
  fi
  if ! runuser -u postgres -- psql -tAc "select 1 from pg_database where datname='${DB_NAME}'" | grep -q 1; then
    runuser -u postgres -- createdb -O "$DB_USER" "$DB_NAME"
  fi
}

setup_freeradius() {
  log "Installing and configuring FreeRADIUS"
  apt-get install -y freeradius freeradius-postgresql freeradius-utils
  systemctl stop freeradius || true
  if [[ ! -f "$FR_BACKUP" ]]; then
    tar -czf "$FR_BACKUP" -C /etc freeradius
    log "Saved the original FreeRADIUS config to $FR_BACKUP"
  fi

  # FreeRADIUS's own tables (radacct, nas, ...) first; the API's migrations only add what is missing.
  if ! psql_app -tAc "select to_regclass('public.radacct')" | grep -q radacct; then
    psql_app -f "$FR_DIR/mods-config/sql/main/postgresql/schema.sql" >/dev/null
  fi

  rm -f "$FR_DIR/mods-enabled/sql" "$FR_DIR/sites-enabled/default"
  install -m 640 -o root -g freerad "$SRC_DIR/deploy/freeradius/billing-sql" "$FR_DIR/mods-enabled/billing-sql"
  install -m 640 -o root -g freerad "$SRC_DIR/deploy/freeradius/billing-counters" "$FR_DIR/mods-enabled/billing-counters"
  install -m 640 -o root -g freerad "$SRC_DIR/deploy/freeradius/billing-session-counter" "$FR_DIR/mods-enabled/billing-session-counter"
  install -m 640 -o root -g freerad "$SRC_DIR/deploy/freeradius/billing-site" "$FR_DIR/sites-available/billing"
  install -m 644 -o root -g freerad "$SRC_DIR/deploy/freeradius/dictionary.billing" "$FR_DIR/dictionary.billing"
  sed -i -e "s|__DB_USER__|${DB_USER}|" -e "s|__DB_PASS__|${DB_PASS}|" -e "s|__DB_NAME__|${DB_NAME}|" "$FR_DIR/mods-enabled/billing-sql"
  ln -sf ../sites-available/billing "$FR_DIR/sites-enabled/billing"
  if ! grep -q 'dictionary.billing' "$FR_DIR/dictionary"; then
    printf '\n$INCLUDE %s/dictionary.billing\n' "$FR_DIR" >> "$FR_DIR/dictionary"
  fi

  log "Checking the FreeRADIUS configuration before starting it"
  if ! freeradius -CX -d "$FR_DIR" > /tmp/freeradius-check.log 2>&1; then
    tail -n 40 /tmp/freeradius-check.log || true
    die "FreeRADIUS config check FAILED (full log: /tmp/freeradius-check.log). It was not started.
   To undo my changes:  tar -xzf $FR_BACKUP -C /etc
   Send me the last lines of the log and I will fix the config."
  fi
  systemctl enable freeradius
  systemctl restart freeradius
  sleep 2
  systemctl is-active --quiet freeradius || die "FreeRADIUS did not start. See: journalctl -u freeradius -n 50"
}

setup_https() {
  if [[ -z "${DOMAIN:-}" ]]; then
    warn "No DOMAIN given: the API listens on port 3000 only (no HTTPS). Re-run with DOMAIN=your.domain to enable HTTPS."
    return
  fi
  log "Setting up HTTPS for ${DOMAIN} with Caddy"
  apt-get install -y caddy || die "Could not install Caddy from Ubuntu. Install it from https://caddyserver.com/docs/install and rerun."
  # Keep the site in its own file so other sites already on this server are not overwritten.
  install -d /etc/caddy
  cat > /etc/caddy/billing.caddy <<EOS
${DOMAIN} {
	reverse_proxy 127.0.0.1:3000
}
EOS
  chmod 644 /etc/caddy/billing.caddy
  if [[ -f /etc/caddy/Caddyfile ]] && grep -qF "${DOMAIN} {" /etc/caddy/Caddyfile; then
    warn "Existing /etc/caddy/Caddyfile already serves ${DOMAIN}; leaving it unchanged."
  elif [[ ! -f /etc/caddy/Caddyfile ]]; then
    printf 'import /etc/caddy/*.caddy\n' > /etc/caddy/Caddyfile
  elif ! grep -qE '^[[:space:]]*import[[:space:]]+/etc/caddy/\*\.caddy' /etc/caddy/Caddyfile; then
    printf '\nimport /etc/caddy/*.caddy\n' >> /etc/caddy/Caddyfile
  fi
  systemctl enable caddy
  systemctl restart caddy
}

setup_wireguard() {
  log "Setting up the private WireGuard tunnel for routers (10.77.0.1/24)"
  bash "$SRC_DIR/deploy/setup-wireguard.sh" install
}

setup_firewall() {
  log "Setting up the firewall"
  apt-get install -y ufw >/dev/null
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
  ufw allow OpenSSH >/dev/null 2>&1 || ufw allow 22/tcp >/dev/null
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
  if [[ -z "${DOMAIN:-}" ]]; then ufw allow 3000/tcp >/dev/null; fi
  ufw allow "${WG_PORT:-51820}/udp" >/dev/null
  # RADIUS is allowed only on the private tunnel interface; the default-deny inbound policy
  # keeps ports 1812/1813 closed to the internet.
  ufw allow in on "${WG_IF:-wg0}" to any port 1812 proto udp >/dev/null
  ufw allow in on "${WG_IF:-wg0}" to any port 1813 proto udp >/dev/null
  ufw --force enable >/dev/null
  log "Firewall enabled: RADIUS (UDP 1812/1813) is allowed only through WireGuard (${WG_IF:-wg0})."
}

setup_backups() {
  log "Setting up daily database backups"
  cat > /usr/local/sbin/billing-backup <<'EOS'
#!/usr/bin/env bash
set -euo pipefail
DB_NAME="${DB_NAME:-billing}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/billing-platform}"
KEEP_DAYS="${KEEP_DAYS:-14}"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
out="$BACKUP_DIR/${DB_NAME}-${stamp}.dump"
runuser -u postgres -- pg_dump --format=custom --no-owner --dbname="$DB_NAME" > "$out"
chmod 600 "$out"
# Verify the dump is readable before keeping it.
pg_restore --list "$out" >/dev/null
find "$BACKUP_DIR" -maxdepth 1 -name "${DB_NAME}-*.dump" -mtime "+${KEEP_DAYS}" -delete
echo "Backup written: $out"
EOS
  chmod 755 /usr/local/sbin/billing-backup
  cat > /etc/systemd/system/billing-backup.service <<'EOS'
[Unit]
Description=Back up the billing PostgreSQL database

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/billing-backup
Nice=10
IOSchedulingClass=idle
EOS
  cat > /etc/systemd/system/billing-backup.timer <<'EOS'
[Unit]
Description=Daily billing database backup

[Timer]
OnCalendar=daily
RandomizedDelaySec=15m
Persistent=true

[Install]
WantedBy=timers.target
EOS
  systemctl daemon-reload
  systemctl enable --now billing-backup.timer >/dev/null
  /usr/local/sbin/billing-backup
}

cmd_install() {
  need_root install
  [[ -f "$SRC_DIR/package.json" ]] || die "Run this from inside the unzipped project folder."
  export DEBIAN_FRONTEND=noninteractive
  log "Installing system packages"
  apt-get update -y
  apt-get install -y postgresql curl ca-certificates openssl tar
  create_state
  install_node
  setup_database
  setup_freeradius   # before the API starts, so FreeRADIUS owns its own tables
  sync_app
  write_env
  write_service
  systemctl enable --now billing-platform
  sleep 3
  systemctl is-active --quiet billing-platform || die "The API did not start. See: journalctl -u billing-platform -n 50"
  setup_https
  setup_wireguard
  setup_firewall
  setup_backups

  local url="http://127.0.0.1:3000"
  if [[ -n "${DOMAIN:-}" ]]; then url="https://${DOMAIN}"; fi
  cat <<EOS

--------------------------------------------------------------------
INSTALLED.

0. Open ${url}/admin for the dashboard. Customers use ${url}/p/<operator name>, for example ${url}/p/bakuli

1. Create your first operator (once per business):
   curl -X POST ${url}/v1/platform/tenants \\
     -H "x-platform-token: ${PLATFORM_ADMIN_TOKEN}" -H "content-type: application/json" \\
     -d '{"slug":"bakuli","name":"Bakuli WiFi","ownerEmail":"you@example.com","ownerName":"Your Name","ownerPassword":"a-long-password"}'

2. Add a router to the private WireGuard tunnel (prints MikroTik commands):
   sudo /opt/billing-platform/deploy/setup-wireguard.sh add-peer bakuli-hub 10.77.0.2
   Then register its RADIUS address on the Routers page, or with:
   sudo $0 add-router bakuli-hub 10.77.0.2 YOUR-SHARED-SECRET

3. Firewall: RADIUS (UDP 1812/1813) is closed to the internet and reachable only through
   the tunnel. Daily database backups go to /var/backups/billing-platform (14 days kept);
   run one now with: sudo $0 backup

Secrets live in ${STATE_FILE}. Back up SECRETS_KEY somewhere safe and offline:
without it, stored payment credentials cannot be decrypted.
--------------------------------------------------------------------
EOS
}

cmd_update() {
  need_root update
  load_state
  [[ -n "${DB_PASS:-}" ]] || die "Nothing installed yet. Run install first."
  sync_app
  systemctl restart billing-platform
  sleep 3
  systemctl is-active --quiet billing-platform || die "The API did not start. See: journalctl -u billing-platform -n 50"
  setup_backups
  log "Updated and restarted."
}

cmd_add_router() {
  need_root add-router
  load_state
  local name="${1:-}" ip="${2:-}" secret="${3:-}"
  [[ -n "$name" && -n "$ip" && -n "$secret" ]] || die "Usage: $0 add-router NAME TUNNEL_IP SHARED_SECRET"
  [[ "$name" =~ ^[A-Za-z0-9_-]+$ ]] || die "NAME may only contain letters, digits, - and _"
  [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "TUNNEL_IP must look like 10.77.0.2"
  psql_app -v name="$name" -v ip="$ip" -v secret="$secret" <<'SQL'
delete from nas where nasname = :'ip';
insert into nas (nasname, shortname, type, secret) values (:'ip', :'name', 'other', :'secret');
SQL
  systemctl restart freeradius
  log "Router ${name} (${ip}) registered. On the MikroTik, use the same shared secret."
}

cmd_backup() {
  need_root backup
  [[ -x /usr/local/sbin/billing-backup ]] || die "Backups are not set up yet. Run install or update first."
  /usr/local/sbin/billing-backup
}

cmd_status() {
  need_root status
  echo "Services:"
  for s in postgresql freeradius billing-platform caddy wg-quick@wg0; do
    printf '  %-18s %s\n' "$s" "$(systemctl is-active "$s" 2>/dev/null || true)"
  done
  printf '  %-18s %s\n' "billing-backup.timer" "$(systemctl is-active billing-backup.timer 2>/dev/null || true)"
  echo "API health:"
  curl -fsS http://127.0.0.1:3000/healthz || echo "  not responding"
  echo
  echo "RADIUS ports listening:"
  ss -lun 2>/dev/null | grep -E ':(1812|1813)\b' || echo "  none found"
  echo
  echo "Latest backup:"
  ls -lh /var/backups/billing-platform/billing-*.dump 2>/dev/null | tail -n 1 || echo "  none yet"
}

case "${1:-}" in
  install)    cmd_install ;;
  update)     cmd_update ;;
  add-router) shift; cmd_add_router "$@" ;;
  wireguard)  shift; bash "$SRC_DIR/deploy/setup-wireguard.sh" "$@" ;;
  backup)     cmd_backup ;;
  status)     cmd_status ;;
  *) echo "Usage: sudo $0 {install | update | add-router NAME TUNNEL_IP SECRET | wireguard ... | backup | status}"; exit 1 ;;
esac

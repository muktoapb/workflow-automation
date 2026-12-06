#!/usr/bin/env bash
# One-time setup of a hosted MuktoOS on a fresh Ubuntu or Debian server. Runs ON the server, as root;
# scripts/hosted/deploy.sh copies the code there and calls this:
#   bash setup.sh <domain> [cloudflare]
# Give "cloudflare" when the domain goes through Cloudflare's proxy. Safe to run again: every step looks first.
set -euo pipefail

DOMAIN="${1:?usage: setup.sh <domain> [cloudflare]}"
BEHIND="${2:-}"
[[ "$DOMAIN" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$ ]] || { echo "Not a domain name: $DOMAIN" >&2; exit 1; }
[ "$(id -u)" = 0 ] || { echo "Run this as root" >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive
APP=/opt/muktoos
RUN_AS=muktoos
PORT=4517
as_app() { runuser -u "$RUN_AS" -- "$@"; }
as_pg() { runuser -u postgres -- "$@"; }

echo "== packages"
apt-get update -q
apt-get install -y -q postgresql rsync curl ca-certificates gnupg openssh-client git unzip

# Node.js 24 from NodeSource: the one Ubuntu ships is too old for MuktoOS.
if ! command -v node >/dev/null || [ "$(node -p 'Number(process.versions.node.split(".")[0])')" -lt 22 ]; then
  echo "== Node.js"
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
  apt-get update -q
  apt-get install -y -q nodejs
fi

# Caddy: the web server in front. It gets the HTTPS certificate and passes every request on to MuktoOS.
if ! command -v caddy >/dev/null; then
  echo "== Caddy"
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q
  apt-get install -y -q caddy
fi

echo "== user, database, settings"
id "$RUN_AS" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash "$RUN_AS"
install -d -o "$RUN_AS" -g "$RUN_AS" -m 0755 "$APP"
systemctl enable --now postgresql >/dev/null
# The app signs in to the database as its own system user: there is no database password to keep.
as_pg psql -Atc "SELECT 1 FROM pg_roles WHERE rolname='$RUN_AS'" | grep -q 1 || as_pg createuser "$RUN_AS"
as_pg psql -Atc "SELECT 1 FROM pg_database WHERE datname='fleet'" | grep -q 1 || as_pg createdb -O "$RUN_AS" fleet
as_app bash -c '
  set -e; umask 077
  mkdir -p ~/.muktoos ~/.ssh
  [ -f ~/.muktoos/config.json ] || printf "{ \"databaseUrl\": \"postgres://muktoos@%%2Fvar%%2Frun%%2Fpostgresql/fleet\" }\n" > ~/.muktoos/config.json
  # Its own SSH key for reaching the servers it looks after. Add the .pub half to each of them.
  [ -f ~/.ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N "" -C "muktoos-hosted" -f ~/.ssh/id_ed25519
'

echo "== service"
cat > /etc/systemd/system/muktoos.service <<UNIT
[Unit]
Description=MuktoOS (hosted)
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
User=$RUN_AS
WorkingDirectory=$APP
Environment=APP_HOSTED=1 PORT=$PORT NODE_ENV=production
Environment=PATH=/home/$RUN_AS/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/node src/server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable muktoos >/dev/null

echo "== web server for $DOMAIN"
GLOBAL=""
TLS=""
if [ "$BEHIND" = cloudflare ]; then
  # Cloudflare sends certificate checks to port 443, where there is no certificate yet. So Caddy starts with one
  # it signs itself (Cloudflare's "Full" mode accepts it) and swaps in a public one as soon as it can get it.
  TLS="	tls {
		issuer acme
		issuer internal
	}
"
  # Behind Cloudflare every visitor arrives from one of Cloudflare's addresses. Trust those (and only those)
  # to say who the visitor is, so wrong sign-in tries are counted per real visitor.
  RANGES="$( (curl -fsS https://www.cloudflare.com/ips-v4; echo; curl -fsS https://www.cloudflare.com/ips-v6) | grep -E '^[0-9a-fA-F:.]+/[0-9]+$' | tr '\n' ' ')"
  [ -n "$RANGES" ] || { echo "Could not read Cloudflare's address list" >&2; exit 1; }
  GLOBAL="{
	servers {
		trusted_proxies static $RANGES
		client_ip_headers CF-Connecting-IP
	}
}
"
fi
cat > /etc/caddy/Caddyfile <<CADDY
# Written by MuktoOS scripts/hosted/setup.sh
$GLOBAL$DOMAIN {
$TLS	encode zstd gzip
	reverse_proxy 127.0.0.1:$PORT {
		header_up X-Forwarded-For {client_ip}
	}
}
CADDY
caddy validate --config /etc/caddy/Caddyfile >/dev/null
systemctl enable caddy >/dev/null
systemctl reload caddy 2>/dev/null || systemctl restart caddy

echo "== done. Public key of this MuktoOS (add it to the servers it should reach):"
cat "/home/$RUN_AS/.ssh/id_ed25519.pub"

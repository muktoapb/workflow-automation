#!/usr/bin/env bash
# Make the hosted MuktoOS reachable only through Tailscale: no public website and no public SSH.
# MuktoOS is then at https://<this-server>.<your-tailnet>.ts.net, and its own login stays as a second lock.
#
# Before: install Tailscale on the server and join it to your tailnet (tailscale up), turn on HTTPS certificates
# for the tailnet, and switch off key expiry for the server in the Tailscale admin console (or it drops off the
# tailnet after 180 days and only the hosting company's console gets you back in).
#
# Run ON the server, as root, from an SSH session that came in over the Tailscale address:
#   bash /opt/muktoos/scripts/hosted/tailscale-only.sh
# The firewall switches itself off again after 5 minutes. Open a NEW ssh session over Tailscale; if it works,
# keep the firewall:  systemctl stop muktoos-firewall-undo.timer
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this as root" >&2; exit 1; }
command -v tailscale >/dev/null || { echo "Install Tailscale and run 'tailscale up' first" >&2; exit 1; }
tailscale status >/dev/null 2>&1 || { echo "Tailscale is not connected: run 'tailscale up' first" >&2; exit 1; }
FROM="${SSH_CLIENT%% *}"
{ [ -n "$FROM" ] && tailscale whois "$FROM" >/dev/null 2>&1; } || {
  echo "This session did not come in over Tailscale. Connect with: ssh root@$(tailscale ip -4 | head -1)" >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive
PORT="${PORT:-4517}"

# 1. MuktoOS over HTTPS, inside the tailnet only. Tailscale gets the certificate and passes the visitor's address on.
tailscale serve --bg --https=443 "http://127.0.0.1:$PORT" >/dev/null
# The MCP server (Settings, off until turned on) at https://<this-server>/mcp too: an agent whose secret store puts the
# token only into https requests needs it. Still inside the tailnet only, and the token is still required.
tailscale serve --bg --https=443 --set-path /mcp "http://$(tailscale ip -4 | head -1):${MCP_PORT:-8787}/mcp" >/dev/null
tailscale serve status | head -4

# 2. The firewall: nothing comes in from the internet except Tailscale's own encrypted port.
command -v ufw >/dev/null || { apt-get update -q && apt-get install -y -q ufw; }
systemctl stop muktoos-firewall-undo.timer 2>/dev/null || true
systemd-run --quiet --unit=muktoos-firewall-undo --on-active=5m /usr/sbin/ufw disable
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow in on tailscale0 >/dev/null
ufw allow 41641/udp comment 'Tailscale direct connections' >/dev/null
ufw --force enable >/dev/null
ufw status verbose | sed -n 1,12p

# 3. The public web server is not needed any more.
if systemctl is-enabled --quiet caddy 2>/dev/null || systemctl is-active --quiet caddy 2>/dev/null; then
  systemctl disable --now caddy >/dev/null 2>&1 && echo "Caddy stopped (its settings are kept in /etc/caddy)"
fi
echo
echo "The firewall is on and switches itself off in 5 minutes. Test a new ssh session over Tailscale, then keep it with:"
echo "  systemctl stop muktoos-firewall-undo.timer"

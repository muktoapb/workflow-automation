#!/usr/bin/env bash
# Codex fences itself in with bubblewrap. Ubuntu 23.10 and later stop programs without an AppArmor rule from
# building such a sandbox, and then Codex cannot start ("bwrap: loopback: Failed RTM_NEWADDR").
# This installs Ubuntu's own bubblewrap and adds one rule for it. The restriction stays on for everything else.
# Run once ON the server, as root:  bash /opt/muktoos/scripts/hosted/allow-codex-sandbox.sh
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this as root" >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive

command -v bwrap >/dev/null || { apt-get update -q && apt-get install -y -q bubblewrap; }
if [ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" != 1 ]; then
  echo "This system does not restrict sandboxes; nothing more to do."
  exit 0
fi
cat > /etc/apparmor.d/bwrap <<'PROFILE'
# Written by MuktoOS scripts/hosted/allow-codex-sandbox.sh
# Lets bubblewrap (the sandbox tool Codex uses) build its sandbox. Only this program; nothing else changes.
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,

  include if exists <local/bwrap>
}
PROFILE
apparmor_parser -r /etc/apparmor.d/bwrap
echo "bubblewrap may build sandboxes now. To undo: apparmor_parser -R /etc/apparmor.d/bwrap && rm /etc/apparmor.d/bwrap"

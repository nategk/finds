#!/usr/bin/env bash
# One-time Pi setup: dependencies, env file, daily systemd user timer.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here" && npm install --no-audit --no-fund
mkdir -p ~/.config/finds ~/.config/systemd/user
if [ ! -f ~/.config/finds/env ]; then
  install -m 600 /dev/null ~/.config/finds/env
  printf 'FINDS_URL=https://finds-nate-3636s-projects.vercel.app\nADMIN_TOKEN=\n' > ~/.config/finds/env
  echo "Put ADMIN_TOKEN in ~/.config/finds/env"
fi
cat > ~/.config/systemd/user/finds-fb-refresh.service <<UNIT
[Unit]
Description=Finds Facebook Marketplace refresh
[Service]
Type=oneshot
EnvironmentFile=%h/.config/finds/env
ExecStart=$(command -v node) $here/fb-refresh.mjs
TimeoutStartSec=30min
UNIT
cat > ~/.config/systemd/user/finds-fb-refresh.timer <<UNIT
[Unit]
Description=Daily Finds Facebook refresh
[Timer]
OnCalendar=*-*-* 09:00
RandomizedDelaySec=45min
Persistent=true
[Install]
WantedBy=timers.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now finds-fb-refresh.timer
systemctl --user list-timers finds-fb-refresh.timer --no-pager

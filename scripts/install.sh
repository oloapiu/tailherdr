#!/usr/bin/env bash
# Installs tailherdr as a systemd user service and publishes it on the tailnet.
#
#   scripts/install.sh [--device NAME]... [--port N] [--https-port N]
#
#   --device NAME    Only let this tailnet device in (its name as shown by
#                    `tailscale status`). Repeat for more than one. Without
#                    it, any device signed in with your login is allowed.
#   --port N         Loopback port for the service (default 7433).
#   --https-port N   Tailnet HTTPS port (default 443).
#
# Settings are written to ~/.config/tailherdr/env on first run and left alone
# afterwards; edit that file and re-run to apply changes.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONF_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/tailherdr"
ENV_FILE="$CONF_DIR/env"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
PORT=7433
HTTPS_PORT=443
DEVICES=()

while [ $# -gt 0 ]; do
  case "$1" in
    --device) DEVICES+=("$2"); shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --https-port) HTTPS_PORT="$2"; shift 2 ;;
    -h|--help) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

for bin in node npm jq tailscale herdr systemctl; do
  command -v "$bin" >/dev/null || { echo "missing required command: $bin" >&2; exit 1; }
done
NODE_BIN="$(command -v node)"

[ -d "$REPO/node_modules" ] || (cd "$REPO" && npm install --omit=dev)

if [ -f "$ENV_FILE" ]; then
  echo "Keeping existing settings in $ENV_FILE"
else
  status="$(tailscale status --json)"
  host="$(jq -r '.Self.DNSName | rtrimstr(".")' <<<"$status")"
  login="$(jq -r '.User[(.Self.UserID | tostring)].LoginName' <<<"$status")"
  [ -n "$host" ] && [ "$host" != null ] || { echo "could not read this machine's tailnet name" >&2; exit 1; }
  [ -n "$login" ] && [ "$login" != null ] || { echo "could not read your Tailscale login" >&2; exit 1; }
  [ "$HTTPS_PORT" = 443 ] || host="$host:$HTTPS_PORT"

  ips=""
  for device in "${DEVICES[@]}"; do
    found="$(jq -r --arg d "$device" '[.Peer[] | select((.DNSName | split(".")[0]) == $d) | .TailscaleIPs[]] | join(",")' <<<"$status")"
    [ -n "$found" ] || { echo "no tailnet device named \"$device\"" >&2; exit 1; }
    ips="${ips:+$ips,}$found"
  done

  mkdir -p "$CONF_DIR"
  (
    umask 077
    cat >"$ENV_FILE" <<EOF
# tailherdr settings. Re-run scripts/install.sh after editing.
TAILHERDR_HOST=$host
TAILHERDR_ALLOWED_LOGINS=$login
# Tailscale addresses of the devices allowed in (IPv4 and IPv6). Empty = any
# device signed in with an allowed login.
TAILHERDR_ALLOWED_IPS=$ips
TAILHERDR_PATH_SECRET=$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")
TAILHERDR_LISTEN=127.0.0.1:$PORT
EOF
  )
  echo "Wrote $ENV_FILE"
fi

# shellcheck disable=SC1090
set -a; . "$ENV_FILE"; set +a
listen_port="${TAILHERDR_LISTEN##*:}"
serve_port=443
case "$TAILHERDR_HOST" in *:*) serve_port="${TAILHERDR_HOST##*:}" ;; esac

mkdir -p "$UNIT_DIR"
cat >"$UNIT_DIR/tailherdr.service" <<EOF
[Unit]
Description=tailherdr - herdr in a phone browser over Tailscale

[Service]
EnvironmentFile=$ENV_FILE
WorkingDirectory=$REPO
ExecStart=$NODE_BIN $REPO/server.js
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable tailherdr.service >/dev/null
systemctl --user restart tailherdr.service
sleep 1
systemctl --user is-active --quiet tailherdr.service || {
  echo "tailherdr.service failed to start:" >&2
  journalctl --user -u tailherdr.service -n 15 --no-pager >&2
  exit 1
}

tailscale serve --bg --https="$serve_port" "http://127.0.0.1:$listen_port/$TAILHERDR_PATH_SECRET" >/dev/null

echo
echo "tailherdr is running. Open on your phone:"
echo "  https://$TAILHERDR_HOST/"

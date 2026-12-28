#!/usr/bin/env bash
# Takes tailherdr off the tailnet and removes the service, and the voice
# service if it was installed. Settings in ~/.config/tailherdr and uploaded
# images in ~/.cache/tailherdr are kept.
set -euo pipefail

ENV_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/tailherdr/env"
UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/tailherdr.service"

serve_port=443
if [ -f "$ENV_FILE" ]; then
  host="$(sed -n 's/^TAILHERDR_HOST=//p' "$ENV_FILE")"
  case "$host" in *:*) serve_port="${host##*:}" ;; esac
fi

tailscale serve --https="$serve_port" off || true
systemctl --user disable --now tailherdr.service 2>/dev/null || true
systemctl --user disable --now tailherdr-voice.service 2>/dev/null || true
rm -f "$UNIT" "${UNIT%/*}/tailherdr-voice.service"
systemctl --user daemon-reload
echo "tailherdr removed."

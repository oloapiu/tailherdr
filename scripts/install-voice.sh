#!/usr/bin/env bash
# Adds the optional voice mode: installs the voice service in voice/ as a
# systemd user service and tells tailherdr where it listens. Run
# scripts/install.sh first.
#
#   scripts/install-voice.sh [--port N]
#
#   --port N   Loopback port for the voice service (default 7870).
#
# Settings are written to ~/.config/tailherdr/voice.env on first run and left
# alone afterwards; edit that file and re-run to apply changes.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONF_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/tailherdr"
ENV_FILE="$CONF_DIR/env"
VOICE_ENV="$CONF_DIR/voice.env"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
PORT=""

while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    -h|--help) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

for bin in uv herdr systemctl; do
  command -v "$bin" >/dev/null || { echo "missing required command: $bin" >&2; exit 1; }
done
[ -f "$ENV_FILE" ] || { echo "no $ENV_FILE: run scripts/install.sh first" >&2; exit 1; }

if [ ! -f "$VOICE_ENV" ]; then
  (
    umask 077
    cat >"$VOICE_ENV" <<SETTINGS
# tailherdr voice settings. Re-run scripts/install-voice.sh after editing.

# The chat model: an OpenAI-compatible endpoint with tool calling.
TAILHERDR_VOICE_LLM_BASE_URL=http://localhost:8000/v1
TAILHERDR_VOICE_LLM_MODEL=
TAILHERDR_VOICE_LLM_API_KEY=
# Extra fields for every chat request, as JSON in single quotes. Example: '{"reasoning_effort":"low"}'
TAILHERDR_VOICE_LLM_EXTRA=

# Speech recognition and speech synthesis (NVIDIA Riva gRPC), as host:port.
TAILHERDR_VOICE_ASR_SERVER=localhost:50052
TAILHERDR_VOICE_TTS_SERVER=localhost:50051
TAILHERDR_VOICE_TTS_VOICE=John

# A name, such as Spark, makes the call an open line: it goes on hold after a
# silence and wakes when you say "hey" and the name. Empty: it always listens.
TAILHERDR_VOICE_NAME=

# "on" lets it remember what you ask it to ("remember that I call webshop the
# store") in ~/.config/tailherdr/voice-memory.md. Empty: no memory.
TAILHERDR_VOICE_MEMORY=

TAILHERDR_VOICE_HERDR=$(command -v herdr)
SETTINGS
  )
  echo "Wrote $VOICE_ENV"
  echo "Fill in the chat model and the speech servers there, then run this script again."
  exit 0
fi
echo "Keeping existing settings in $VOICE_ENV"
grep -Eq '^TAILHERDR_VOICE_LLM_MODEL=.+' "$VOICE_ENV" || {
  echo "TAILHERDR_VOICE_LLM_MODEL is empty in $VOICE_ENV" >&2
  exit 1
}

# The port tailherdr already knows wins over the default, so a re-run keeps it.
known="$(sed -n 's/^TAILHERDR_VOICE_URL=http:\/\/127\.0\.0\.1:\([0-9]*\)$/\1/p' "$ENV_FILE")"
PORT="${PORT:-${known:-7870}}"

(cd "$REPO/voice" && uv sync --no-dev --quiet)

mkdir -p "$UNIT_DIR"
cat >"$UNIT_DIR/tailherdr-voice.service" <<EOF2
[Unit]
Description=tailherdr voice - talk to the agents in a herdr session

[Service]
EnvironmentFile=$ENV_FILE
EnvironmentFile=$VOICE_ENV
WorkingDirectory=$REPO/voice
ExecStart=$REPO/voice/.venv/bin/tailherdr-voice --host 127.0.0.1 --port $PORT --transport webrtc
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
EOF2

systemctl --user daemon-reload
systemctl --user enable tailherdr-voice.service >/dev/null
systemctl --user restart tailherdr-voice.service
sleep 2
systemctl --user is-active --quiet tailherdr-voice.service || {
  echo "tailherdr-voice.service failed to start:" >&2
  journalctl --user -u tailherdr-voice.service -n 15 --no-pager >&2
  exit 1
}

# Tell tailherdr, which shows the call button once it has this setting.
url="http://127.0.0.1:$PORT"
if grep -q '^TAILHERDR_VOICE_URL=' "$ENV_FILE"; then
  sed -i "s|^TAILHERDR_VOICE_URL=.*|TAILHERDR_VOICE_URL=$url|" "$ENV_FILE"
else
  printf '# The optional voice service (scripts/install-voice.sh).\nTAILHERDR_VOICE_URL=%s\n' "$url" >>"$ENV_FILE"
fi
systemctl --user restart tailherdr.service

echo
echo "Voice is on. Reload the page: a microphone button appears next to Send."

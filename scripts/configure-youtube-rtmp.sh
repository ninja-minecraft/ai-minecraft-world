#!/bin/sh
set -eu

printf '%s' 'Paste the persistent YouTube stream key (input hidden): '
stty -echo
IFS= read -r OBS_STREAM_KEY
stty echo
printf '\n'
export OBS_STREAM_KEY
trap 'unset OBS_STREAM_KEY' EXIT HUP INT TERM

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
NODE=${NODE:-"$HOME/ai-minecraft-world-runtime/node/bin/node"}
if [ ! -x "$NODE" ]; then
  NODE=$(command -v node || true)
fi
if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
  printf '%s\n' 'Node.js is unavailable; expected ~/ai-minecraft-world-runtime/node/bin/node.' >&2
  exit 1
fi
"$NODE" "$SCRIPT_DIR/configure-youtube-rtmp.mjs"

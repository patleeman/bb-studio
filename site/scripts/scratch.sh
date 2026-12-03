#!/bin/sh
# Start, stop or call a SCRATCH BB Studio server for the site's screenshots.
# It has its own data dir and port, imports nothing from ~/.bb, has Pi off and
# no provider CLI on its PATH, so no real agent turn can start.
#
#   scratch.sh start | stop | bb <cli args...> | wipe
#
# Env: DESKTOP (a built checkout of the desktop branch), SCRATCH (default /tmp/bbsite),
# BB_CLI (the bb CLI to call, default $DESKTOP/apps/cli/dist/index.js).
set -eu
# Default: the worktree of this repository that has the desktop branch checked out.
DESKTOP="${DESKTOP:-$(git -C "$(dirname "$0")" worktree list --porcelain | awk '/^worktree /{w=substr($0,10)} /^branch refs\/heads\/desktop$/{print w; exit}')}"
[ -n "$DESKTOP" ] || { echo "set DESKTOP to a built checkout of the desktop branch" >&2; exit 1; }
SCRATCH="${SCRATCH:-/tmp/bbsite}"
BB_CLI="${BB_CLI:-$DESKTOP/apps/cli/dist/index.js}"
DATA="$SCRATCH/data"
PORT=38994
DAEMON_PORT=38995
NODE_PATH_DIR=/opt/homebrew/bin

case "$DATA" in
  *".bb-studio"*|"$HOME/.bb"|"$HOME/.bb/"*) echo "refusing: $DATA is not a scratch dir" >&2; exit 1 ;;
esac

case "${1:-}" in
  start)
    mkdir -p "$DATA"
    # HOME stays the real one (it has a keychain); BB_DATA_DIR keeps every
    # write in the scratch dir, and Pi is off because it writes its sessions
    # under ~/.bb whatever the data dir is.
    nohup env -i HOME="$HOME" PATH="/usr/bin:/bin:$NODE_PATH_DIR" \
      BB_DATA_DIR="$DATA" BB_SERVER_PORT=$PORT BB_HOST_DAEMON_PORT=$DAEMON_PORT \
      BB_STUDIO_IMPORT_FROM=off BB_SKIP_ONBOARDING=1 BB_PI_BRIDGE_COMMAND=/usr/bin/false \
      node "$DESKTOP/packages/bb-app/dist/bb-app.js" --bundled --no-in-app-updates > "$SCRATCH/server.log" 2>&1 &
    for _ in $(seq 1 60); do
      curl -sf "http://127.0.0.1:$PORT/api/v1/health" >/dev/null 2>&1 && break
      sleep 1
    done
    tail -n 12 "$SCRATCH/server.log"
    ;;
  stop)
    env -i HOME="$HOME" PATH="/usr/bin:/bin:$NODE_PATH_DIR" \
      node "$DESKTOP/packages/bb-app/dist/bb-app.js" stop --data-dir "$DATA"
    ;;
  bb)
    shift
    exec env -i HOME="$HOME" PATH=/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin \
      BB_DATA_DIR="$DATA" BB_SERVER_URL="http://127.0.0.1:$PORT" BB_PI_BRIDGE_COMMAND=/usr/bin/false \
      node "$BB_CLI" "$@"
    ;;
  wipe)
    rm -rf "$SCRATCH"
    ;;
  *) echo "usage: scratch.sh start|stop|bb ...|wipe" >&2; exit 2 ;;
esac

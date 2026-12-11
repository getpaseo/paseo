#!/usr/bin/env bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
export PATH="$ROOT_DIR/node_modules/.bin:$PATH"

source "$SCRIPT_DIR/dev-home.sh"

export PASEO_LISTEN="${PASEO_LISTEN:-127.0.0.1:6768}"
configure_dev_paseo_home

EXPO_PORT="${EXPO_PORT:-8081}"
if [[ ! "$EXPO_PORT" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$EXPO_PORT" -gt 65535 ]; then
  echo "EXPO_PORT must be a TCP port from 1 to 65535." >&2
  exit 1
fi

AVAILABLE_PORT="$(NO_COLOR=1 FORCE_COLOR=0 "$ROOT_DIR/node_modules/.bin/get-port" "$EXPO_PORT")"
if [ "$AVAILABLE_PORT" != "$EXPO_PORT" ]; then
  if [ "$EXPO_PORT" = "${PASEO_SERVICE_APP_PORT:-}" ]; then
    echo "Metro port $EXPO_PORT is busy. Free that port, then restart the app service." >&2
  else
    cat >&2 <<EOF
Metro port $EXPO_PORT is busy. Stop any running dev daemon and use the same free port in both shells:
  EXPO_PORT=$AVAILABLE_PORT npm run dev:server
  EXPO_PORT=$AVAILABLE_PORT npm run dev:app
EOF
  fi
  exit 1
fi
DAEMON_ENDPOINT="$(resolve_dev_daemon_endpoint)"
DEV_BUILD_LABEL="$(git -C "$ROOT_DIR" branch --show-current 2>/dev/null || true)"

echo "══════════════════════════════════════════════════════"
echo "  Paseo App Dev"
echo "══════════════════════════════════════════════════════"
echo "  Metro:   http://localhost:${EXPO_PORT}"
echo "  Daemon:  ${DAEMON_ENDPOINT}"
echo "  Home:    ${PASEO_HOME}"
echo "══════════════════════════════════════════════════════"

exec cross-env \
  BROWSER="${BROWSER:-none}" \
  APP_VARIANT=development \
  EXPO_PUBLIC_PASEO_DEV_BUILD_LABEL="$DEV_BUILD_LABEL" \
  EXPO_PUBLIC_LOCAL_DAEMON="$DAEMON_ENDPOINT" \
  npm run start:expo --workspace=@getpaseo/app -- --port "$EXPO_PORT"

#!/bin/sh
# Starts the bundled Paseo on the host, so its daemon, agents, terminals and git
# are the host's. Paseo tracks its daemon by PID, which a sandbox would hide.
set -eu

app_path=$(sed -n 's/^app-path=//p' /.flatpak-info)
[ -n "$app_path" ] || { echo "paseo-flatpak: app-path missing from /.flatpak-info" >&2; exit 1; }

# The host process does not inherit the sandbox environment. Forward Paseo's own
# settings, so `flatpak run --env=PASEO_HOME=...` isolates a second install.
forward=
for name in PASEO_HOME PASEO_LISTEN PASEO_ELECTRON_USER_DATA_DIR PASEO_ELECTRON_FLAGS; do
  eval "value=\${$name-}"
  [ -n "$value" ] || continue
  case $value in
    *[[:space:]]*) echo "paseo-flatpak: $name must not contain spaces" >&2; exit 1 ;;
  esac
  forward="$forward --env=$name=$value"
done

set -f
# shellcheck disable=SC2086 # each --env argument is checked above to have no spaces
exec flatpak-spawn --host $forward "$app_path/paseo/Paseo" "$@"

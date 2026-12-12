#!/bin/sh
set -eu

# Resolve /usr/bin alternatives and user-created symlinks before finding Electron.
launcher=$(readlink -f -- "$0")
executable="${launcher}.bin"

# Node entrypoints are not Chromium processes. Never inject browser flags here.
if [ "${ELECTRON_RUN_AS_NODE:-}" = 1 ]; then
  exec "$executable" "$@"
fi

# Ozone must be selected before Electron initializes the windowing system.
set -f
backend_requested=false
no_sandbox_requested=false
backend_switch=
parsing_options=true
# Chromium needs --switch=value. Only normalize options before the CLI command.
for arg do
  shift
  if [ "$parsing_options" = false ]; then
    set -- "$@" "$arg"
    continue
  fi
  if [ -n "$backend_switch" ]; then
    case "$arg" in
      -*) set -- "$@" "$backend_switch" ;;
      *)
        set -- "$@" "$backend_switch=$arg"
        backend_switch=
        continue
        ;;
    esac
    backend_switch=
  fi
  case "$arg" in
    --ozone-platform|--ozone-platform-hint)
      backend_requested=true
      backend_switch="$arg"
      continue
      ;;
    --ozone-platform=*|--ozone-platform-hint=*) backend_requested=true ;;
    --) parsing_options=false ;;
    --no-sandbox) no_sandbox_requested=true ;;
    --class=*|--remote-debugging-port=*|-psn_*) ;;
    *)
      # Chromium parses switches even after a positional command. Protect the
      # entire CLI tail, including prompt text that looks like a native switch.
      set -- "$@" --
      parsing_options=false
      ;;
  esac
  set -- "$@" "$arg"
done
if [ -n "$backend_switch" ]; then
  set -- "$@" "$backend_switch"
fi
backend_switch=
backend_flags=
for flag in ${PASEO_ELECTRON_FLAGS:-}; do
  if [ -n "$backend_switch" ]; then
    case "$flag" in
      -*) backend_switch= ;;
      *)
        backend_flags="$backend_flags $backend_switch=$flag"
        backend_switch=
        backend_requested=true
        continue
        ;;
    esac
  fi
  case "$flag" in
    --ozone-platform|--ozone-platform-hint) backend_switch="$flag" ;;
    --ozone-platform=*|--ozone-platform-hint=*)
      backend_flags="$backend_flags $flag"
      backend_requested=true
      ;;
  esac
done
if [ -n "$backend_flags" ]; then
  set -- $backend_flags "$@"
fi
if [ -n "${DISPLAY:-}" ] && [ "$backend_requested" = false ]; then
  set -- --ozone-platform=x11 "$@"
fi

if [ "$no_sandbox_requested" = true ]; then
  export PASEO_DESKTOP_SANDBOX_REASON='requested by --no-sandbox'
  printf '[linux-sandbox] disabled: %s\n' "$PASEO_DESKTOP_SANDBOX_REASON" >&2 || true
  exec "$executable" "$@"
fi

# Match main's whitespace-separated debugging flags without evaluating shell code.
for flag in ${PASEO_ELECTRON_FLAGS:-}; do
  if [ "$flag" = '--no-sandbox' ]; then
    export PASEO_DESKTOP_SANDBOX_REASON='requested by PASEO_ELECTRON_FLAGS'
    printf '[linux-sandbox] disabled: %s\n' "$PASEO_DESKTOP_SANDBOX_REASON" >&2 || true
    exec "$executable" --no-sandbox "$@"
  fi
done

# Map the real UID and create a network namespace as Chromium does. A bare
# unshare --user can succeed under AppArmor while namespace capabilities fail.
if namespace_error=$(unshare --user --map-root-user --net true 2>&1); then
  export PASEO_DESKTOP_SANDBOX_REASON='user namespaces available'
  printf '[linux-sandbox] enabled: %s\n' "$PASEO_DESKTOP_SANDBOX_REASON" >&2 || true
  exec "$executable" "$@"
fi

helper="$(dirname -- "$launcher")/chrome-sandbox"
if [ -x "$helper" ] && [ "$(stat -Lc '%u:%a' -- "$helper")" = '0:4755' ] &&
   grep -q '^NoNewPrivs:[[:space:]]*0$' /proc/self/status; then
  mount_options=$(findmnt -n -o VFS-OPTIONS --target "$helper" 2>/dev/null || true)
  case ",$mount_options," in
    *,nosuid,*|,,) ;;
    *)
      export PASEO_DESKTOP_SANDBOX_REASON='root-owned SUID helper available'
      printf '[linux-sandbox] enabled: %s\n' "$PASEO_DESKTOP_SANDBOX_REASON" >&2 || true
      exec "$executable" "$@"
      ;;
  esac
fi

export PASEO_DESKTOP_SANDBOX_REASON="user namespaces unavailable${namespace_error:+ ($namespace_error)}; no usable SUID helper"
printf '[linux-sandbox] disabled: %s\n' "$PASEO_DESKTOP_SANDBOX_REASON" >&2 || true
exec "$executable" --no-sandbox "$@"

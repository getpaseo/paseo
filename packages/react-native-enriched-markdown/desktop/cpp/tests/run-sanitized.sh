#!/bin/sh
# Builds GpuiMarkdownBridgeStress.cpp with a sanitizer and runs it.
#
#   run-sanitized.sh <address|thread> <rn-gpui cmake build dir>
#
# The build dir is the one `npm run build:gpui` leaves under
# .artifacts/gpui/target/rn-gpui-cmake/<triple>/Debug/build. Its ninja build supplies the exact
# compiler flags, so the test sees the same React Native headers as the app. The bridge and shadow
# node sources are rebuilt with the sanitizer and win over the archive's copies at link time;
# everything else links from the prebuilt archives.
set -eu

sanitizer=${1:?usage: run-sanitized.sh <address|thread> <build dir>}
build=$(cd "${2:?usage: run-sanitized.sh <address|thread> <build dir>}" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
cpp=$(dirname "$here")
out=${OUT_DIR:-$(mktemp -d)}
mkdir -p "$out"

(cd "$build" && ninja -t commands rn_gpui_modules | grep -m1 'GpuiMarkdownBridge.cpp$') > "$out/compile.txt"

python3 -I - "$out" "$cpp" "$sanitizer" <<'PY'
import shlex, sys

out, cpp, sanitizer = sys.argv[1:]
args = shlex.split(open(out + "/compile.txt").read())
flags = []
i = 0
while i < len(args):
    a = args[i]
    if a in ("-o", "-c", "-MF", "-MT"):
        i += 2
    elif a == "-MD":
        i += 1
    else:
        flags.append(a)
        i += 1
# Drop the compiler and the source path the ninja command ended with.
flags = [f for f in flags[1:] if not f.endswith(".cpp")]
flags = [f for f in flags if not f.startswith("-O") and f != "-g"]
flags += ["-O1", "-g", "-fno-omit-frame-pointer", "-fsanitize=" + sanitizer, "-I" + cpp]
open(out + "/flags.txt", "w").write(shlex.join(flags))
PY

compile() { # source object
  # shellcheck disable=SC2046
  eval "c++ $(cat "$out/flags.txt") -c '$1' -o '$2'"
}
compile "$here/GpuiMarkdownBridgeStress.cpp" "$out/stress.o"
compile "$cpp/GpuiMarkdownBridge.cpp" "$out/bridge.o"
compile "$cpp/EnrichedMarkdownGpuiShadowNodes.cpp" "$out/shadow-nodes.o"

c++ -fsanitize="$sanitizer" -o "$out/stress" "$out/stress.o" "$out/bridge.o" "$out/shadow-nodes.o" \
  -Wl,--gc-sections -Wl,--allow-multiple-definition -Wl,--start-group \
  "$build/librn_gpui_modules.a" "$build/librn_gpui_app_turbo_modules.a" "$build/librn_gpui_core.a" \
  "$build/native-deps/build/folly/libfolly_runtime.a" "$build/native-deps/build/glog/libglog.a" \
  "$build/native-deps/build/fmt/libfmt.a" "$build/native-deps/build/double-conversion/libdouble-conversion.a" \
  "$build/ReactCommon/yoga/yoga/libyogacore.a" -Wl,--end-group \
  -L"$build/ReactCommon/jsi" -ljsi -lcrypto -lssl -lpthread -ldl

# Stack-use-after-return detection is off by default in AddressSanitizer.
ASAN_OPTIONS=detect_stack_use_after_return=1:halt_on_error=1 \
TSAN_OPTIONS=halt_on_error=1 \
LD_LIBRARY_PATH="$build/ReactCommon/jsi" \
  "$out/stress"

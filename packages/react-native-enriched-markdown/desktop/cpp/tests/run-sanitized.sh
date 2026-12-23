#!/bin/sh
# Builds and runs the bridge stress test under a sanitizer.
#
#   run-sanitized.sh <address|thread|undefined> <rn-gpui cmake build dir>
#
# The build dir is the one `npm run build:gpui` leaves under
# .artifacts/gpui/target/rn-gpui-cmake/<triple>/Debug/build. The package's CMakeLists.txt compiles
# the sanitized objects (opt-in through ENRICHED_MARKDOWN_STRESS_TEST) and lists them; the runtime
# comes from link_libs-Debug.txt, the list the build writes for the app's own link, without
# rn_gpui_modules, which carries the unsanitized bridge this test replaces.
set -eu

sanitizer=${1:?usage: run-sanitized.sh <address|thread|undefined> <build dir>}
build=$(cd "${2:?usage: run-sanitized.sh <address|thread|undefined> <build dir>}" && pwd)

cmake -S "$(sed -n 's/^CMAKE_HOME_DIRECTORY:INTERNAL=//p' "$build/CMakeCache.txt")" -B "$build" \
  -DENRICHED_MARKDOWN_STRESS_TEST=ON \
  -DENRICHED_MARKDOWN_STRESS_SANITIZER="$sanitizer" > /dev/null
cmake --build "$build" --target enriched_md_stress_objects

# link_libs-Debug.txt alternates `search:<dir>` and `name:<file>` lines; a name that is not a
# file (`atomic`) is a system library. Linking all of it would pull in the window host, which needs
# the Rust crate, so the test takes the few entries the shadow node and the props need. The build
# still decides where each one lives.
needed='librn_gpui_core.a libjsi.so libfolly_runtime.a libglog.a libfmt.a libdouble-conversion.a libyogacore.a libssl.a libcrypto.a atomic'
libs=$(awk -F: -v needed="$needed" '
  BEGIN { n = split(needed, list, " "); for (i = 1; i <= n; i++) want[list[i]] = 1 }
  /^search:/ { dir = substr($0, 8) }
  /^name:/ {
    name = substr($0, 6)
    if (!(name in want)) next
    if (name ~ /\.(a|so)$/) print "-L" dir " -l:" name
    else print "-l" name
  }
' "$build/link_libs-Debug.txt" | awk '!seen[$0]++')
objects=$(grep -v '^$' "$build/enriched_md_stress.objects")

# shellcheck disable=SC2086
c++ -fsanitize="$sanitizer" -Wl,--gc-sections -o "$build/enriched_md_stress" $objects \
  -Wl,--start-group $libs -Wl,--end-group -lpthread -ldl

# Stack-use-after-return detection is off by default in AddressSanitizer.
ASAN_OPTIONS=detect_stack_use_after_return=1:halt_on_error=1 \
TSAN_OPTIONS=halt_on_error=1 \
LD_LIBRARY_PATH="$(sort -u "$build/rpath_dirs-Debug.txt" | paste -sd:)${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
  "$build/enriched_md_stress"

#!/usr/bin/env bash
set -euo pipefail

# Build and run ENRMCodeRendererTests on an iOS Simulator from a clean checkout.
# Usage: bash packages/react-native-enriched-markdown/__tests__/ios/run-code-renderer-tests.sh [simulator-udid]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
REPO_ROOT="$(cd "$PKG_DIR/../.." && pwd)"
RN_VIEWS_DIR="$REPO_ROOT/node_modules/react-native/React/Views"

if [[ ! -f "$RN_VIEWS_DIR/RCTFont.mm" ]]; then
  echo "Expected React Native sources at $RN_VIEWS_DIR/RCTFont.mm (run npm install first)." >&2
  exit 1
fi

SIM_UDID="${1:-}"
BOOTED_BY_SCRIPT=0
if [[ -z "$SIM_UDID" ]]; then
  SIM_UDID="$(xcrun simctl list devices booted | sed -n 's/.*(\([0-9A-F-]\{36\}\)) (Booted).*/\1/p' | head -n 1)"
fi
if [[ -z "$SIM_UDID" ]]; then
  echo "No booted iOS simulator found. Pass a simulator UDID as the first argument." >&2
  exit 1
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/enrm-code-renderer-tests.XXXXXX")"
cleanup() {
  if [[ "$BOOTED_BY_SCRIPT" -eq 1 ]]; then
    xcrun simctl shutdown "$SIM_UDID" 2>/dev/null || true
  fi
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

mkdir -p "$WORK_DIR/stubs/React" "$WORK_DIR/obj" "$WORK_DIR/ENRMCodeRendererTests.xctest"
ln -s "$RN_VIEWS_DIR/RCTFont.h" "$WORK_DIR/stubs/React/RCTFont.h"
ln -s "$RN_VIEWS_DIR/RCTFont+Private.h" "$WORK_DIR/stubs/React/RCTFont+Private.h"

cat > "$WORK_DIR/stubs/React/RCTDefines.h" <<'EOF'
#ifdef __cplusplus
#define RCT_EXTERN extern "C" __attribute__((visibility("default")))
#else
#define RCT_EXTERN extern __attribute__((visibility("default")))
#endif
#define RCT_DEBUG 0
EOF

cat > "$WORK_DIR/stubs/React/RCTUtils.h" <<'EOF'
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#ifdef __cplusplus
extern "C" {
#endif
CGFloat RCTFontSizeMultiplier(void);
#ifdef __cplusplus
}
#endif
EOF

cat > "$WORK_DIR/stubs/React/RCTLog.h" <<'EOF'
#define RCTLogInfo(...) ((void)0)
#define RCTLogWarn(...) ((void)0)
#define RCTLogError(...) ((void)0)
EOF

cat > "$WORK_DIR/stubs/React/RCTAssert.h" <<'EOF'
#define RCTAssert(condition, ...) ((void)(condition))
EOF

cat > "$WORK_DIR/stubs/React/RCTConvert.h" <<'EOF'
#import <React/RCTDefines.h>
#import <UIKit/UIKit.h>
@interface RCTConvert : NSObject
+ (NSDictionary *)NSDictionary:(id)json;
+ (NSString *)NSString:(id)json;
+ (NSNumber *)NSNumber:(id)json;
+ (NSArray<NSString *> *)NSStringArray:(id)json;
+ (CGFloat)CGFloat:(id)json;
@end
#define RCT_ENUM_CONVERTER(type, values, default, getter) \
+ (type)type:(id)json { \
  static NSDictionary *mapping; \
  static dispatch_once_t onceToken; \
  dispatch_once(&onceToken, ^{ mapping = values; }); \
  NSNumber *val = json ? mapping[json] : nil; \
  return val ? (type)[val getter] : (type)default; \
}
#define RCT_ARRAY_CONVERTER(type) \
+ (NSArray<type *> *)type##Array:(id)json { return nil; }
EOF

SDK="$(xcrun --sdk iphonesimulator --show-sdk-path)"
PLATFORM_DIR="$(xcrun --sdk iphonesimulator --show-sdk-platform-path)"
ARCH="$(uname -m)"

INCLUDES=(
  -I "$WORK_DIR/stubs"
  -I "$WORK_DIR/stubs/React"
  -I "$RN_VIEWS_DIR"
  -I "$PKG_DIR/ios/renderer"
  -I "$PKG_DIR/ios/styles"
  -I "$PKG_DIR/ios/utils"
  -I "$PKG_DIR/ios/parser"
  -I "$PKG_DIR/ios/internals"
  -I "$PKG_DIR/ios/math"
  -I "$PKG_DIR/ios/segments"
  -I "$PKG_DIR/ios/attachments"
  -I "$PKG_DIR/cpp/highlight"
)

COMMON=(
  -arch "$ARCH"
  -isysroot "$SDK"
  -mios-simulator-version-min=17.0
  -fobjc-arc
  -DENRM_STANDALONE_XCTEST=1
  -F "$PLATFORM_DIR/Developer/Library/Frameworks"
  -include Foundation/Foundation.h
)

for src in \
  "$PKG_DIR/ios/parser/MarkdownASTNode.m" \
  "$PKG_DIR/ios/styles/ENRMFontSlot.m" \
  "$PKG_DIR/ios/utils/FontUtils.m" \
  "$PKG_DIR/ios/utils/CodeBackground.m" \
  "$PKG_DIR/ios/renderer/BaseRenderer.m" \
  "$PKG_DIR/ios/renderer/RenderContext.m" \
  "$PKG_DIR/ios/renderer/TextRenderer.m" \
  "$PKG_DIR/ios/renderer/CodeRenderer.m"; do
  xcrun --sdk iphonesimulator clang "${COMMON[@]}" "${INCLUDES[@]}" -c "$src" -o "$WORK_DIR/obj/$(basename "$src").o"
done

for src in \
  "$RN_VIEWS_DIR/RCTFont.mm" \
  "$PKG_DIR/ios/styles/StyleConfig.mm" \
  "$SCRIPT_DIR/ENRMCodeRendererTests.mm"; do
  xcrun --sdk iphonesimulator clang++ -std=c++17 "${COMMON[@]}" "${INCLUDES[@]}" -c "$src" -o "$WORK_DIR/obj/$(basename "$src").o"
done

xcrun --sdk iphonesimulator clang++ \
  -arch "$ARCH" \
  -isysroot "$SDK" \
  -mios-simulator-version-min=17.0 \
  -bundle \
  -F "$PLATFORM_DIR/Developer/Library/Frameworks" \
  -L "$PLATFORM_DIR/Developer/usr/lib" \
  -framework Foundation -framework UIKit -framework CoreText -framework CoreGraphics -framework XCTest \
  -Xlinker -rpath -Xlinker "$PLATFORM_DIR/Developer/Library/Frameworks" \
  -Xlinker -rpath -Xlinker "$PLATFORM_DIR/Developer/usr/lib" \
  "$WORK_DIR"/obj/*.o \
  -o "$WORK_DIR/ENRMCodeRendererTests.xctest/ENRMCodeRendererTests"

if ! xcrun simctl list devices booted | grep -q "$SIM_UDID"; then
  xcrun simctl boot "$SIM_UDID"
  BOOTED_BY_SCRIPT=1
fi
xcrun simctl bootstatus "$SIM_UDID" -b
xcrun simctl spawn "$SIM_UDID" "$PLATFORM_DIR/Developer/Library/Xcode/Agents/xctest" "$WORK_DIR/ENRMCodeRendererTests.xctest"

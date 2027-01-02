import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";

const script = path.resolve("scripts", "postinstall-patches.mjs");
const bin = path.resolve("node_modules", ".bin");
// Registered package name used only for an isolated synthetic package/patch checkout in tmpdir.
const packageName = "expo-router";
const packageVersion = "1.0.0";
const patchFile = `${packageName}+${packageVersion}.patch`;

// The generated files a spec edit changes: component props and the TurboModule bindings.
const markdownCodegen = {
  ios: [
    "ReactCodegen/EnrichedMarkdownTextSpec/Props.h",
    "ReactCodegen/EnrichedMarkdownTextSpec/EnrichedMarkdownTextSpec.h",
    "ReactCodegen/EnrichedMarkdownTextSpec/EnrichedMarkdownTextSpec-generated.mm",
    "ReactCodegen/EnrichedMarkdownTextSpecJSI.h",
  ],
  android: [
    "jni/react/renderer/components/EnrichedMarkdownTextSpec/Props.h",
    "jni/react/renderer/components/EnrichedMarkdownTextSpec/EnrichedMarkdownTextSpecJSI.h",
    "jni/EnrichedMarkdownTextSpec.h",
    "jni/EnrichedMarkdownTextSpec-generated.cpp",
    "java/com/facebook/fbreact/specs/NativeCodeHighlighterSpec.java",
  ],
};

for (const platform of ["ios", "android"]) {
  test(`vendored Markdown ships ${platform} bindings generated from its native specs`, () => {
    const packageDir = path.resolve("packages/react-native-enriched-markdown");
    const output = mkdtempSync(path.join(tmpdir(), `markdown-${platform}-codegen-`));
    try {
      // includesGeneratedCode makes native builds use the shipped headers instead of
      // regenerating from the TypeScript specs, so a spec edit must regenerate the shipped files.
      const result = spawnSync(
        process.execPath,
        [
          path.resolve("node_modules/react-native/scripts/generate-codegen-artifacts.js"),
          "-p",
          packageDir,
          "-t",
          platform,
          "-o",
          output,
          "-s",
          "library",
        ],
        { encoding: "utf8" },
      );
      assert.equal(result.status, 0, result.stdout + result.stderr);
      for (const file of markdownCodegen[platform]) {
        assert.equal(
          readFileSync(path.join(packageDir, platform, "generated", file), "utf8"),
          readFileSync(path.join(output, file), "utf8"),
          file,
        );
      }
    } finally {
      rmSync(output, { recursive: true, force: true });
    }
  });
}

test(
  "the native paste fallback distinguishes dictated text and truncated headers from image bytes",
  { skip: process.platform !== "darwin" },
  () => {
    const output = mkdtempSync(path.join(tmpdir(), "paste-input-mime-"));
    const ios = path.resolve("node_modules/@mattermost/react-native-paste-input/ios");
    const binary = path.join(output, "test");
    try {
      const compiled = spawnSync(
        "xcrun",
        [
          "clang",
          "-fobjc-arc",
          "-x",
          "objective-c",
          "-",
          path.join(ios, "NSData+MimeType.m"),
          "-I",
          ios,
          "-framework",
          "Foundation",
          "-o",
          binary,
        ],
        {
          encoding: "utf8",
          input: `#import "NSData+MimeType.h"
static BOOL expectEmpty(NSData *data) {
  return data.extension.length == 0 && data.mimeType.length == 0;
}
static BOOL expectMatch(NSData *data, NSString *ext, NSString *mime) {
  return [data.extension isEqualToString:ext] && [data.mimeType isEqualToString:mime];
}
int main(void) {
  @autoreleasepool {
    for (NSString *text in @[
      @"I'm using Flow ", @"Meet me", @"Good morning", @"Git status",
      @"II", @"MM", @"GIF", @"GIF8", @"GIF87", @"GIF89", @"GIF80a", @"GIF87b", @""
    ]) {
      if (!expectEmpty([text dataUsingEncoding:NSUTF8StringEncoding])) {
        fprintf(stderr, "unexpected match for text: %s\\n", text.UTF8String);
        return 1;
      }
    }

    const uint8_t utf16LeBom[] = {0xFF, 0xFE};
    const uint8_t utf16LeText[] = {0xFF, 0xFE, 'H', 0x00};
    const uint8_t truncJpeg1[] = {0xFF};
    const uint8_t truncJpeg2[] = {0xFF, 0xD8};
    const uint8_t badJpeg3[] = {0xFF, 0xD8, 0x00};
    const uint8_t truncPng1[] = {0x89};
    const uint8_t truncPng4[] = {0x89, 0x50, 0x4E, 0x47};
    const uint8_t truncPng7[] = {0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A};
    const uint8_t badPng8[] = {0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x00};
    const uint8_t truncGif1[] = {'G'};
    const uint8_t truncGif5[] = {'G', 'I', 'F', '8', '9'};
    const uint8_t truncTiff1[] = {'I'};
    const uint8_t truncTiff3[] = {'I', 'I', 42};
    const uint8_t badTiff4[] = {'I', 'I', 44, 0};
    const uint8_t truncTiffM3[] = {'M', 'M', 0};
    const uint8_t badTiffM4[] = {'M', 'M', 0, 44};

    const struct { const uint8_t *bytes; size_t len; } nonImages[] = {
      {utf16LeBom, sizeof(utf16LeBom)},
      {utf16LeText, sizeof(utf16LeText)},
      {truncJpeg1, sizeof(truncJpeg1)},
      {truncJpeg2, sizeof(truncJpeg2)},
      {badJpeg3, sizeof(badJpeg3)},
      {truncPng1, sizeof(truncPng1)},
      {truncPng4, sizeof(truncPng4)},
      {truncPng7, sizeof(truncPng7)},
      {badPng8, sizeof(badPng8)},
      {truncGif1, sizeof(truncGif1)},
      {truncGif5, sizeof(truncGif5)},
      {truncTiff1, sizeof(truncTiff1)},
      {truncTiff3, sizeof(truncTiff3)},
      {badTiff4, sizeof(badTiff4)},
      {truncTiffM3, sizeof(truncTiffM3)},
      {badTiffM4, sizeof(badTiffM4)},
    };
    for (size_t i = 0; i < sizeof(nonImages) / sizeof(nonImages[0]); ++i) {
      NSData *data = [NSData dataWithBytes:nonImages[i].bytes length:nonImages[i].len];
      if (!expectEmpty(data)) {
        fprintf(stderr, "unexpected match for nonImages[%zu]\\n", i);
        return 2;
      }
    }

    const uint8_t jpeg3[] = {0xFF, 0xD8, 0xFF};
    const uint8_t jpeg4[] = {0xFF, 0xD8, 0xFF, 0xE0};
    const uint8_t png8[] = {0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A};
    const uint8_t gif87a[] = {'G', 'I', 'F', '8', '7', 'a'};
    const uint8_t gif89a[] = {'G', 'I', 'F', '8', '9', 'a'};
    const uint8_t tiffLe[] = {'I', 'I', 42, 0};
    const uint8_t tiffBe[] = {'M', 'M', 0, 42};
    const uint8_t bigTiffLe[] = {'I', 'I', 43, 0};
    const uint8_t bigTiffBe[] = {'M', 'M', 0, 43};

    const struct { const uint8_t *bytes; size_t len; NSString *ext; NSString *mime; } valid[] = {
      {jpeg3, sizeof(jpeg3), @"jpg", @"image/jpeg"},
      {jpeg4, sizeof(jpeg4), @"jpg", @"image/jpeg"},
      {png8, sizeof(png8), @"png", @"image/png"},
      {gif87a, sizeof(gif87a), @"gif", @"image/gif"},
      {gif89a, sizeof(gif89a), @"gif", @"image/gif"},
      {tiffLe, sizeof(tiffLe), @"tiff", @"image/tiff"},
      {tiffBe, sizeof(tiffBe), @"tiff", @"image/tiff"},
      {bigTiffLe, sizeof(bigTiffLe), @"tiff", @"image/tiff"},
      {bigTiffBe, sizeof(bigTiffBe), @"tiff", @"image/tiff"},
    };
    for (size_t i = 0; i < sizeof(valid) / sizeof(valid[0]); ++i) {
      NSData *data = [NSData dataWithBytes:valid[i].bytes length:valid[i].len];
      if (!expectMatch(data, valid[i].ext, valid[i].mime)) {
        fprintf(stderr, "expected %s/%s for valid[%zu]\\n", valid[i].ext.UTF8String, valid[i].mime.UTF8String, i);
        return 3;
      }
    }
  }
  return 0;
}`,
        },
      );
      assert.equal(compiled.status, 0, compiled.stderr);
      const result = spawnSync(binary, [], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
    } finally {
      rmSync(output, { recursive: true, force: true });
    }
  },
);

function createCheckout() {
  const root = mkdtempSync(path.join(tmpdir(), "postinstall-patches-"));
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "checkout" }));
  const packageDir = path.join(root, "node_modules", packageName);
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(
    path.join(packageDir, "package.json"),
    JSON.stringify({ name: packageName, version: packageVersion }),
  );
  writeFileSync(path.join(packageDir, "index.js"), "export const value = 1;\n");
  mkdirSync(path.join(root, "patches"));
  return { root, packageDir };
}

function writePatch(root, from, to) {
  const file = `node_modules/${packageName}/index.js`;
  writeFileSync(
    path.join(root, "patches", patchFile),
    [
      `diff --git a/${file} b/${file}`,
      `--- a/${file}`,
      `+++ b/${file}`,
      "@@ -1 +1 @@",
      `-export const value = ${from};`,
      `+export const value = ${to};`,
      "",
    ].join("\n"),
  );
}

function install(root, PATH = `${bin}${path.delimiter}${process.env.PATH}`) {
  return spawnSync(process.execPath, [script], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PATH },
  });
}

// The React Native headers PasteInputModule.mm includes. ReactNativeHost.h declares what it uses.
const pasteInputHostHeaders = [
  "PasteTextInputSpecs/PasteTextInputSpecs.h",
  "React/RCTBridgeModule.h",
  "React/RCTComponentViewRegistry.h",
  "React/RCTEventEmitter.h",
  "React/RCTFabricSurface.h",
  "React/RCTMountingManager.h",
  "React/RCTSurfacePresenter.h",
  "React/RCTSurfacePresenterBridgeAdapter.h",
  "React/RCTUIManager.h",
  "React-RCTAppDelegate/RCTRootViewFactory.h",
];

test(
  "an image pasted on iOS goes to the input that now holds a recycled native view",
  { skip: process.platform !== "darwin" },
  () => {
    const output = mkdtempSync(path.join(tmpdir(), "paste-input-routing-"));
    const ios = path.resolve("node_modules/@mattermost/react-native-paste-input/ios");
    const nativeTest = path.resolve("packages/app/native-tests/react-native-paste-input");
    const binary = path.join(output, "test");
    try {
      for (const header of pasteInputHostHeaders) {
        const file = path.join(output, "include", header);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, '#import "ReactNativeHost.h"\n');
      }
      const sdk = spawnSync("xcrun", ["--sdk", "macosx", "--show-sdk-path"], { encoding: "utf8" });
      assert.equal(sdk.status, 0, sdk.stderr);
      const arch = process.arch === "arm64" ? "arm64" : "x86_64";
      // Mac Catalyst supplies the real UIKit without a simulator.
      const compiled = spawnSync(
        "xcrun",
        [
          "clang++",
          "-std=c++20",
          "-fobjc-arc",
          "-target",
          `${arch}-apple-ios16.0-macabi`,
          "-isysroot",
          sdk.stdout.trim(),
          "-iframework",
          path.join(sdk.stdout.trim(), "System/iOSSupport/System/Library/Frameworks"),
          "-DRCT_NEW_ARCH_ENABLED=1",
          "-Wno-arc-performSelector-leaks",
          "-I",
          path.join(output, "include"),
          "-I",
          nativeTest,
          "-I",
          ios,
          path.join(ios, "PasteInputModule.mm"),
          path.join(nativeTest, "PasteRoutingTest.mm"),
          "-framework",
          "UIKit",
          "-framework",
          "Foundation",
          "-o",
          binary,
        ],
        { encoding: "utf8" },
      );
      assert.equal(compiled.status, 0, compiled.stderr);
      const result = spawnSync(binary, { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr || `killed by ${result.signal}`);
    } finally {
      rmSync(output, { recursive: true, force: true });
    }
  },
);

test("a patch that changed since it was applied removes the package for a clean reinstall", () => {
  const { root, packageDir } = createCheckout();
  try {
    writePatch(root, 1, 2);
    assert.equal(install(root).status, 0);
    assert.equal(
      readFileSync(path.join(packageDir, "index.js"), "utf8"),
      "export const value = 2;\n",
    );

    writePatch(root, 1, 3);
    const result = install(root);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Run npm install again/);
    assert.equal(existsSync(packageDir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an already applied patch leaves the package in place", () => {
  const { root, packageDir } = createCheckout();
  try {
    writePatch(root, 1, 2);
    assert.equal(install(root).status, 0);
    assert.equal(install(root).status, 0);
    assert.equal(
      readFileSync(path.join(packageDir, "index.js"), "utf8"),
      "export const value = 2;\n",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a missing patch-package fails the install and leaves the package in place", () => {
  const { root, packageDir } = createCheckout();
  try {
    writePatch(root, 1, 2);
    const result = install(root, root);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /failed to spawn/);
    assert.equal(existsSync(packageDir), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function loadReactFabricDispatchEvent(bundleName, isDev) {
  const bundlePath = path.resolve(
    "node_modules/react-native/Libraries/Renderer/implementations",
    bundleName,
  );
  const code = readFileSync(bundlePath, "utf8");
  const nodeRequire = createRequire(import.meta.url);
  let dispatchEvent = null;
  const warnings = [];
  const rawEventListeners = new Map();

  const nativeFabricUIManager = {
    createNode: () => ({}),
    cloneNodeWithNewChildren: () => ({}),
    cloneNodeWithNewChildrenAndProps: () => ({}),
    cloneNodeWithNewProps: () => ({}),
    createChildSet: () => ({}),
    appendChild: () => {},
    appendChildToSet: () => {},
    completeRoot: () => {},
    registerEventHandler: (fn) => {
      dispatchEvent = fn;
    },
    setIsJSResponder: () => {},
    clearIsJSResponder: () => {},
    unstable_DiscreteEventPriority: 1,
    unstable_ContinuousEventPriority: 2,
    unstable_IdleEventPriority: 3,
    unstable_getCurrentEventPriority: () => 1,
  };

  const privateInterface = {
    ReactNativeViewConfigRegistry: {
      get: () => ({}),
      customBubblingEventTypes: {
        topTouchStart: {
          phasedRegistrationNames: { bubbled: "onTouchStart", captured: "onTouchStartCapture" },
        },
        topTouchMove: {
          phasedRegistrationNames: { bubbled: "onTouchMove", captured: "onTouchMoveCapture" },
        },
        topTouchEnd: {
          phasedRegistrationNames: { bubbled: "onTouchEnd", captured: "onTouchEndCapture" },
        },
        topTouchCancel: {
          phasedRegistrationNames: { bubbled: "onTouchCancel", captured: "onTouchCancelCapture" },
        },
        topSelectionChange: {
          phasedRegistrationNames: {
            bubbled: "onSelectionChange",
            captured: "onSelectionChangeCapture",
          },
        },
      },
      customDirectEventTypes: {},
    },
    RawEventEmitter: {
      emit: (name, payload) => {
        for (const fn of rawEventListeners.get(name) ?? []) {
          fn(payload);
        }
      },
    },
    UIManager: {},
    deepDiffer: () => false,
    flattenStyle: (s) => s,
    getNativeTagFromPublicInstance: () => null,
    getNodeFromPublicInstance: () => null,
    legacySendAccessibilityEvent: () => {},
    createPublicInstance: (tag) => ({ _nativeTag: tag }),
    createPublicTextInstance: () => ({}),
    ReactFiberErrorDialog: { showErrorDialog: () => true },
    Platform: { OS: "android" },
  };

  const customRequire = (id) => {
    if (id === "react") {
      return nodeRequire("react");
    }
    if (id === "scheduler") {
      return nodeRequire("scheduler");
    }
    if (id === "react-native/Libraries/ReactPrivate/ReactNativePrivateInitializeCore") {
      return {};
    }
    if (id === "react-native/Libraries/ReactPrivate/ReactNativePrivateInterface") {
      return privateInterface;
    }
    return nodeRequire(id);
  };

  const moduleObj = { exports: {} };
  const sandbox = {
    __DEV__: isDev,
    console: {
      ...console,
      warn: (...args) => warnings.push(args.join(" ")),
      error: (...args) => warnings.push(args.join(" ")),
    },
    exports: moduleObj.exports,
    module: moduleObj,
    nativeFabricUIManager,
    performance,
    queueMicrotask,
    require: customRequire,
    setTimeout,
    clearTimeout,
  };
  sandbox.global = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(code, sandbox, { filename: bundleName });
  assert.equal(
    typeof dispatchEvent,
    "function",
    `Expected ${bundleName} to register dispatchEvent`,
  );
  return { dispatchEvent, warnings };
}

function createHostFiber(type, props, parent = null) {
  const publicInstance = { _nativeTag: Math.floor(Math.random() * 100000) + 1 };
  return {
    tag: 5,
    type,
    return: parent,
    alternate: null,
    stateNode: {
      canonical: {
        currentProps: props,
        publicInstance,
        publicInstanceType: 0,
      },
    },
  };
}

function makeTouch(identifier, timestamp) {
  return {
    identifier,
    target: 1,
    pageX: 100,
    pageY: 100,
    locationX: 10,
    locationY: 10,
    timestamp,
  };
}

for (const [bundleName, isDev] of [
  ["ReactFabric-dev.js", true],
  ["ReactFabric-prod.js", false],
  ["ReactFabric-profiling.js", false],
]) {
  test(`${bundleName} reconciles trackedTouchCount from nativeEvent.touches after a dropped touch end`, () => {
    const { dispatchEvent, warnings } = loadReactFabricDispatchEvent(bundleName, isDev);
    const rootFiber = createHostFiber("RCTView", {});
    let inputGrants = 0;
    let buttonGrants = 0;
    const inputFiber = createHostFiber(
      "PasteTextInput",
      {
        onSelectionChangeShouldSetResponder: () => true,
        onResponderGrant: () => {
          inputGrants += 1;
        },
      },
      rootFiber,
    );
    const buttonFiber = createHostFiber(
      "RCTView",
      {
        onStartShouldSetResponder: () => true,
        onResponderGrant: () => {
          buttonGrants += 1;
        },
      },
      rootFiber,
    );

    // 1. Unmatched touch start (e.g. Modal dismissed while touch is down or double ACTION_DOWN).
    const orphanTouch = makeTouch(0, 1);
    dispatchEvent(rootFiber, "topTouchStart", {
      touches: [orphanTouch],
      changedTouches: [orphanTouch],
    });

    // 2. Subsequent normal tap completes with zero remaining native touches.
    const tapTouch = makeTouch(1, 2);
    dispatchEvent(inputFiber, "topTouchStart", {
      touches: [tapTouch],
      changedTouches: [tapTouch],
    });
    dispatchEvent(inputFiber, "topTouchEnd", {
      touches: [],
      changedTouches: [tapTouch],
    });

    // 3. Typing triggers topSelectionChange. With trackedTouchCount reconciled to 0,
    //    the input must not claim responder and swallow the next tap on a sibling button.
    dispatchEvent(inputFiber, "topSelectionChange", {
      selection: { start: 1, end: 1 },
    });
    assert.equal(
      inputGrants,
      0,
      "topSelectionChange must not claim responder when no touches are active",
    );

    // 4. First tap on sibling send button must be granted immediately.
    const sendTouch = makeTouch(2, 3);
    dispatchEvent(buttonFiber, "topTouchStart", {
      touches: [sendTouch],
      changedTouches: [sendTouch],
    });
    dispatchEvent(buttonFiber, "topTouchEnd", {
      touches: [],
      changedTouches: [sendTouch],
    });
    assert.equal(buttonGrants, 1, "first tap on sibling button must receive responder grant");

    // 5. Two-finger gesture cancelled by a single synthetic topTouchCancel (e.g. RNGH pinch takeover)
    //    must reconcile trackedTouchCount to 0 and mark every touchBank contact inactive before
    //    onResponderTerminate runs.
    let terminatedHistory = null;
    const gestureFiber = createHostFiber(
      "RCTView",
      {
        onStartShouldSetResponder: () => true,
        onResponderTerminate: (event) => {
          terminatedHistory = {
            numberActiveTouches: event.touchHistory.numberActiveTouches,
            activeBankIds: Array.from(event.touchHistory.touchBank, (record, index) =>
              record?.touchActive ? index : -1,
            ).filter((index) => index >= 0),
          };
        },
      },
      rootFiber,
    );
    const p0 = makeTouch(3, 4);
    const p1 = makeTouch(4, 5);
    dispatchEvent(gestureFiber, "topTouchStart", { touches: [p0], changedTouches: [p0] });
    dispatchEvent(gestureFiber, "topTouchStart", { touches: [p0, p1], changedTouches: [p1] });
    dispatchEvent(gestureFiber, "topTouchCancel", { touches: [], changedTouches: [p0] });
    assert.deepEqual(terminatedHistory, {
      numberActiveTouches: 0,
      activeBankIds: [],
    });
    dispatchEvent(inputFiber, "topSelectionChange", { selection: { start: 2, end: 2 } });
    assert.equal(
      inputGrants,
      0,
      "single topTouchCancel after 2-finger touch must reset trackedTouchCount to 0",
    );

    // 6. Multi-touch cancel emitting two topTouchCancel events with touches: [] must stay at 0 without warning.
    const t0 = makeTouch(5, 6);
    const t1 = makeTouch(6, 7);
    dispatchEvent(rootFiber, "topTouchStart", { touches: [t0], changedTouches: [t0] });
    dispatchEvent(rootFiber, "topTouchStart", { touches: [t0, t1], changedTouches: [t1] });
    dispatchEvent(rootFiber, "topTouchCancel", { touches: [], changedTouches: [t0, t1] });
    dispatchEvent(rootFiber, "topTouchCancel", { touches: [], changedTouches: [t0, t1] });
    dispatchEvent(inputFiber, "topSelectionChange", { selection: { start: 3, end: 3 } });
    assert.equal(inputGrants, 0, "multi-touch cancel must leave trackedTouchCount at 0");
    assert.deepEqual(
      warnings.filter((w) => w.includes("trackedTouchCount")),
      [],
    );
  });
}

test("patched @mattermost/react-native-paste-input Android PasteTextInput does not claim responder on selection change", () => {
  for (const relPath of [
    "node_modules/@mattermost/react-native-paste-input/src/PasteTextInput.tsx",
    "node_modules/@mattermost/react-native-paste-input/lib/commonjs/PasteTextInput.js",
    "node_modules/@mattermost/react-native-paste-input/lib/module/PasteTextInput.js",
  ]) {
    const source = readFileSync(path.resolve(relPath), "utf8");
    assert.equal(
      source.includes("onSelectionChangeShouldSetResponder"),
      false,
      `${relPath} must not set onSelectionChangeShouldSetResponder (matches RN AndroidTextInput)`,
    );
  }
});

test("patched react-native-gesture-handler Android root view passes mouse button events to gesture handlers", () => {
  // Android sends a mouse click's BUTTON_PRESS and BUTTON_RELEASE through dispatchGenericMotionEvent.
  // Tap ignores the matching DOWN and UP from a mouse, so without these events a click never fires.
  const gestureHandlerDir =
    "node_modules/react-native-gesture-handler/android/src/main/java/com/swmansion/gesturehandler";
  const rootView = readFileSync(
    path.resolve(gestureHandlerDir, "react/RNGestureHandlerRootView.kt"),
    "utf8",
  );
  assert.match(
    rootView,
    /dispatchGenericMotionEvent[\s\S]*?ev\.isButtonAction\(\)[\s\S]*?rootHelper!!\.dispatchTouchEvent\(ev[,)]/,
  );
  const extensions = readFileSync(path.resolve(gestureHandlerDir, "react/Extensions.kt"), "utf8");
  assert.match(extensions, /fun MotionEvent\.isButtonAction\(\)[\s\S]*?ACTION_BUTTON_PRESS/);
});

test("patched node-pty sets ConPTY worker connection timeout to 30 seconds", () => {
  const serverRequire = createRequire(path.resolve("packages/server/package.json"));
  const ptyAgent = readFileSync(serverRequire.resolve("node-pty/lib/windowsPtyAgent.js"), "utf8");
  assert.match(ptyAgent, /\bCONNECTION_TIMEOUT\s*=\s*30000\b/);
});

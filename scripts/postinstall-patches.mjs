import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, relative } from "node:path";

// In CI we often install a single workspace (e.g. server/relay/website). Only apply patches
// when the patched dependency is actually present.
// `cwd` is where patch-package must run from. Packages that npm does not hoist to the
// workspace root live in their workspace's own node_modules, and patch-package resolves
// the patch's node_modules/... paths relative to its working directory.
const patchedPackages = [
  // Wait 1000 ms (react-navigation#13217) instead of 100 ms for browser popstate after
  // history.go(n), and track the target entry id + replacement path so a late popstate settles
  // in place instead of triggering the user-Back resetRoot listener (#9189, expo/expo#50374).
  // The navigation store also replays immediate writes at the next layout flush. Keep that
  // hunk until useSyncState marks only batched writes as pending. Retire each fix independently.
  {
    nodeModulesPath: "node_modules/expo-router",
    patchPrefix: "expo-router+",
  },
  // Backport for expo-modules-core 57.0.23: https://github.com/expo/expo/pull/49634.
  // Also retain in-flight picker callbacks across same-process Activity recreation (#7557).
  // Remove when the installed Expo SDK includes both Activity recreation fixes.
  {
    nodeModulesPath: "node_modules/expo-modules-core",
    patchPrefix: "expo-modules-core+",
  },
  // Registry cleanup: remove after react-native-unistyles ships
  // https://github.com/jpudysz/react-native-unistyles/pull/1203.
  // Adaptive themes: keep until colorScheme reads no longer consume listener-owned media changes.
  // Adaptive themes: also keep setAdaptiveThemes(true) from leaving a `:root.<theme>` class that
  // outranks the OS color scheme rules (#12536, jpudysz/react-native-unistyles#1411).
  // withUnistyles: also keep the uniProps filter until upstream consumes its control prop.
  // Android configuration: backport 3.5.3; remove the two NativePlatform hunks at >= 3.5.3.
  // https://github.com/jpudysz/react-native-unistyles/compare/v3.5.2...v3.5.3
  // Layout constraints: backport of https://github.com/jpudysz/react-native-unistyles/pull/1357
  // (commit from the root the commit hands us, so a concurrent window-size commit is kept).
  // Remove the ShadowTreeManager hunk when the installed release includes that PR.
  // Web stylesheet: backport of https://github.com/jpudysz/react-native-unistyles/pull/1354
  // (3.8.0). Classes are added and removed as CSSOM rules, not by rewriting the style tag, which
  // made the browser restyle the whole document. Remove the web/css hunks at >= 3.8.0.
  // Breakpoint value unions: distribute ParseNestedObject style-value extraction over unions so
  // `number | Record<"xs" | "md", number>` (scalar on touch, breakpoint object on pointer)
  // resolves cleanly to `number` inside StyleSheet.create.
  // Family pinning: backport of https://github.com/jpudysz/react-native-unistyles/pull/1266 (3.4.0)
  // with the 3.8/3.9 hardening. Registry entries and pending updates pin their ShadowNodeFamily,
  // families no shadow tree owns are swept on link and on each dependency change, pins drop after
  // the traffic lock is released, updates drain after each commit, and nativeProps_DEPRECATED is
  // written under nativePropsMutex (React Native >= 0.86.1). A node removed under a suspended
  // <Suspense> only gets suspend(), never unlink, and a theme change then wrote through its freed
  // family (#12362). Remove the LinkedFamily, PinnedShadowLeafUpdate and mergeNativeProps hunks
  // at >= 3.9.1.
  {
    nodeModulesPath: "node_modules/react-native-unistyles",
    patchPrefix: "react-native-unistyles+",
  },
  // Portal state lives in a store that each host subscribes to. As the provider's context value it
  // changed on every portal add, update and remove, and React searched every fiber under the
  // provider (the whole app) for consumers. No upstream fix; keep while the app uses this package.
  // Keyed hosts: backport of https://github.com/gorhom/react-native-portal/pull/62, unreleased
  // after 1.0.14. Remove the PortalHost hunks when an installed release includes it.
  {
    nodeModulesPath: "node_modules/@gorhom/portal",
    patchPrefix: "@gorhom+portal+",
  },
  // Pressable's nested hover listeners capture pointerenter.relatedTarget, which can
  // retain an evicted workspace. Remove once useHover releases both listeners on leave.
  {
    nodeModulesPath: "node_modules/react-native-web",
    patchPrefix: "react-native-web+",
  },
  // Backport of React 19.3.0 to the development builds: clear each render timing after reporting
  // it. The browser keeps every performance measure for the life of the page, so a development
  // session held millions of them and gigabytes of memory. Remove when react-dom is >= 19.3.0.
  {
    nodeModulesPath: "node_modules/react-dom",
    patchPrefix: "react-dom+",
  },
  // Backport of https://github.com/software-mansion/react-native-reanimated/pull/10435
  // (Reanimated 4.7.1): skip synchronous Android prop updates for unmounted view tags
  // instead of throwing and printing a full stack trace on the UI thread per tag per event.
  // Remove the Android hunk when the installed Reanimated is >= 4.7.1.
  // The web hunks take a fresh exit snapshot before moving children into the clone (#11459).
  // Clamp elapsed runtime in withTiming to >= 0 (matching withSpring and withDecay). On Android,
  // starting an animation outside a Choreographer frame uses SystemClock.uptimeMillis(), which
  // can be a few ms ahead of an already-queued VSYNC frameTimeNanos; unclamped negative runtime
  // feeds negative t into easing curves (such as Easing.out(Easing.exp)) and jumps backward for
  // one frame. Remove the timing hunks once upstream clamps withTiming runtime.
  {
    nodeModulesPath: "node_modules/react-native-reanimated",
    patchPrefix: "react-native-reanimated+",
  },
  // The native chat timeline. The patch's header lists its hunks and the upstream issue.
  {
    nodeModulesPath: "node_modules/@legendapp/list",
    patchPrefix: "@legendapp+list+",
  },
  // Web pointer capture: capture only pointers the handler still tracks after pointer-down, so a
  // touch-only pan that fails the mouse leaves browser text selection alone. Keep until upstream
  // stops capturing pointers a handler has rejected.
  // Android mouse buttons: backport of
  // https://github.com/software-mansion/react-native-gesture-handler/pull/4265 (2.33.0), so a
  // mouse click reaches Tap and LongPress. Remove the RNGestureHandlerRootView, Extensions and
  // LongPressGestureHandler hunks at >= 2.33.0.
  // Android touch handoff: when the root starts intercepting, cancel the views that received the
  // touch through Android's own dispatch, also when interception starts on UP or a system CANCEL,
  // so text never long-presses behind an opened drawer. Covered by InterceptedTouchCancelTest.
  // No upstream fix.
  {
    nodeModulesPath: "node_modules/react-native-gesture-handler",
    patchPrefix: "react-native-gesture-handler+",
  },
  // Exports BottomSheetModalInternalProvider so a subtree can host its own sheets on the shared
  // modal stack (see packages/app/src/components/ui/isolated-bottom-sheet-modal/host-scope.tsx), and
  // keeps a dismissing modal's status through its final onChange(-1), so a modal with
  // enableDismissOnClose=false that unmounts while presented still leaves the portal, and removes
  // the portal of a modal that unmounts before its opening animation starts.
  // Uses overflow: "clip" on web so browser/Playwright scrollIntoView cannot scroll the hosting
  // container and shift a bottom sheet's drag handle up over its backdrop.
  // Dimensions subscription cleanup: https://github.com/gorhom/react-native-bottom-sheet/issues/2734
  // and https://github.com/gorhom/react-native-bottom-sheet/pull/2751. Remove the useAnimatedLayout
  // hunks once an installed release includes the cleanup; retain the other local hunks.
  {
    nodeModulesPath: "node_modules/@gorhom/bottom-sheet",
    patchPrefix: "@gorhom+bottom-sheet+",
  },
  // Android resize: retain until upstream clears descendant geometry when the SVG canvas resizes.
  // Native tests live in packages/app/native-tests/react-native-svg; preserve the transform hunks.
  // Android lengths: retain until upstream ignores invalid lengths such as `-inf` instead of throwing.
  // Android paths: retain until upstream stops at malformed path data instead of throwing.
  // Android icon bitmap cache: shares rendered bitmaps across identical static SVG icons behind a
  // bounded LRU cache (SvgBitmapCache) with deferred PathView parsing, trim-memory/config eviction,
  // and uncached fallback for oversized or unsupported SVGs. Covered by SvgBitmapCacheTest.
  {
    nodeModulesPath: "packages/app/node_modules/react-native-svg",
    patchPrefix: "react-native-svg+",
    cwd: "packages/app",
  },
  // Exports the package's context module as lucide-react-native/context so the app imports
  // LucideProvider without loading the barrel that evaluates every icon. Remove when an installed
  // release exports ./context.
  {
    nodeModulesPath: "packages/app/node_modules/lucide-react-native",
    patchPrefix: "lucide-react-native+",
    cwd: "packages/app",
  },
  // Reconcile ResponderEventPlugin trackedTouchCount and ResponderTouchHistoryStore touchBank with
  // nativeEvent.touches.length so an unmatched touch start or single-pointer synthetic cancel
  // (e.g. Modal dismiss while touching, RNGH pinch takeover, or double ACTION_DOWN in
  // ReactRootView/ReactModalHostView) self-heals instead of leaving trackedTouchCount > 0 or stale
  // active contacts in touchBank. Remove once upstream React/React Native reconciles both.
  {
    nodeModulesPath: "node_modules/react-native",
    patchPrefix: "react-native+",
  },
  // Keep Android PasteTextInput aligned with RN AndroidTextInput (omit iOS-only
  // onSelectionChangeShouldSetResponder), plus ref/eventCount/trailing-newline fixes.
  {
    nodeModulesPath: "node_modules/@mattermost/react-native-paste-input",
    patchPrefix: "@mattermost+react-native-paste-input+",
  },
  // GPUI's V8 has no streams, and the highlight engine extends TransformStream as soon as it is
  // imported. Paseo pushes code into the tokenizer and never pipes through it. Remove when GPUI
  // provides TransformStream or the engine no longer requires it at import.
  {
    nodeModulesPath: "node_modules/@pierre/highlights",
    patchPrefix: "@pierre+highlights+",
  },
  // Backport of https://github.com/mermaid-js/mermaid/pull/8459 (lexer half): a flowchart label
  // with an "@" parses. The patch header has the details. Remove when the app uses mermaid 12.
  {
    nodeModulesPath: "node_modules/mermaid",
    patchPrefix: "mermaid+",
  },
  // Windows installer: the NSIS check for a running app counted a single matching process as none
  // in Windows PowerShell 5.1, so a silent update installed over the running app and failed
  // (getpaseo/paseo#13138). Wraps the process query in @(...).
  // Remove when the installed electron-builder includes electron-userland/electron-builder#10454.
  {
    nodeModulesPath: "node_modules/app-builder-lib",
    patchPrefix: "app-builder-lib+",
  },
  // Receiving shares from other apps (https://github.com/getpaseo/paseo/discussions/8035):
  // - iOS extension: accept items that register only their own document type (a .pptx with no
  //   public.file-url), keep text files that arrive as file URLs, keep the sender's file name for
  //   data-backed items, open security-scoped files. Upstream: expo/expo#53188.
  // - Android: decide text vs file by whether EXTRA_STREAM is present instead of by MIME type, so a
  //   shared .txt/.md arrives as a file and a text/html share as text; read EXTRA_TEXT as a
  //   CharSequence. Upstream: expo/expo#51646 (open) and #51648 (merged). Android builds
  //   expo-sharing from source (packages/app/package.json expo.autolinking.android.buildFromSource)
  //   so this hunk applies; drop that entry together with this patch.
  // - Both: give each copy a unique name. Upstream: expo/expo#51839 (merged).
  // Remove when the installed expo-sharing ships equivalent fixes.
  {
    nodeModulesPath: "packages/app/node_modules/expo-sharing",
    patchPrefix: "expo-sharing+",
    cwd: "packages/app",
  },
  {
    nodeModulesPath: "packages/server/node_modules/@opencode-ai/sdk",
    patchPrefix: "@opencode-ai+sdk+",
    cwd: "packages/server",
  },
  // Windows: wait 30 s instead of 5 s for the ConPTY output worker to report ready. A loaded
  // machine delays that message past 5 s, and the program then exits with code -1 before it
  // starts. Upstream keeps 5 s through 1.2.0-beta.18; keep while the server uses node-pty.
  // Check both root-hoisted and server-nested installs so workspace hoisting does not skip it.
  {
    nodeModulesPath: "node_modules/node-pty",
    patchPrefix: "node-pty+",
  },
  {
    nodeModulesPath: "packages/server/node_modules/node-pty",
    patchPrefix: "node-pty+",
    cwd: "packages/server",
  },
];

const installedPackages = patchedPackages.filter(({ nodeModulesPath }) =>
  existsSync(nodeModulesPath),
);

if (!existsSync("patches") || installedPackages.length === 0) {
  process.exit(0);
}

const patchFiles = readdirSync("patches").filter((file) => file.endsWith(".patch"));

const isWindows = process.platform === "win32";
const cmd = isWindows ? "patch-package.cmd" : "patch-package";

let failed = false;
for (const [index, { nodeModulesPath, patchPrefix, cwd = "." }] of installedPackages.entries()) {
  const files = patchFiles.filter((file) => file.startsWith(patchPrefix));
  if (files.length === 0) {
    continue;
  }
  const outcome = applyPatches(cwd, files, index);
  if (outcome === "applied") {
    continue;
  }
  failed = true;
  if (outcome === "unavailable") {
    continue;
  }
  // patch-package cannot apply a patch that changed after an earlier version of it was
  // applied. Without the package, the next install fetches it clean and applies the patch.
  rmSync(nodeModulesPath, { recursive: true, force: true });
  console.error(
    `postinstall-patches: removed ${nodeModulesPath} because its patch did not apply. ` +
      "Run npm install again to reinstall it with the current patch. " +
      "If it fails again on the clean package, the patch is out of date and must be regenerated.",
  );
}

process.exit(failed ? 1 : 0);

function applyPatches(cwd, files, index) {
  const tempPatchDir = join(".tmp", `postinstall-patches-${process.pid}-${index}`);
  mkdirSync(tempPatchDir, { recursive: true });
  for (const patchFile of files) {
    copyFileSync(join("patches", patchFile), join(tempPatchDir, patchFile));
  }

  let result;
  try {
    result = spawnSync(cmd, ["--patch-dir", relative(cwd, tempPatchDir), "--error-on-fail"], {
      cwd,
      shell: isWindows,
      stdio: "inherit",
      windowsHide: true,
    });
  } finally {
    rmSync(tempPatchDir, { recursive: true, force: true });
  }

  if (result.error) {
    console.error("postinstall-patches: patch-package failed to spawn:", result.error.message);
    return "unavailable";
  }
  return result.status === 0 ? "applied" : "rejected";
}

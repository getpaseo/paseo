# Android

## App variants and EAS profiles

`APP_VARIANT` and `PASEO_ANDROID_NIGHTLY` drive variants in `packages/app/app.config.js`:

| Variant       | App name      | Package ID         | Firebase config secret         |
| ------------- | ------------- | ------------------ | ------------------------------ |
| `production`  | Paseo         | `sh.paseo`         | `GOOGLE_SERVICES_FILE_PROD`    |
| `development` | Paseo Debug   | `sh.paseo.debug`   | `GOOGLE_SERVICES_FILE_DEBUG`   |
| `nightly`     | Paseo Nightly | `sh.paseo.nightly` | `GOOGLE_SERVICES_FILE_NIGHTLY` |

EAS profiles in `packages/app/eas.json`: `development`, `production`, `production-apk`, `nightly-apk`, and `nightly-ios`.

## Version codes

`packages/app/native-release-version.js` is the single source of truth for native and F-Droid version-code math. Do not re-derive these numbers elsewhere.

- Base formula: `major * 1_000_000 + minor * 1_000 + patch` (ignores prerelease metadata on Android).
- iOS reserves 1,000 slots per version (`versionCode * 1_000 + slot`): beta `N` uses `N`, stable uses `999`. Minor `999` is reserved for iOS Nightly (`0.999.0`).
- Nightly builds (`X.Y.Z-nightly.YYYYMMDD.N`, `1 <= N <= 99`) use `YYYYMMDDNN` on both platforms.
- Do not re-enable EAS remote version counters or Android `autoIncrement`; F-Droid needs build numbers in the repo.

## Local toolchain and emulator loopback

Pin `android-sdk 21.0` in `.tool-versions`, not `latest`. The mise plugin's `latest` resolved to an ancient `1.0` bundle whose `sdkmanager` predates `emulator`.

The Android emulator does not share host loopback (`localhost` is the emulator itself). Point both Metro and the daemon at `10.0.2.2`, or use `adb reverse`:

```bash
REACT_NATIVE_PACKAGER_HOSTNAME=10.0.2.2 \
  EXPO_PUBLIC_LOCAL_DAEMON=10.0.2.2:$PASEO_SERVICE_DAEMON_PORT \
  npm run android
```

Alternative: run `adb reverse tcp:8081 tcp:8081` and `adb reverse tcp:$PASEO_SERVICE_DAEMON_PORT tcp:$PASEO_SERVICE_DAEMON_PORT`, then pass `localhost`. Remember `EXPO_PUBLIC_LOCAL_DAEMON` is inlined at Metro bundle time (`npx expo start -c` on change).

## Dogfood APKs and diagnostics

`npm run build:apk` writes `artifacts/paseo-dogfood-universal.apk`; `npm run build:apk:arm64` writes `artifacts/paseo-dogfood-arm64.apk`. Both enable `PASEO_WATCHDOG_BUILD=1` and the React profiling renderer while keeping package ID `sh.paseo`.

- Collect logs from Files → Downloads → **Paseo diagnostics** (eight rotating `.jsonl` files, ~5 MiB each). Reinstall can orphan older files.
- `android.frame.metrics` uses native `monoMs`; JS events use `jsMonoMs`. Convert using `workspace.switch.press` (`monoMs = jsMonoMs - clockJsMonoMs + clockMonoMs`).
- A heartbeat overdue by more than 500 ms (250 ms interval) logs a stall gap; it bounds unresponsive time rather than naming a blocked stack. `recorder.dropped` means the queue overflowed, so missing events do not prove inactivity.
- Set `PASEO_REACT_PROFILING=0` to disable React commit timings. System trace markers (`perfetto`) require `PASEO_PROFILE_BUILD=1` and do not write Downloads files.

## Native runtime traps

- **Scroll view (`modules/paseo-scroll`):** See [chat-timeline.md](chat-timeline.md) for the timeline corrections. Register the module before React Native core through its Expo config plugin because prebuilt `react-android` ignores Java patches inside `node_modules`.
- **View preallocation (`src/view-preallocation`):** Prevents [react-native#60018](https://github.com/facebook/react-native/issues/60018) by keeping plain `View`s out of the queue. Three things bypass it: view transitions (flag off), `useTraitHiddenOnAndroid`/`enableViewCulling` (both off), and toggling `display: "contents"` on a non-plain component. On React Native upgrades, break on `PreAllocateViewMountItem.execute` and verify `fabricComponentName` is never `RCTView`. Delete once upgraded past [react-native#60019](https://github.com/facebook/react-native/pull/60019).
- **React version lockstep:** Keep `react` and `react-dom` pinned to the exact React version embedded by `react-native-renderer` in the installed `react-native` release. A newer patch can build cleanly and crash on Android startup with `Incompatible React versions`.

## Refresh rate

On OPPO, OnePlus and realme devices, `modules/paseo-refresh-rate` sets the window's
`preferredRefreshRate` to the display's highest mode at the current resolution whenever the activity
enters the foreground. Other devices keep the system's own policy, which already gives apps the
panel's peak.

ColorOS picks each window's refresh rate in its own service from a per-package table. A package it
does not list gets a 60 Hz window request, and DisplayModeDirector turns that into a render range of
`[0, 60]`, so SurfaceFlinger's touch boost stops at 60 Hz too. On an OPPO Pad (OPD2501, ColorOS 16)
Paseo rendered every scroll at 16.7 ms while System Settings, which the table lists, got 120 Hz.

What the policy reads:

- `View.setRequestedFrameRate` and `SurfaceControl.Transaction.setFrameRate`, on a `SurfaceView` or
  on a child layer of the window, reach SurfaceFlinger and stay under the 60 Hz range.
- `preferredDisplayModeId` and `preferredRefreshRate` are honoured and measured the same. The module
  uses `preferredRefreshRate` because it asks for a rate, not a display mode, so it never ties the
  window to a resolution.

The request raises the ceiling only. A static screen still drops to the idle rate, the same as it
does for System Settings, so the panel is not pinned at 120 Hz while the app sits open.

To check it on a device:

```bash
adb shell dumpsys oplusscreenmode | grep -A2 "Refresh rate changing"   # ColorOS decision per window
adb shell dumpsys SurfaceFlinger | grep -A1 "^Pacesetter Display"     # renderRate actually in use
```

`mActiveSfDisplayMode` in `dumpsys display` can report 120 Hz while SurfaceFlinger renders at 60, so
read `renderRate`. Compare frame gaps from `dumpsys gfxinfo <package> framestats` read while a
swipe is still running; frames captured after the finger lifts are at the idle rate whatever the
request.

## F-Droid source-only builds

`expo prebuild` edits `packages/app/package.json` in place under F-Droid mode, and `--clean` does not undo it. Always build in a disposable clone (`git clone --local --no-hardlinks`), and pass `PASEO_FDROID_BUILD=1` to **install, prebuild, and Gradle**:

```bash
BUILD_DIR="$(mktemp -d)" && git clone --local --no-hardlinks . "$BUILD_DIR" && cd "$BUILD_DIR"
PASEO_FDROID_BUILD=1 npm ci
npm run build:app-deps
cd packages/app
PASEO_FDROID_BUILD=1 APP_VARIANT=production npx expo prebuild --platform android --clean --non-interactive
cd android
PASEO_FDROID_BUILD=1 ./gradlew assembleRelease --no-daemon --max-workers=1 -Dorg.gradle.parallel=false
```

- Keep the Gradle run serial and daemon-free; parallel workers exhaust memory when compiling all Expo modules from source.
- Pass `-PreactNativeArchitectures=<abi>` (`armeabi-v7a`, `arm64-v8a`, `x86`, `x86_64`) for single-ABI builds. The version code becomes `baseVersionCode * 10 + abiSuffix` (`1..4`); F-Droid metadata uses four `VercodeOperation` blocks (`10 * %c + 1` through `4`).
- Keep excluded npm packages (camera, Firebase, dev-client) installed; the F-Droid profile strips only their Android native modules and config plugins.
- Keep `resourceClass: "large"` on EAS `production-apk`; default workers OOM-kill Hermes with exit code 137.

### F-Droid store metadata

F-Droid reads `fastlane/metadata/android/<locale>/` at the repo root (`en` becomes `en-US`). Google Play shares those screenshot symlinks; see [Store screenshots](release.md#store-screenshots).

`npm run fdroid:changelogs` (wired into the npm `version` lifecycle) writes four ABI-coded entries per stable release and aborts if `CHANGELOG.md` lacks the version heading. It must run before tagging because fdroidserver reads metadata from the tag commit. Beta releases are a no-op.

See [release.md](release.md) for EAS store submissions and [release.md#nightly](release.md#nightly) for Android Nightly.

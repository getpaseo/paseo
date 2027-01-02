# Mobile Testing

Agent Device `.ad` scripts are the primary mobile E2E format (`npm run test:e2e:mobile`); Maestro flows remain under `packages/app/maestro/` and can run via `agent-device test <path> --maestro`. See `packages/app/maestro/README.md` for Maestro flow details and individual `packages/app/e2e/mobile/` directories for scenario flags.

## Agent Device gotchas

- `agent-device close --session <name>` writes the recorded `.ad` script. Keep selectors based on stable IDs and assert with `wait`, `get`, `is`, or `find`. Screenshots are evidence, not assertions.
- `--update` is retained for compatibility but no longer rewrites scripts. Edit diverged scripts deliberately and rerun from the start.
- Set `PASEO_MOBILE_E2E_METRO_PORT` when reusing an existing worktree Metro port.

## Emulator and simulator traps

- **Play-image Android emulators:** Gmail and Calendar welcome screens launch on their own, steal input focus, and trigger `IME did not become visible`. Disable both before running:
  ```bash
  adb shell pm disable-user --user 0 com.google.android.gm
  adb shell pm disable-user --user 0 com.google.android.calendar
  ```
- **Android accessibility and keyboard bounds:** Android omits chat and composer nodes from the accessibility tree while suggestions are open, and still reports rows behind the keyboard. Compare bounds against a snapshot of the empty composer in the same keyboard state.
- **Android `pointerEvents`:** Unlike web, Android ignores `pointerEvents` on text. Test section-header label taps directly on Android.
- **Android `adb` drag-hold:** `adb shell input swipe` does not hold still long enough to arm a 180 ms drag. Send `input motionevent DOWN`, wait 500 ms, then send `MOVE` events and `UP`.
- **iOS visibility lookup:** Agent Device includes offscreen scroll descendants on iOS, so `assertNotVisible` cannot prove starting scroll position. Compare screen bounds and screenshots instead.
- **Maestro `inputText`:** Controlled `TextInput`s drop characters silently under character-by-character typing. Use uncontrolled ref-backed inputs (`defaultValue` + `useRef`) for E2E-typed fields.
- **Maestro screenshots and app launch:** `takeScreenshot` writes to the current working directory (`cd` into a temp directory first). Omit `launchApp` against a running dev app. Prefer direct connection (`127.0.0.1:6767`) over relay pairing.

## UIKit modal presenters (iOS)

Do not invoke native presenters (`PHPickerViewController`, `UIDocumentPicker`) while an RN `Modal` is still dismissing; UIKit dismissal spans multiple frames beyond React unmount and traps touches behind an invisible backdrop. The shared menu engine (`packages/app/src/components/ui/menu/`) defers `onSelect` until `Modal.onDismiss` completes; reuse it instead of adding a new timing shim.

## Local iOS device builds

Native changes cannot be tested over Metro or EAS Update. Rebuild the dev client with `APP_VARIANT=development`:

```bash
cd packages/app && npm --prefix ../.. run build:client
APP_VARIANT=development npx expo prebuild --platform ios
APP_VARIANT=development npx expo run:ios --device
```

- **`APP_VARIANT=development` is required:** The default is `production`, which builds `sh.paseo` and collides with the App Store install.
- **Stale dev client symptoms:** `Cannot find native module ...` aborts `_layout.tsx` and triggers misleading `Route "./X.tsx" is missing default export` warnings.
- **Xcode `No Accounts` error:** Check the build log line above it for `missing Xcode-Token`. Verify with `security find-generic-password -s "Xcode-Token"`, then re-sign in via Xcode → Settings → Accounts. `CODE_SIGN_STYLE=Manual` fails on Xcode-managed profiles.
- **Headless launch exit:** `xcrun devicectl device process launch` exits `0` immediately when the screen is off. Confirm with a control app before blaming the build.

## Audio interruption and release checks

Both audio fixes require a native rebuild (not OTA):

- **Telephony focus check:** Start voice mode, background Paseo, run `adb emu gsm call 5551234`, foreground while ringing, then run `adb emu gsm cancel 5551234`. Expect no `RuntimeException: Audio focus request failed`.
- **iOS background-music release:** Play music on Bluetooth earbuds, run dictation once, stop, and verify music resumes at full quality before and after backgrounding (`packages/app/src/audio/audio-engine.native.ts`).

For Unistyles + `Animated.View` crashes, see [unistyles.md](unistyles.md).

## Reproducing unreliable Android connections

From a checkout with `npm run build:server` complete, start the isolated lab:

```sh
node --import tsx scripts/android-network-lab.mts
```

Select an emulator with `ANDROID_SERIAL`. Run the printed `adb reverse` command,
pair via Direct connection to the printed address, and open the Network lab
workspace. The fake agent starts with one turn. The lab prints elapsed milliseconds
for connection changes and a counter for provider turns. Use only synthetic data.

| Lab command | Test                                                                                         |
| ----------- | -------------------------------------------------------------------------------------------- |
| `delay 750` | Add 750 ms each way. Send a prompt and check for a single new turn.                          |
| `up`        | Drop phone traffic. Tap Send, then enter `cut` within one second.                            |
| `down`      | Drop daemon replies. Tap Send, wait for the turn count to advance, then enter `cut`.         |
| `stale`     | Drop both directions until the next socket opens. Return from Home and time the replacement. |
| `blackhole` | Drop both directions including new connections. Use `cut` to restore service.                |
| `cut`       | Close all proxied sockets and restore normal traffic for replacements.                       |
| `message`   | Send from a separate healthy client while Android is in the background.                      |
| `normal`    | Restore traffic without closing sockets.                                                     |
| `quit`      | Stop the proxy and test daemon.                                                              |

Each send should result in one new turn, one visible prompt, and an empty
composer without a send error. Compare the timestamps of the foreground action
and next connection separately from the time the UI takes to catch up. The proxy
drops stream data to model a broken path. It does not model TCP packet recovery,
carrier handoff, or the encrypted relay. Remove the ADB reverse mapping afterward.

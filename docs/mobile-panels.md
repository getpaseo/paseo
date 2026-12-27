# Mobile Panels

Compact layouts share one interaction across three destinations (`agent-list` left, `agent` center, `file-explorer` right). Wide layouts reuse `agent-list` for the swipeable navigation overlay.

## One Position

One normalized value (`-1`, `0`, `1`) drives both drawer transforms and both backdrop opacities. Width is only a projection input (`leading.width` or window width). Do not add a second translate value, backdrop value, or width-sync effect.

When `ViewportSnapshot` changes, `MobilePanelsProvider` cancels in-flight motion and snaps to `effectiveOverlay`. Keep `reconcileOverlayIntent` clearing stale targets across layout crossings so a stale `file-explorer` never blocks wide navigation swipes.

## Native Driver vs Reanimated

Native cannot use Reanimated for panel slides: Reanimated pauses ShadowTree commits while React commits, freezing slides during workspace switches or streaming. Native uses `Animated` with `useNativeDriver: true`; web uses Reanimated.

- Compute interrupted native slide start positions from the single curve and duration in `position.ts`.
- Finger tracking crosses JS on native (only JS can write an `Animated.Value`); apply JS selections synchronously via `runOnUISync`.
- Native `Animated` ignores Reduce Motion, so `getMobilePanelSlideStart` handles it for both drivers.
- Keep closed overlays laid out at `left/right: -width` with one immutable `Animated.multiply(progress, widthValue)` graph and no container opacity animation (prevents iOS `UIGlassEffect` cold-launch breakage).

`FORCE_REACT_RENDER_FOR_SETTLED_ANIMATIONS` must stay `false` in `packages/app/package.json` until Reanimated 4.4.3 / RN 0.83: its collector drops entries older than two seconds during JS stalls, reverting settled views.

## Layout & Retention Traps

- `react-native-screens` sizes each `<Screen>` from native `frameSize`, so `ThemedStack` renders `<CenterSlot>` inside each leaf screen (skipping `nestedNavigatorScreens`) to pin the idle width on frame 1.
- Keep hidden native overlays laid out; collapsing scroll ranges resets Android scroll offsets during touch release.
- Never reorder keyed retained roots by LRU (Fabric `addViewAt` / `removeViewAt` failures on Android).
- Never suspend retained native subtrees with `Suspense` or `react-freeze` (web chat suspends through `retained-chat-content.web.tsx`).
- Never wrap native panel hosts or animated panel nodes in appearance keys or Unistyles dynamic styles.
- Keep `SidebarModelProvider` outside `MobileGestureWrapper` so Gesture Handler's `collapsable={false}` reaches the native `View`.
- Gesture progress must not update React state. At gesture start, `MobilePanelsProvider` publishes only the opening overlay panel via `useIsMobilePanelOpening` so compact native Explorer can mount on demand on the first opening swipe without idle pre-mounting or re-rendering other panels.

## Gesture Handler 2.32 Traps

- Two-phase manual arbitration: after activation, stop running begin checks or the gesture self-cancels.
- On iOS, manual pans can cancel via `onFinalize` without `onEnd`, and resigning `active` `AppState` can drop both; snap active gestures back on `AppState` exit.
- On Android, the Gesture Handler patch dispatches intercepted `CANCEL` events to views below so chat text does not long-press select behind an open drawer.
- On web, the patch disables pointer capture on disabled hosts so text selection is not trapped; phone web opens drawers only from the 32px edge. Touch-only pans fail mouse pointers at down.

## Verification

`model.test.ts`, `position.test.ts`, and `provider.browser.test.tsx` cover state transitions and web swipes. No automated test drives the native driver; check drawer motion on a device.

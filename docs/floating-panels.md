# Floating Panels

Non-obvious cross-platform traps for anchored popovers, menus, tooltips, hover cards, and sheets.

## Gotcha 1 — Android touch hit-test by parent bounds

`ViewGroup.dispatchTouchEvent` drops touches outside a parent's bounds even with `overflow: visible`. Choose the escape hatch by whether the underlying input can lose its keyboard:

- **`@/components/ui/modal`** opens a new Android window (starts fresh hit-testing, wrap gesture children in `GestureHandlerRootView`, sizes edge-to-edge on frame 1 so it does not snap down). Use when the underlying input can lose its keyboard.
- **`@gorhom/portal`** hoists into a full-screen host in the same window so the IME stays attached.

On web, mount dropdowns and comboboxes in `overlay-root`, not RNW `<Modal>`/`<dialog>`: browser top-layer dialogs ignore `z-index` and paint over toasts and tooltips.

Global/root overlay hosts must carry the opener's `OverlayLayerProvider` (or capture `useGlobalWebOverlayLayer` on open). Never add component-local global Escape listeners, or stacked overlays both close on one press.

## Gotcha 2 — Portal breaks lifecycle and coordinate inheritance

- Portals stay mounted when a retained screen hides; gate `visible` on focus (`isPaneFocused`).
- `@gorhom/portal` is not a React portal: context resolves at the _host_, not the call site.
- Position relative to the host (`anchorRect - hostRect`), never raw window coordinates.
- `patches/@gorhom+portal+1.0.14.patch` moves portal state to a per-host store (prevents full-app fiber scans) and adds PR #62 keys (closing one overlay will not remount siblings). Do not put per-overlay state in a root context.

## Gotcha 3 — Keyboard layout and portal anchors

`@/keyboard/shift` owns keyboard motion. Android uses Reanimated; iOS uses native-driver `Animated` because updating a Reanimated value per frame interrupts UIKit's hide animation.

On iOS, `KeyboardTranslateView` commits its resting lift as a React prop because Fabric paints the committed transform before the native driver catches up. Keep `enabled` tied to a resize (and use two translate views in `composer/dock` so fullscreen toggles resize only the composer slot).

Do not animate layout props during keyboard moves on Android Fabric (~10 ms/frame Yoga clones). Stream lists take no keyboard inset; see [chat-timeline.md](chat-timeline.md).

Never measure an anchor with `measureInWindow` and subtract keyboard shift on iOS: native-driver transforms diverge from the shadow tree. Use `useKeyboardAnchor().measureAtRest` (`measureLayout`) and spread its `translation` onto a `KeyboardTranslateView` inside the portal. Keep `defaultValue` current on `text-input.native.tsx` because Fabric re-measures Android inputs from JS text on frame changes.

## Gotcha 4 — Host-relative positioning before platform offsets

Compute `anchorRect - hostRect` first. Under Android edge-to-edge, `measureInWindow`, `pageY`, and full-screen `Modal` share one coordinate space from the screen top; do not add `StatusBar.currentHeight`.

## Gotcha 5 — The two-measurement flash

When positioning needs both `anchorRect` and `contentSize`, return `null` until `anchorRect` arrives. Once `anchorRect` is set, render at final width with `opacity: 0` until `contentSize` lands. Never use `top: -9999`.

## Gotcha 6 — Bottom sheet refs are not lifecycle truth

- Track an explicit phase (`closed` / `presenting` / `presented` / `dismissing`), not `ref != null`.
- Close React state from `onDismiss`, never `onChange(-1)` (in a stack, `-1` also means covered).
- Guarded sheets pass `enableDismissOnClose={false}`, run guards from `onClosed` (an interrupted mount leaves Gorhom's index at `-1`, hiding `onChange`), and call `close()` rather than `dismiss()`.
- Pass Gorhom an object ref; callback refs silently break provider dismissal, replacement, and restoration.
- Request `backdropOpacity` instead of a caller-owned backdrop so the shared web backdrop handles stacking.

All sheets use `IsolatedBottomSheetModal` so one modal queue governs the app.

## Gotcha 7 — A sheet cannot read context from its call site

Because `@gorhom/portal` resolves context at the host (Gotcha 2), providers wrapped around the modal are invisible inside it. `IsolatedBottomSheetModal` requires `contextBridge` (pass `null` when nothing local is needed) to re-provide near-side contexts on the far side. `SheetHostScope` avoids manual bridging by hosting the sheet locally while forwarding the same modal queue.

## Gotcha 8 — Read safe-area insets where the overlay draws

Three containers zero safe-area edges for descendants: `SheetBottomInset` (bottom), `useContentAreaFrameInsets` (left/right), and wide-web `WindowLayoutSurface` (top). Read insets where the overlay draws:

- Gorhom sheets read inside their children.
- RN `Modal` passes the call site's context straight through; wrap content in `WindowSafeArea`, never a nested `SafeAreaProvider` (on Android its bottom inset flickers `24 -> 0 -> 24`).
- Panels in `FloatingPanelPortalHost` read inside the portal.
- Full-surface overlays read `useWindowSafeAreaInsets()`.

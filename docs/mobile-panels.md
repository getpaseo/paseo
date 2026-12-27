# Mobile panels

Compact layouts have three mutually exclusive destinations:

- `agent-list` on the left
- `agent` in the center
- `file-explorer` on the right

They are one interaction, not two independent drawers. The implementation lives in
`packages/app/src/mobile-panels/`.

Wide layouts reuse `agent-list` for the navigation overlay. When the left dock is collapsed or
yields its width, a touch swipe reveals the same sidebar over the workspace at the resolved sidebar
width. The workspace does not move, and the saved dock preference does not change.

## Ownership

React/Zustand owns the durable intent:

```ts
interface MobilePanelSelection {
  target: "agent-list" | "agent" | "file-explorer";
  revision: number;
}
```

Every semantic target change increments `revision`. Repeating the current target is idempotent.
Compact panel selection is not persisted; a cold start begins at `agent`.

An overlay sidebar holds `agent-list`, and only a compact layout holds `file-explorer`.
When compact Settings opens from the sidebar, route changes and `onLayout` precede native screen
appearance, so the sidebar slides away using its existing `position` motion once Settings begins
appearing on native (or lays out on web). Compact Settings root stays mounted as a peer screen
behind the sidebar drawer (like Schedules): opening the sidebar via Back or left-edge swipe slides
the sidebar over Settings without leaving `/settings`, and closing the sidebar reveals Settings
again.

`ShellLayoutProvider` (`packages/app/src/shell-layout/`) solves `leading` and `trailing`
placements (`dock`, `overlay`, `hidden`) synchronously from
`ViewportProvider`'s single atomic `ViewportSnapshot`. It exposes `effectiveOverlay` as the single
read path and reconciles stale targets in `panel-store` through `reconcileOverlayIntent`. A stale
`agent-list` would reopen the overlay on the next collapse; a stale `file-explorer` after widening
would block the navigation swipe, which begins only from `agent`. When `ViewportSnapshot` changes
(rotation, fold/unfold, or window resize), `MobilePanelsProvider` synchronously cancels any
in-flight animation or swipe and snaps straight to `effectiveOverlay` with zero bounce.

The UI worklet owns transient motion:

- one normalized position (`-1` left, `0` center, `1` right), held or sliding (`position.ts`)
- the current motion target
- the active gesture's starting revision
- pending gesture commits awaiting their JS store echo
- the last settled target

React publishes the active panel only when the canonical target and a UI-thread position at rest
agree at the final anchor with no pending gesture commits. Retained content never observes gesture previews,
progress, or an unsettled target.
The gesture hosts stay mounted. A pointer capture on a paragraph confines browser selection to that
paragraph, so the Gesture Handler web patch keeps it off: initially disabled hosts register no
pointer listeners, and an enabled host captures only a pointer its handler still tracks after
pointer-down. The touch-only navigation pans fail a mouse at pointer-down and never capture it.
UI-thread worklets own pointer interactivity from `motionTarget` — an opening overlay accepts
touches and close swipes immediately, and a closing overlay releases them immediately — while the
position driver hides an overlay at the center, and React owns settled panel activity and
accessibility. Keep hidden native overlays laid out: collapsing
their scroll ranges makes Android spring retained offsets back to zero during touch cancellation or
release. Native panel hosts and their dependent draggable lists
also retain identity across appearance hydration and settings changes. Do not wrap those hosts in
appearance keys; see [Unistyles appearance boundaries](unistyles.md#runtime-theme-patching-for-user-preferences).

## Position drivers

The UI thread decides where the drawers go; a platform driver moves them. Native
(`position-driver.tsx`) uses React Native's `Animated` with `useNativeDriver: true`. Web
(`position-driver.web.tsx`) uses Reanimated.

Native cannot use Reanimated here. Reanimated commits a transform through Fabric's ShadowTree and
pauses those commits while React commits, so a slide that overlapped a workspace switch or a
streaming chat stopped part way, with the UI thread idle. The native driver updates the views without
a ShadowTree commit. What follows from that:

- The native driver reports no frames. The UI thread computes the live position of a running slide
  from the same curve and duration, which is what a gesture interrupting it starts from. Change the
  curve or duration in `position.ts` only.
- Finger tracking crosses the JS thread on native, because only JS can write an `Animated.Value`. A
  blocked JS thread delays a drag.
- A selection from JS applies to the driver before the store's listeners return (`runOnUISync`), so
  the slide starts ahead of the React render the same change causes. Keep it synchronous.
- Views that take the driver's styles are `PanelMotionView`. Anything Reanimated needs, such as
  pointer events, goes on a separate node.
- Native `Animated` ignores the system Reduce Motion setting, so reduced motion is decided where a
  slide is planned (`getMobilePanelSlideStart`), for both drivers.
- Closed overlays rest offscreen in static layout (`left: -width` / `right: -width` inside an
  `overflow: "hidden"` host), so both closed overlays and docked panels share `translateX = 0` and
  `backdrop.opacity = 0` at position `0`. The native driver keeps one immutable
  `Animated.multiply(progress, widthValue)` graph for the lifetime of `MobilePanelOverlay` and
  never animates overlay container opacity, so `dock <-> overlay` transitions commit atomically in
  Fabric without out-of-band native writes, dual-graph overwrites, or iOS `UIGlassEffect`
  cold-launch breakage.

## Why one position

Both transforms and both backdrop opacities are derived from the same normalized position. Panel
width is only a projection input: the window width on the right, and on the left `leading.width`
from `ShellLayout` (the full window on compact layouts, the saved sidebar width clamped to the safe
viewport on wide ones). The dock, the overlay, and their gestures read that one value. Rotation
changes the projection and snaps to the settled `effectiveOverlay`.

This makes these invalid states unrepresentable:

- a panel and its backdrop disagreeing
- left and right drawers both claiming to be open
- a width-sync effect resetting an active drag
- one animation context settling a transition owned by the other

Do not add another panel translate value, backdrop value, or width synchronization effect.

## Ordering and interruption

A gesture may begin against the current `motionTarget` on that drawer's side without waiting for an
in-flight slide to settle, dragging smoothly from the live `position`. It captures the effective
revision (including any gesture commits still awaiting their JS store echo) when it becomes active.
Per-frame updates are accepted only while that revision still owns the gesture.

When a delayed echo of an earlier gesture commit arrives from JS, it advances the canonical revision
without interrupting a newer drag or reverse slide. When a genuinely new React command arrives
during a drag, its newer revision clears pending commits and gesture ownership and starts motion
toward its target, even an unchanged one: docking mid-swipe keeps `agent` and still returns
the dragged position to its anchor. The older gesture's remaining updates and finish callback are
ignored.
Canceled gestures return to the latest effective target. On iOS, Gesture Handler 2.32 can cancel an
active manual-activation pan via `onFinalize` without firing `onEnd`, and resigning `active`
`AppState` can reset a recognizer without either callback; `onFinalize` cancels any still-current
gesture and `MobilePanelsProvider` snaps any active gesture back to its effective target when
`AppState` leaves `active`. A successful gesture starts its finishing
motion immediately; the matching React command adopts that motion instead of restarting it. Position
settlement and command acceptance may arrive in either order. Activity changes after both agree on
the same target with no pending gesture commits.

Manual gesture arbitration has two phases:

1. Before activation, determine whether horizontal intent may begin.
2. After activation, stop running begin checks and let the active revision own updates.

Re-running the begin gate after activation self-cancels the gesture because an active gesture is, by
definition, no longer eligible to begin.

## Integration rules

- Callers request semantic targets through `panel-store`; they never write shared values.
- Gesture behavior comes from the explicit hooks in `mobile-panels/gestures.ts`.
- A horizontal scroller keeps the touches that start on it: no panel opens or closes under it. Use
  `ScrollView` or `FlatList` from `components/ui/scroll-view` with `horizontal`; plugins get the same
  components from `@getpaseo/plugin/client/ui`. An `Animated.ScrollView` puts
  `usePanelAwareHorizontalScrollGesture` on its own `GestureDetector`. The gesture blocks the
  provider's pans and the nearest explorer close pan. Browsers scroll an overflow container
  themselves and cancel the page's pointer stream, so the web `ScrollView` needs no gesture. The diff
  document's scroller differs on purpose: at its leading edge it waits for the explorer close pan.
- On Android, Gesture Handler's root swallows the rest of a touch once a pan takes it, and Android
  never sends CANCEL to the views below. The Gesture Handler patch dispatches that CANCEL through
  Android to the views that received the touch, including when the pan activates on the lift or
  Android cancels the touch. Without it, chat text long-presses behind the open drawer and selects
  a word. Hit-testing the touch point instead misses text under a sibling that covers it without
  taking touches. While a native gesture still drives its view, such as a scrolling horizontal
  scroller, Android's CANCEL would stop it, so only the other views under the finger are cancelled.
  `InterceptedTouchCancelTest` in the patch covers both rules.
- Navigation gestures accept touch pointers only. Mouse and pen fail at touch-down, so dragging a
  mouse to select text on a hybrid laptop never moves a panel. Browsers without a touch screen
  (`hooks/pointer-capabilities`) never enable them.
- Phone web opens a drawer only from the 32px edge it slides in from, so interior swipes stay with
  terminals, code blocks, and diff scrollers. Native drawers and the wide overlay open from anywhere
  outside the iOS bottom home-indicator safe area. Horizontal-scroll ownership and the open-gesture
  blocker still take precedence.
- A focused interactive surface may block panel-opening gestures through
  `useBlockMobilePanelOpenGestures`. Register only while the conflicting interaction is active and
  unregister when the surface is hidden or unfocused. The blocker never disables gestures that close
  an already-open panel.
- Keep `SidebarModelProvider` outside `MobileGestureWrapper`. The provider shares sidebar derivation
  across consumers, while Gesture Handler requires the wrapper's direct child to be a native `View`
  so its injected `collapsable={false}` reaches Android/Fabric.
- Sidebars render through `MobilePanelOverlay` inside one persistent `RegionSlot` (`packages/app/src/shell-layout/region-slot.tsx`); do not duplicate overlay lifecycle or motion styles in sidebar components. One persistent `LeftSidebar` switches `dock <-> overlay <-> hidden` in place across 600pt crossings so scroll offsets and RNGH gesture hosts survive Android in-place resizes. App chrome owns mounting and presentation; settled panel activity owns overlay work. Idle dock widths are committed synchronously by React from `ShellLayout`; `ResizableDockFrame` attaches Reanimated width only during an active resize-handle drag so `AnimatedPropsRegistry` never overrides a rotation or toggle width. On native, `react-native-screens` (`RNSScreenComponentDescriptor::adopt`) sizes each `<Screen>` from native `frameSize` rather than its parent View, so `ThemedStack`'s `screenLayout` renders `<CenterSlot>` inside each leaf `<Screen>` boundary (skipping `nestedNavigatorScreens`, whose inner `ThemedStack` owns its own leaf screens) to pin the idle settled center-row width from `ShellLayout` on Frame 1 across Workspace, Settings, Schedules, Projects, and Open Project; `CenterSlotActiveContext` prevents any nested `ThemedStack` inside an already-pinned screen from over-pinning a narrower sub-pane. Keep the native overlay laid out while hidden, as on compact layouts.
- The overlay's backdrop covers the whole window; safe-area padding applies to the sidebar and
  workspace content only. It closes by swiping back, tapping the backdrop, or picking a destination:
  workspace destinations close the overlay before navigating. Compact Settings stays mounted behind
  the overlay just like other peer routes.
- Animated panel nodes use React Native static styles plus inline theme values. Do not attach
  Unistyles-generated styles to those nodes; Unistyles and an animation library patching the same
  Fabric node has caused native crashes.
- `FORCE_REACT_RENDER_FOR_SETTLED_ANIMATIONS` stays off in `packages/app/package.json`. It is a
  compile-time flag; changing it needs a native rebuild. With it on, Reanimated 4.3 hands settled
  animated props back to React through a collector that forgets entries older than two seconds. A JS
  stall across an animation's end loses the final value, and the next React commit reverts the view
  to its last synced props. Upstream fixed the collector in 4.4.3, which needs React Native 0.83.
- Gesture progress must not update React state; only the position and the views the driver moves
  change during a drag. At gesture start, `MobilePanelsProvider` publishes only the opening overlay
  panel via `useIsMobilePanelOpening` so compact native Explorer can mount on demand on the first
  opening swipe without idle pre-mounting or re-rendering other panels.
- Hidden tabs and workspaces use `RetainedPanel`. It owns a non-collapsible native root, visibility,
  pointer events, and the active signal consumed by `useRetainedPanelActive`.
- Panels whose gesture wrapper already owns visibility use `RetainedPanelActivity` to provide the
  same active signal without adding another layout root. Persistent animations, timers, polling, and
  shared clocks must subscribe to that signal and stop when their final visible consumer leaves.
- Synchronized step animations use one source. Do not give every instance its own loop. A hidden
  instance stops running the source and keeps its place, because the active signal changes after the
  panel has slid into view; see
  [running-indicators.md](running-indicators.md#hidden-panels).
- Retention order and render order are separate concerns. LRU metadata may change on every switch;
  keyed retained roots must keep a stable sibling order. Moving large retained roots triggered Fabric
  Differ failures (`addViewAt` / `removeViewAt` view reuse) on Android.
- A workspace switch holds a cover until the destination has laid out. Mount-time work that nothing
  on screen needs waits until the revealed frame has painted, because work started on the tick that
  lifts the cover delays that frame: `AfterWorkspaceSwitch` for views, and for host reads
  `useRunAfterWorkspaceSwitch` (from an effect) or `useWaitForWorkspaceSwitch` (from an async read),
  all in `mobile-panels/switch-cover.tsx`. None re-renders the caller when a switch starts. Check what the revealed frame reads before holding a request: the header title waits on the
  first checkout status, so only its refresh can wait.
- `useIsMobilePanelActive` follows the settled target, not the requested target. Position at the
  canonical target's anchor is the settlement signal; animation duration and completion callbacks
  do not own activity. Cancellation publishes nothing.
- Do not suspend retained native subtrees with `Suspense`/`react-freeze`. Suspension changes native
  ownership and can detach descendants. Keep the tree mounted, stabilize its subscriptions/selectors,
  and use the retained-panel active signal to stop timers, polling, and other genuine background work.
  Hidden chat content is suspended on web only, through `retained-chat-content.web.tsx`, where DOM
  nodes carry no Fabric ownership; the native file keeps the chat live.

## Tests

`packages/app/src/mobile-panels/model.test.ts` exercises command, drag, cancellation, interruption,
rapid-command, position-settlement, and width-projection sequences through the transition model. Add
a sequence there whenever ownership or ordering changes. `position.test.ts` covers slide sampling and
the order positions reach a driver, and `provider.browser.test.tsx` runs real swipes through the web
driver. No automated test runs the native driver; check drawer motion on a device.

# Running indicators

Three things animate for as long as an agent works: the six-dot loader in the turn footer
(`components/synced-loader`), the status ring on a running workspace or tab
(`components/status-ring`), and the highlight that sweeps a running tool call's label
(`components/label-shimmer`). A turn can run for an hour, so each of them must cost nothing on the
thread that runs React.

## The rule

A perpetual animation is handed to the platform's animation engine once and then left alone. It
does not go through React state, `requestAnimationFrame`, a timer per frame, or a Reanimated shared
value.

`components/indicator-motion` owns the two pieces every indicator shares:

- `useIndicatorMotion()` says what an indicator does now. Ask this hook; do not read reduced motion
  or visibility yourself.
  - `moving`: it runs.
  - `held`: nobody is watching it, in a retained panel that is not showing, in an app in the
    background, or in a desktop or browser window without focus. It runs nothing and keeps its place.
  - `resting`: the system asks for reduced motion. It draws its resting frame and runs nothing.
- The driver: `loop.web.ts` on web, `clock.ts` on native.

Animate only `transform` and `opacity`. Anything else is painted on the main thread every frame.

## The waiting mark

A workspace or agent with no turn running and `waitingOn > 0` shows the waiting mark instead of
the ring. `waitingOn` is one number per agent: counted background work plus the subscribed agents
with reachable active work. The agent manager computes it (agent subscriptions own the second part,
see [agent-lifecycle.md](agent-lifecycle.md)); the workspace descriptor carries the sum and the
sidebar reads it from there, never from agent lists. The mark is: one 10 px circle stroked with eight equal dashes and gaps, so each dash is a
short arc with its ends cut along the radius. It has no centre dot and does not move, so it needs
none of the machinery above. It is centred in the running ring's frame
(`components/status-ring/waiting.tsx`). Draw it wherever the ring shows for this state and nowhere
else. The frame and its knockout stay the running ring's size so a row never changes height when the
state changes; the smaller ring only leaves more space between the mark and the icon it sits on.
It is `react-native-svg`, the same on web and native. The whole `Svg` is wrapped in
`withUnistyles`, as in the context window ring, so the stroke follows theme changes.

The sidebar row repeats the mark with the number, in the same blue, on the title line before the
time or diff slot (`components/sidebar/workspace-waiting-count.tsx`). It shows whenever the number
is above zero, also while the row is running, and it has the title line's height so it never
changes the row. The Show menu's "Waiting count" item hides it.

Heartbeats are not waiting: they recur until someone stops them, so they never add to `waitingOn`
or move a workspace out of Done. The row shows them as their own muted count after the waiting
count (`components/sidebar/workspace-heartbeat-count.tsx`), read from the descriptor's
`heartbeatCount`, the sum of each agent's `backgroundWork.heartbeatCount`. The Show menu's
"Heartbeats" item hides it.

## Hidden panels

A phone's sidebar slides into view before its panel counts as showing: the panel's active signal
changes when the slide settles, never during it (see [mobile-panels.md](mobile-panels.md)). An
indicator that changes what it draws on that signal changes it in front of the user. A held ring
that drew its resting position jumped to the running position at the end of every slide.

So on native a held indicator stays bound to its clock and stops running it:

- The clock and the loader's ticker count the time they have run, and hold it while nothing runs
  them. They are never set back to zero or to the wall clock.
- While another panel runs the clock, a held view follows it. Measured on an Android emulator with
  six held rings behind a running chat, the app drew the same frames a second as with the rings
  unbound, and CPU on each thread differed by less than it does between two runs.
- While nothing runs the clock, a held view costs nothing: behind an idle chat the app draws no
  frames.
- One commit can stop the last moving indicator and start another, as when the sidebar replaces the
  chat. The clock stops after the commit, so it counts through that without a restart.

Web does not do this: a held indicator on web cancels its loop and draws its resting frame.

## Frames

Keeping the animation off the React thread does not make it free. Every time an indicator moves,
the platform composes and presents the whole window again: `RenderThread` on Android, the GPU
process and macOS's WindowServer on desktop. An indicator that moves with the display holds the
window at 60 or 120 frames a second for as long as an agent runs, with nothing else changing.

So an indicator moves in steps, and the step count is its frame rate:

| Indicator         | Positions                                              | Frames a second |
| ----------------- | ------------------------------------------------------ | --------------- |
| Loader            | 6 per 950 ms                                           | 6               |
| Status ring       | 27 per 900 ms (`STATUS_RING_STEPS`)                    | 30              |
| Tool-call shimmer | 30 to 69 per pass, by label length (`getShimmerCycle`) | 30              |

The ring is the one that matters most: it is on screen in the sidebar and the tab bar whenever any
agent runs, including while you read an idle chat. Its steps are positions the smooth turn passes
through, 1.2 px apart on a 12 px ring. Fewer steps start to read as ticking and buy little: measured
on an Android emulator with one ring on screen, the app used 12–15% of a core with a smooth ring,
8–10% with 27 steps, and 6–7% with either 18 or 12, because the native driver's own tick is what is
left.

Two indicators only share frames when their steps turn over at the same instants. So the ring and
the shimmer move on one grid of steps, `INDICATOR_STEP_MS` in `indicator-motion/steps.ts`: one step
every 1000/30 ms, counted from one origin. A chat with a running tool call in view then draws 30
frames a second for both. A shimmer whose steps fell between the ring's would hold the window at 60.

- The shimmer's pass is a whole number of steps, the one closest to its smooth length. The pass
  changes by at most half a step, 17 ms in 1 to 2.3 seconds.
- Each shimmer still starts its own pass when it appears, so the highlight enters from the left.
  The pass starts at the beginning of the current step, not at mount.
- The loader's steps are 158 ms long and are not on the grid. Measured in Chromium, a running turn
  draws about 36 frames a second: 30 for the ring and the shimmer, the rest for the loader and the
  elapsed counter.

## Web

`useIndicatorLoop` runs a keyframe loop through the Web Animations API (`element.animate`). The
compositor carries it; the page runs no script, restyles nothing and repaints nothing to keep it
moving.

Do not declare these as CSS `@keyframes`. A CSS animation fires `animationiteration`, React listens
for it at the root, and Chromium wakes the main thread around the end of every cycle of every CSS
animation in a document that has such a listener. Measured on a quiet running turn: 13 main-thread
commits and 14 style recalculations a second with `@keyframes`, against the 3 commits a second the
page produces with nothing moving. The Web Animations API has no iteration event.

Two more reasons the stylesheet route does not work here:

- Unistyles owns style conversion on web, so React Native Web's `animationKeyframes` is ignored.
- React Native Web's `StyleSheet.create` validation deletes `animationName` in development.

Indicators that must move together use `phase: "shared"`, which starts the loop at the step
grid's origin instead of at mount. Every ring and every loader is then at the same point of its
cycle wherever and whenever it mounted. `phase: "own"` starts the loop at the beginning of the
current grid step, so its steps still turn over with the shared loops. A stepped animation sets its easing on the keyframes:
`step-end` to hold each keyframe until the next, `steps(n)` to cross between two keyframes in `n`
even steps. The compositor then draws a frame when a step changes and none in between.

The grid's origin is 2.5 µs after the document timeline's, not at it. Browsers stamp frames on
whole microseconds, and each loop computes a step boundary from its own duration. A boundary that
falls exactly on a frame's stamp can then round to before that frame for the ring and after it for
the shimmer, so they turn over on consecutive frames. With the origin at 0, every third boundary is
a whole millisecond and lands on a stamp. Off by 2.5 µs, no boundary does.

## Native

Reanimated commits a cloned shadow tree on the UI thread for every frame a shared value changes.
For a transition that is fine. For an indicator that runs for an hour it was 22–28% of a core on
the UI thread of an Android emulator.

React Native's own `Animated` with `useNativeDriver: true` updates the view from the native driver
and commits nothing. `clock.ts` builds a clock out of it: a linear timing at one unit per
millisecond is the time since the clock started. `Animated.modulo` and `interpolate` turn the clock
into a rotation or a translation, all inside the native driver.

The timing counts in spans of ten minutes. The end of a span is the one event that reaches the JS
thread, which starts the next span where that one ended, so a cycle keeps its place from one span to
the next.

The native driver owns the clock's value. The JS thread starts and stops the counting and never
sets the value, so a stopped clock keeps the value its views show. When the clock stops, the driver
reports the value it stopped at, and the next start counts on from it.

Do not drive the clock with a decay. A decay that never slows counts time without spans, but the
driver ends a decay when its value moves less than 0.1 between two frames, whatever the
deceleration. Two frames that carry the same millisecond are enough, and then every indicator on
the clock freezes. Starting the decay again from the JS thread shows as a pause and a jump each
time.

Android replays a timing as 60 positions a second at any refresh rate, and iOS interpolates between
them. Every cycle on the clock is stepped at 30 positions a second, so this does not show. A cycle
without steps would move 60 times a second on a 120 Hz Android display.

`cycle(periodMs, { steps })` holds the position at each step. The driver still ticks every frame,
but a view whose transform did not change is not invalidated, so nothing is drawn between steps.

The native clock starts on the frame where the driver picks it up, so two clocks started at
different times turn their steps over on different frames. That is why the shimmer rides
`sharedIndicatorClock`, the rings' clock, with `phase: "own"`: its pass starts at the clock's
current step. The JS thread works out that step from the time it started the clock and the value
the clock started from. The driver
starts the clock a frame or two later, so a pass can start one step early or late. The band starts
one band width outside the label, so this does not show.

The loader changes six times per cycle, so it does not ride the frame clock. `step-ticker.ts` wakes
the JS thread once per step and publishes the step into a native `Animated.Value`. A wake-up that
arrives late publishes the step that is current by then, so the loader never drifts. Every loader
reads the one value, so they all show the same step.

Do not apply Unistyles dynamic styles to these `Animated.View`s; see
[unistyles.md](unistyles.md#reanimated-animatedview--dynamic-styles-crashes).

## Measuring

`e2e/browser/running-indicators.spec.ts` holds the web budgets: animation-frame callbacks, style
recalculations, paints and main-thread commits per second on a quiet running turn, React renders of
the indicator components, the loader's and the ring's cadence, the frames a ring draws beside an
idle chat and beside a running tool call, whether the shimmer moves only on the ring's frames,
reduced motion, and a hidden tab. Run it with
`PASEO_RUNNING_INDICATORS_FRAMES=1` to also save reference frames of every indicator at fixed
points of its cycle, for a pixel comparison across a change.

To hold a turn in the running state without streaming, send the mock load-test agent
`Hold a running shell tool call for <N>ms`.

On Android, compare `adb shell dumpsys gfxinfo <package>` frame counts and per-thread CPU from
`/proc/<pid>/task/*/stat` over a fixed window. A regression in how an indicator is driven shows up
on the UI thread (`sh.paseo.debug`); one in how often it moves shows up as frames rendered and on
`RenderThread`. `dumpsys gfxinfo <package> framestats` lists each frame's vsync, which shows whether
the steps are evenly spaced. On the emulator gfxinfo counts every frame that follows an idle vsync
as janky; read the frame count and the percentiles instead.

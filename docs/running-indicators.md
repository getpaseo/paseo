# Running Indicators

Perpetual animations (loader, status ring, tool-call shimmer) run for entire agent turns, so they must never run through React state, `requestAnimationFrame`, or Reanimated shared values.

## Motion Policy

- Hand animations to the platform engine once, animating `transform` and `opacity` only (`useIndicatorMotion()` returns `moving`, `held`, or `resting`).
- Every moving element forces the platform to recompose the whole window. Step animations on one shared 30 fps grid (`INDICATOR_STEP_MS` in `indicator-motion/steps.ts`): ring (27/900 ms, 30 fps) and shimmer (30 fps) turn over on the same frames; loader steps at 6 fps (`step-ticker.ts`).
- **Held-indicator asymmetry:** on native, a held indicator stays bound to its stopped clock so a ring does not jump when a phone drawer settles. On web, a held indicator cancels its loop and draws its resting frame.

## Engine Constraints

- **Web (`loop.web.ts`):** use the Web Animations API (`element.animate`), not CSS `@keyframes` (React's root `animationiteration` listener wakes the main thread every cycle). Offset the step-grid origin by 2.5 µs so boundaries never round onto whole-microsecond frame stamps.
- **Native (`clock.ts`):** use RN `Animated` with `useNativeDriver: true` in 10-minute linear spans, never a decay (equal-millisecond frames end decays and freeze all indicators). Android replays timings at 60 fps regardless of 120 Hz display, which 30 fps stepping hides. Never apply Unistyles dynamic styles to these `Animated.View`s; see [unistyles.md](unistyles.md#reanimated-animatedview--dynamic-styles-crashes).

## Waiting Mark

A workspace or agent with no turn running and `waitingOn > 0` shows the waiting mark instead of the ring. `waitingOn` is one number per agent: counted background work, running provider subagents, and the subscribed agents with reachable active work. The agent manager computes it (agent subscriptions own the last part, see [agent-lifecycle.md](agent-lifecycle.md)); the workspace descriptor carries the sum and the sidebar reads it from there, never from agent lists.

## Measuring

- Web budgets: run `e2e/browser/running-indicators.spec.ts` (set `PASEO_RUNNING_INDICATORS_FRAMES=1` to save reference frames).
- Mock load-test prompt to hold a turn open without streaming: `Hold a running shell tool call for <N>ms`.
- Android: compare `adb shell dumpsys gfxinfo <package>` frame counts/percentiles, `framestats` vsync spacing, and per-thread CPU from `/proc/<pid>/task/*/stat` (`sh.paseo.debug` UI thread vs `RenderThread`).

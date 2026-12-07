import { writeFile } from "node:fs/promises";
import { test, expect } from "../support/fixtures";
import {
  readReactRenders,
  recordReactRenders,
  resetReactRenders,
} from "../support/helpers/react-renders";
import {
  captureLoaderSteps,
  freezeAnimationsAt,
  openIdleChatBesideRunningAgent,
  openQuietRunningTurn,
  readAnimatingTargets,
  readLoaderStep,
  readRunningAnimations,
  recordIndicatorTurnovers,
  recordLoaderStepChanges,
  recordRingAngles,
  runningToolCall,
  statusRings,
  workingLoader,
} from "../support/helpers/running-indicators";
import { measureSteadyStateActivity } from "../support/helpers/steady-state-activity";
import { setTabVisibility } from "../support/helpers/workspace-ui";

/**
 * A running turn that is otherwise quiet shows three animated indicators: the six-dot loader, the
 * tool-call label shimmer and the status rings. None of them may cost main-thread work: the
 * browser's compositor carries them, so the page neither runs script, restyles nor repaints to
 * keep them moving.
 *
 * The budgets sit between what the rest of the page does on its own and the cheapest way these
 * indicators have been measured getting it wrong. With nothing moving, the main thread still
 * commits to the compositor about three times a second (the elapsed counter and the app's own
 * timers), and each commit restyles whatever is animating. Declaring the same animations as CSS
 * `@keyframes` costs thirteen commits and fourteen restyles a second; driving them from script
 * costs sixty frames a second.
 */

const SAMPLE_WINDOW_MS = 5_000;
const ANIMATION_FRAME_CALLBACKS_PER_SECOND_BUDGET = 2;
const STYLE_RECALCS_PER_SECOND_BUDGET = 8;
const MAIN_THREAD_COMMITS_PER_SECOND_BUDGET = 8;
const PAINTS_PER_SECOND_BUDGET = 4;
// The elapsed counter's repaint reports the whole viewport as its clip once a second. Sixty
// indicator frames a second repainted seventy viewports' worth.
const PAINTED_VIEWPORTS_PER_SECOND_BUDGET = 4;
const LOADER_PERIOD_MS = 950;
const LOADER_STEP_MS = LOADER_PERIOD_MS / 6;
const STATUS_RING_PERIOD_MS = 900;
const STATUS_RING_STEPS = 27;
// Thirty ring positions a second, plus the few frames a second the rest of the page draws. A ring
// that turns with the display draws sixty or more.
const RING_ONLY_FRAMES_PER_SECOND_BUDGET = 36;
// Thirty ring and shimmer positions a second, the loader's six, and the few frames a second the
// rest of the page draws. A shimmer that moves with the display draws sixty or more, and one whose
// steps fall between the ring's draws up to sixty.
const RUNNING_TURN_FRAMES_PER_SECOND_BUDGET = 42;
// A pass of the shimmer is a whole number of steps of 1000 / 30 ms; the mock's tool call label
// gives a pass of about 1.4 s.
const SHIMMER_MIN_STEPS = 30;
const SHIMMER_MAX_STEPS = 69;

// React renders these once when the indicator appears. Rendering again while the turn is quiet
// means the animation is being driven through React.
const INDICATOR_COMPONENTS = /SyncedLoader|StatusRing|Shimmer|ExpandableBadge|WorkingIndicator/;

function indicatorRenders(renders: Record<string, number>): string[] {
  return Object.keys(renders).filter((name) => INDICATOR_COMPONENTS.test(name));
}

test.describe("Running indicators", () => {
  test("keep moving without waking the main thread", async ({ page, browser }, testInfo) => {
    test.setTimeout(180_000);
    await recordReactRenders(page);
    const agent = await openQuietRunningTurn(page);
    try {
      await resetReactRenders(page);
      const activity = await measureSteadyStateActivity({
        browser,
        page,
        windowMs: SAMPLE_WINDOW_MS,
      });
      const renders = await readReactRenders(page);
      const animations = await readRunningAnimations(page);
      const stepChanges = await recordLoaderStepChanges(page, 3_000);
      const evidence = { activity, renders, animations, stepChanges };
      await writeFile(testInfo.outputPath("evidence.json"), JSON.stringify(evidence, null, 2));

      expect
        .soft(activity.animationFrameCallbacksPerSecond)
        .toBeLessThan(ANIMATION_FRAME_CALLBACKS_PER_SECOND_BUDGET);
      expect.soft(activity.styleRecalcsPerSecond).toBeLessThan(STYLE_RECALCS_PER_SECOND_BUDGET);
      expect.soft(activity.paintsPerSecond).toBeLessThan(PAINTS_PER_SECOND_BUDGET);
      expect
        .soft(activity.paintedViewportsPerSecond)
        .toBeLessThan(PAINTED_VIEWPORTS_PER_SECOND_BUDGET);
      expect
        .soft(activity.mainThreadCommitsPerSecond)
        .toBeLessThan(MAIN_THREAD_COMMITS_PER_SECOND_BUDGET);
      expect.soft(indicatorRenders(renders)).toEqual([]);

      // The cadence is part of the design: six even steps in 950 ms, in order.
      const steps = stepChanges.slice(1);
      expect.soft(steps.length).toBeGreaterThan(12);
      for (let index = 1; index < steps.length; index += 1) {
        expect.soft(steps[index].step).toBe((steps[index - 1].step + 1) % 6);
      }
      const measuredStepMs = (steps.at(-1)!.atMs - steps[0].atMs) / (steps.length - 1);
      expect.soft(Math.abs(measuredStepMs - LOADER_STEP_MS)).toBeLessThan(8);

      const ringAnimations = animations.filter((animation) => animation.target === "status-ring");
      expect.soft(ringAnimations.length).toBeGreaterThan(0);
      for (const ring of ringAnimations) {
        expect.soft(ring).toMatchObject({
          durationMs: STATUS_RING_PERIOD_MS,
          easing: "linear",
          iterations: Number.POSITIVE_INFINITY,
          properties: ["transform"],
        });
      }
    } finally {
      await agent.cleanup();
    }
  });

  test("a ring beside an idle chat redraws the window thirty times a second", async ({
    page,
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);
    const scene = await openIdleChatBesideRunningAgent(page);
    try {
      // Once the chat has settled, nothing but rings is moving, so every frame drawn is a ring's.
      // A 200 ms border-colour transition in the composer can still be running as the chat opens.
      await expect
        .poll(async () => new Set(await readAnimatingTargets(page)))
        .toEqual(new Set(["status-ring"]));
      const animating = await readAnimatingTargets(page);
      const activity = await measureSteadyStateActivity({
        browser,
        page,
        windowMs: SAMPLE_WINDOW_MS,
      });
      const angles = await recordRingAngles(page, STATUS_RING_PERIOD_MS * 3);
      await writeFile(
        testInfo.outputPath("evidence.json"),
        JSON.stringify({ animating, activity, angles }, null, 2),
      );

      expect
        .soft(activity.compositorFramesPerSecond)
        .toBeLessThan(RING_ONLY_FRAMES_PER_SECOND_BUDGET);

      // The cadence is part of the design: the quarter is only ever at one of its even steps.
      const stepDegrees = 360 / STATUS_RING_STEPS;
      const offStep = angles.filter((angle) => {
        const stepsAlong = angle / stepDegrees;
        return Math.abs(stepsAlong - Math.round(stepsAlong)) * stepDegrees > 0.05;
      });
      expect.soft(offStep).toEqual([]);
      expect.soft(angles.length).toBeGreaterThan(STATUS_RING_STEPS / 2);
      expect.soft(angles.length).toBeLessThanOrEqual(STATUS_RING_STEPS);
    } finally {
      await scene.cleanup();
    }
  });

  test("a running tool call beside a ring redraws the window thirty times a second", async ({
    page,
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);
    const agent = await openQuietRunningTurn(page);
    try {
      const activity = await measureSteadyStateActivity({
        browser,
        page,
        windowMs: SAMPLE_WINDOW_MS,
      });
      const turnovers = await recordIndicatorTurnovers(page, 3_000);
      await writeFile(
        testInfo.outputPath("evidence.json"),
        JSON.stringify({ activity, turnovers }, null, 2),
      );

      expect
        .soft(activity.compositorFramesPerSecond)
        .toBeLessThan(RUNNING_TURN_FRAMES_PER_SECOND_BUDGET);
      // The shimmer moves in steps, and only on the frames the ring moves, so the two cost the
      // window one set of frames between them.
      expect.soft(turnovers.shimmer.length).toBeGreaterThan(60);
      expect.soft(turnovers.shimmer.length).toBeLessThan(turnovers.frames * 0.6);
      expect.soft(turnovers.shimmer.filter((frame) => !turnovers.ring.includes(frame))).toEqual([]);
      // It still crosses the whole label, held at each of its even steps.
      expect.soft(turnovers.shimmerOffsets.length).toBeGreaterThanOrEqual(SHIMMER_MIN_STEPS);
      expect.soft(turnovers.shimmerOffsets.length).toBeLessThanOrEqual(SHIMMER_MAX_STEPS);
    } finally {
      await agent.cleanup();
    }
  });

  test("hold still when the system asks for reduced motion", async ({
    page,
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await recordReactRenders(page);
    const agent = await openQuietRunningTurn(page);
    try {
      await resetReactRenders(page);
      const activity = await measureSteadyStateActivity({
        browser,
        page,
        windowMs: SAMPLE_WINDOW_MS,
      });
      const renders = await readReactRenders(page);
      const animations = await readRunningAnimations(page);
      await writeFile(
        testInfo.outputPath("evidence.json"),
        JSON.stringify({ activity, renders, animations }, null, 2),
      );
      await page.screenshot({ path: testInfo.outputPath("page-reduced-motion.png") });
      await workingLoader(page).screenshot({ path: testInfo.outputPath("loader.png") });
      await runningToolCall(page).screenshot({ path: testInfo.outputPath("tool-call.png") });
      await statusRings(page)
        .first()
        .screenshot({ path: testInfo.outputPath("status-ring.png") });

      expect.soft(animations).toEqual([]);
      expect.soft(await readLoaderStep(page)).toBe(0);
      expect
        .soft(activity.animationFrameCallbacksPerSecond)
        .toBeLessThan(ANIMATION_FRAME_CALLBACKS_PER_SECOND_BUDGET);
      expect.soft(activity.styleRecalcsPerSecond).toBeLessThan(STYLE_RECALCS_PER_SECOND_BUDGET);
      expect.soft(activity.paintsPerSecond).toBeLessThan(PAINTS_PER_SECOND_BUDGET);
      // With nothing moving the compositor only draws for the elapsed counter.
      expect.soft(activity.compositorFramesPerSecond).toBeLessThan(4);
      expect.soft(indicatorRenders(renders)).toEqual([]);
    } finally {
      await agent.cleanup();
    }
  });

  test("stop while the tab is hidden and resume when it is shown", async ({ page }) => {
    test.setTimeout(180_000);
    const agent = await openQuietRunningTurn(page);
    try {
      const everyIndicator = expect.arrayContaining([
        "status-ring",
        "synced-loader-dot",
        "label-shimmer",
      ]);
      await expect.poll(() => readAnimatingTargets(page)).toEqual(everyIndicator);

      await setTabVisibility(page, "hidden");
      await expect.poll(() => readAnimatingTargets(page)).toEqual([]);
      expect(await readLoaderStep(page)).toBe(0);

      await setTabVisibility(page, "visible");
      await expect.poll(() => readAnimatingTargets(page)).toEqual(everyIndicator);
    } finally {
      await agent.cleanup();
    }
  });

  test("look the same frame for frame", async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    test.skip(
      process.env.PASEO_RUNNING_INDICATORS_FRAMES !== "1",
      "Captures reference frames for a before/after comparison; not an assertion.",
    );
    const agent = await openQuietRunningTurn(page);
    try {
      const capturedSteps = await captureLoaderSteps(page, (step) =>
        testInfo.outputPath(`loader-step-${step}.png`),
      );
      expect(capturedSteps).toEqual([0, 1, 2, 3, 4, 5]);

      for (const progress of [0, 0.13, 0.31, 0.5, 0.77, 0.94]) {
        await freezeAnimationsAt(page, progress);
        const label = String(Math.round(progress * 100)).padStart(2, "0");
        await runningToolCall(page).screenshot({
          path: testInfo.outputPath(`tool-call-${label}.png`),
        });
        await statusRings(page)
          .first()
          .screenshot({ path: testInfo.outputPath(`status-ring-${label}.png`) });
        await page.screenshot({
          path: testInfo.outputPath(`page-${label}.png`),
          mask: [page.getByTestId("turn-footer")],
        });
      }
    } finally {
      await agent.cleanup();
    }
  });
});

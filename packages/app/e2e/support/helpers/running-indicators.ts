import { writeFile } from "node:fs/promises";
import { expect, type Locator, type Page } from "@playwright/test";
import {
  SYNCED_LOADER_DOT_COUNT,
  getSyncedLoaderDotOpacity,
} from "../../../src/components/synced-loader/state";
import { expectComposerVisible } from "./composer";
import { openAgentRoute, seedMockAgentWorkspace, type MockAgentWorkspace } from "./mock-agent";

const HELD_TOOL_CALL_PROMPT = "Hold a running shell tool call for 600000ms.";

export function workingLoader(page: Page): Locator {
  return page.getByTestId("synced-loader").filter({ visible: true });
}

function loaderDots(page: Page): Locator {
  return page.getByTestId("synced-loader-dot").filter({ visible: true });
}

export function statusRings(page: Page): Locator {
  return page.getByTestId("status-ring").filter({ visible: true });
}

export function runningToolCall(page: Page): Locator {
  return page.getByTestId("tool-call-badge").last();
}

/**
 * Opens an agent whose turn is one running tool call and nothing else: the six-dot loader, the
 * tool-call label shimmer and the status rings are all on screen, and nothing streams.
 */
export async function openQuietRunningTurn(page: Page): Promise<MockAgentWorkspace> {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "running-indicators-",
    title: "Running indicators",
  });
  try {
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expectComposerVisible(page);
    await agent.client.sendAgentMessage(agent.agentId, HELD_TOOL_CALL_PROMPT);
    await expect(workingLoader(page)).toBeVisible({ timeout: 30_000 });
    await expect(runningToolCall(page)).toBeVisible();
    await expect(statusRings(page).first()).toBeVisible();
    // Park the pointer on empty chat so no hover state repaints during a measurement.
    await page.mouse.move(900, 300);
    return agent;
  } catch (error) {
    await agent.cleanup();
    throw error;
  }
}

/**
 * Opens an idle chat while an agent runs in another workspace: the only thing moving on screen is
 * the running workspace's status ring in the sidebar.
 */
export async function openIdleChatBesideRunningAgent(page: Page): Promise<{
  cleanup(): Promise<void>;
}> {
  const running = await seedMockAgentWorkspace({
    repoPrefix: "running-beside-",
    title: "Running beside",
    initialPrompt: HELD_TOOL_CALL_PROMPT,
  });
  try {
    const idle = await seedMockAgentWorkspace({ repoPrefix: "idle-chat-", title: "Idle chat" });
    const cleanup = async () => {
      await idle.cleanup();
      await running.cleanup();
    };
    try {
      await openAgentRoute(page, { workspaceId: idle.workspaceId, agentId: idle.agentId });
      await expectComposerVisible(page);
      await expect(statusRings(page).first()).toBeVisible({ timeout: 30_000 });
      await expect(workingLoader(page)).toHaveCount(0);
      await page.mouse.move(900, 300);
      return { cleanup };
    } catch (error) {
      await cleanup();
      throw error;
    }
  } catch (error) {
    await running.cleanup().catch(() => undefined);
    throw error;
  }
}

/** Every angle the first visible status ring's quarter is seen at over the window, in degrees. */
export async function recordRingAngles(page: Page, windowMs: number): Promise<number[]> {
  return statusRings(page)
    .first()
    .evaluate(
      (ring, sampleWindowMs) =>
        new Promise<number[]>((resolve, reject) => {
          const turning = document
            .getAnimations()
            .map((animation) => animation.effect)
            .filter((effect): effect is KeyframeEffect => effect instanceof KeyframeEffect)
            .find((effect) => effect.target && ring.contains(effect.target));
          const quarter = turning?.target;
          if (!quarter) {
            reject(new Error("The status ring is not turning"));
            return;
          }
          const angles = new Set<number>();
          const startedAt = performance.now();
          const sample = () => {
            const { a, b } = new DOMMatrixReadOnly(getComputedStyle(quarter).transform);
            const degrees = (Math.atan2(b, a) * 180) / Math.PI;
            angles.add(Math.round(((degrees + 360) % 360) * 100) / 100);
            if (performance.now() - startedAt >= sampleWindowMs) {
              resolve([...angles].sort((first, second) => first - second));
              return;
            }
            requestAnimationFrame(sample);
          };
          sample();
        }),
      windowMs,
    );
}

export interface IndicatorTurnovers {
  /** Frames sampled, one per animation frame. */
  frames: number;
  /** The frames on which the ring's quarter moved. */
  ring: number[];
  /** The frames on which the tool-call shimmer's band moved. */
  shimmer: number[];
  /** Every horizontal offset the shimmer's band was seen at, in px. */
  shimmerOffsets: number[];
}

/**
 * Watches the first visible status ring and the running tool call's shimmer on every animation
 * frame over the window, and reports on which frames each of them moved.
 */
export async function recordIndicatorTurnovers(
  page: Page,
  windowMs: number,
): Promise<IndicatorTurnovers> {
  const ring = await statusRings(page).first().elementHandle();
  const shimmer = await runningToolCall(page).getByTestId("label-shimmer").elementHandle();
  return page.evaluate(
    ({ ring: ringRoot, shimmer: shimmerRoot, sampleWindowMs }) =>
      new Promise<IndicatorTurnovers>((resolve, reject) => {
        const movingTarget = (root: Element | null) =>
          document
            .getAnimations()
            .map((animation) => animation.effect)
            .filter((effect): effect is KeyframeEffect => effect instanceof KeyframeEffect)
            .find((effect) => effect.target && root?.contains(effect.target))?.target;
        const quarter = movingTarget(ringRoot);
        const band = movingTarget(shimmerRoot);
        if (!quarter || !band) {
          reject(new Error("The status ring and the shimmer are not both moving"));
          return;
        }
        const read = (element: Element) => getComputedStyle(element).transform;
        const turnovers: IndicatorTurnovers = {
          frames: 0,
          ring: [],
          shimmer: [],
          shimmerOffsets: [],
        };
        const offsets = new Set<number>();
        let previous = { ring: read(quarter), shimmer: read(band) };
        const startedAt = performance.now();
        const sample = () => {
          const current = { ring: read(quarter), shimmer: read(band) };
          turnovers.frames += 1;
          if (current.ring !== previous.ring) turnovers.ring.push(turnovers.frames);
          if (current.shimmer !== previous.shimmer) turnovers.shimmer.push(turnovers.frames);
          offsets.add(Math.round(new DOMMatrixReadOnly(current.shimmer).e * 100) / 100);
          previous = current;
          if (performance.now() - startedAt >= sampleWindowMs) {
            turnovers.shimmerOffsets = [...offsets].sort((first, second) => first - second);
            resolve(turnovers);
            return;
          }
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      }),
    { ring, shimmer, sampleWindowMs: windowMs },
  );
}

/** The loader's current step, or null while the dots are between two readable states. */
export async function readLoaderStep(page: Page): Promise<number | null> {
  const opacities = await loaderDots(page).evaluateAll((dots) =>
    dots.map((dot) => Number.parseFloat(getComputedStyle(dot).opacity)),
  );
  if (opacities.length !== SYNCED_LOADER_DOT_COUNT) {
    throw new Error(`Expected ${SYNCED_LOADER_DOT_COUNT} loader dots, found ${opacities.length}`);
  }
  for (let step = 0; step < SYNCED_LOADER_DOT_COUNT; step += 1) {
    const matches = opacities.every(
      (opacity, dot) => Math.abs(opacity - getSyncedLoaderDotOpacity(step, dot)) < 0.005,
    );
    if (matches) {
      return step;
    }
  }
  return null;
}

export interface LoaderStepChange {
  step: number;
  atMs: number;
}

/** Every step change the loader shows over the window, timestamped on the page's clock. */
export async function recordLoaderStepChanges(
  page: Page,
  windowMs: number,
): Promise<LoaderStepChange[]> {
  const states = Array.from({ length: SYNCED_LOADER_DOT_COUNT }, (_, step) =>
    Array.from({ length: SYNCED_LOADER_DOT_COUNT }, (__, dot) =>
      getSyncedLoaderDotOpacity(step, dot),
    ),
  );
  return loaderDots(page).evaluateAll(
    (dots, input) =>
      new Promise<LoaderStepChange[]>((resolve) => {
        const readStep = () => {
          const opacities = dots.map((dot) => Number.parseFloat(getComputedStyle(dot).opacity));
          return input.states.findIndex((state) =>
            state.every((opacity, dot) => Math.abs(opacity - opacities[dot]) < 0.005),
          );
        };
        const changes: LoaderStepChange[] = [];
        const startedAt = performance.now();
        const sample = () => {
          const atMs = performance.now() - startedAt;
          const step = readStep();
          if (step !== -1 && step !== changes.at(-1)?.step) {
            changes.push({ step, atMs });
          }
          if (atMs >= input.windowMs) {
            resolve(changes);
            return;
          }
          requestAnimationFrame(sample);
        };
        sample();
      }),
    { states, windowMs },
  );
}

export interface RunningAnimation {
  name: string;
  target: string;
  durationMs: number;
  easing: string;
  iterations: number;
  properties: string[];
}

/** Every animation the document is currently running, by what it animates. */
export async function readRunningAnimations(page: Page): Promise<RunningAnimation[]> {
  return page.evaluate(() => {
    const timingKeys = new Set(["offset", "computedOffset", "easing", "composite"]);
    const running: RunningAnimation[] = [];
    for (const animation of document.getAnimations()) {
      const effect = animation.effect;
      if (animation.playState !== "running" || !(effect instanceof KeyframeEffect)) {
        continue;
      }
      const properties = new Set<string>();
      for (const keyframe of effect.getKeyframes()) {
        for (const key of Object.keys(keyframe)) {
          if (!timingKeys.has(key)) {
            properties.add(key);
          }
        }
      }
      const timing = effect.getComputedTiming();
      const target = effect.target;
      running.push({
        name: animation instanceof CSSAnimation ? animation.animationName : "script",
        target:
          target?.closest("[data-testid]")?.getAttribute("data-testid") ?? target?.tagName ?? "",
        durationMs: Number(timing.duration),
        easing: String(timing.easing),
        iterations: Number(timing.iterations),
        properties: [...properties],
      });
    }
    return running;
  });
}

/** What is currently animating, by test id. */
export async function readAnimatingTargets(page: Page): Promise<string[]> {
  const animations = await readRunningAnimations(page);
  return animations.map((animation) => animation.target);
}

/** Freezes every running animation at the same point of its cycle so a frame can be compared. */
export async function freezeAnimationsAt(page: Page, progress: number): Promise<void> {
  await page.evaluate(async (cycleProgress) => {
    for (const animation of document.getAnimations()) {
      const duration = Number(animation.effect?.getComputedTiming().duration);
      animation.pause();
      animation.currentTime = duration * cycleProgress;
    }
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, progress);
}

/** Saves one image of the loader for each of its steps, named by step. */
export async function captureLoaderSteps(
  page: Page,
  pathForStep: (step: number) => string,
): Promise<number[]> {
  const loader = workingLoader(page);
  const captured = new Set<number>();
  for (let attempt = 0; attempt < 200 && captured.size < SYNCED_LOADER_DOT_COUNT; attempt += 1) {
    const before = await readLoaderStep(page);
    if (before === null || captured.has(before)) {
      continue;
    }
    const image = await loader.screenshot();
    // The step can turn over mid-capture; only an image bracketed by one step is that step.
    if ((await readLoaderStep(page)) !== before) {
      continue;
    }
    await writeFile(pathForStep(before), image);
    captured.add(before);
  }
  return [...captured].sort((a, b) => a - b);
}

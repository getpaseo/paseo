import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { connectGpuiDriver, type GpuiDriver } from "./driver-client";

// Runs the daemon-free sidebar resize regression scene in the compiled GPUI binary.
// Bundle sidebar-resize-regression.fixture.js, launch the driver-enabled binary with
// RN_GPUI_BUNDLE pointing at it, and pass PASEO_GPUI_TEST_URL / TOKEN / SCENE=sidebar-resize.
const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const enabled = Boolean(endpoint) && process.env.PASEO_GPUI_TEST_SCENE === "sidebar-resize";

const INITIAL_WIDTH = 240;
const DRAG_SWEEP_WIDTHS = [360, 200, 420, 220, 380];
const INTERMEDIATE_WIDTH = 300;
const TARGET_WIDTH = 340;
const SETTLED_WIDTH_TOLERANCE_PX = 2;

type TraceState =
  | { status: "idle" }
  | { status: "running" }
  | {
      status: "done";
      dir: string;
      nativeFramesPath: string;
      frameCount: number;
      lateFrames: number;
      maxDrawMs: number;
      reloaded: boolean;
    }
  | { status: "error"; error: string };

interface Percentiles {
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

interface GpuiFramesDocument {
  summary: {
    frameCount: number;
    lateFrames: number;
    missedRefreshes: number;
    starvedRefreshes: number;
    onFrameCount: number;
    onFrameMs: Percentiles;
    pointerEventCount: number;
    pointerEventMs: Percentiles;
  };
  frames: Array<{
    starvedRefreshes: number;
    missedRefreshes: number;
  }>;
  onFrames: Array<{ durationMs: number }>;
  pointerEvents: Array<{ durationMs: number }>;
}

let driver: GpuiDriver;

beforeAll(async () => {
  if (!enabled) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  driver = await connectGpuiDriver({ endpoint: endpoint!, token });
});

afterAll(() => driver?.close());

async function readText(testID: string): Promise<string> {
  const node = await driver.nodeWithId(testID, true);
  return driver.getText(node.tag);
}

async function readTraceState(): Promise<TraceState> {
  return JSON.parse(await readText("trace-result")) as TraceState;
}

async function frameOf(testID: string): Promise<[number, number, number, number]> {
  const node = await driver.nodeWithId(testID, true);
  if (!node.frame) throw new Error(`${testID} has no frame`);
  return node.frame;
}

async function expectLiveSidebarWidth(expectedWidth: number): Promise<void> {
  await expect
    .poll(
      async () => {
        const sidebar = await frameOf("sidebar-content");
        const divider = await frameOf("dock-divider-right");
        const dividerRightEdge = divider[0] + divider[2];
        return (
          Math.abs(sidebar[2] - expectedWidth) <= SETTLED_WIDTH_TOLERANCE_PX &&
          Math.abs(dividerRightEdge - (sidebar[0] + sidebar[2])) <= SETTLED_WIDTH_TOLERANCE_PX
        );
      },
      { timeout: 5_000 },
    )
    .toBe(true);
}

function expectPercentiles(percentiles: Percentiles, label: string): void {
  expect(Number.isFinite(percentiles.p50), `${label}.p50 finite`).toBe(true);
  expect(Number.isFinite(percentiles.p95), `${label}.p95 finite`).toBe(true);
  expect(Number.isFinite(percentiles.p99), `${label}.p99 finite`).toBe(true);
  expect(Number.isFinite(percentiles.max), `${label}.max finite`).toBe(true);
  expect(percentiles.p50, `${label}.p50 >= 0`).toBeGreaterThanOrEqual(0);
  expect(percentiles.max, `${label}.max >= p50`).toBeGreaterThanOrEqual(percentiles.p50);
}

test.skipIf(!enabled)(
  "rapid sidebar drag settles at release width and records healthy paseo-50 trace telemetry",
  async () => {
    const initialSidebar = await frameOf("sidebar-content");
    const initialHandle = await frameOf("sidebar-resize-handle");
    expect(Math.abs(initialSidebar[2] - INITIAL_WIDTH)).toBeLessThanOrEqual(1);
    expect(await readText("settled-width")).toBe(String(INITIAL_WIDTH));
    expect(await readText("dragging-state")).toBe("idle");

    const captureButton = await driver.nodeWithId("capture-trace-start", true);
    await driver.click(captureButton.tag);
    await expect
      .poll(async () => (await readTraceState()).status, { timeout: 5_000 })
      .toBe("running");

    const pressX = initialHandle[0] + initialHandle[2] - 2;
    const pressY = initialHandle[1] + Math.round(initialHandle[3] / 2);

    await driver.request("mouseMove", { x: pressX, y: pressY });
    await driver.request("mouseDown", { x: pressX, y: pressY, button: "left" });
    // Move past the 4px pan activation offset before sweeping across widths.
    await driver.request("mouseMove", { x: pressX + 12, y: pressY, button: "left" });
    await expect.poll(() => readText("dragging-state"), { timeout: 5_000 }).toBe("dragging");

    for (const width of DRAG_SWEEP_WIDTHS) {
      await driver.request("mouseMove", {
        x: pressX + (width - INITIAL_WIDTH),
        y: pressY,
        button: "left",
      });
    }

    // End the burst at a distinct intermediate width and prove the UI-thread spacer actually moves
    // the sidebar and divider while the button is still held (before React commits on release).
    const intermediateX = pressX + (INTERMEDIATE_WIDTH - INITIAL_WIDTH);
    await driver.request("mouseMove", { x: intermediateX, y: pressY, button: "left" });
    await expectLiveSidebarWidth(INTERMEDIATE_WIDTH);
    expect(await readText("dragging-state")).toBe("dragging");
    expect(await readText("settled-width")).toBe(String(INITIAL_WIDTH));

    const releaseX = pressX + (TARGET_WIDTH - INITIAL_WIDTH);
    await driver.request("mouseMove", { x: releaseX, y: pressY, button: "left" });
    await driver.request("mouseUp", { x: releaseX, y: pressY, button: "left" });

    // Confirm the capture window stayed active through the entire drag burst.
    expect((await readTraceState()).status).toBe("running");

    await expect.poll(() => readText("dragging-state"), { timeout: 5_000 }).toBe("idle");
    await expect
      .poll(async () => Number(await readText("settled-width")), { timeout: 5_000 })
      .toSatisfy((value: number) => Math.abs(value - TARGET_WIDTH) <= SETTLED_WIDTH_TOLERANCE_PX);

    await expectLiveSidebarWidth(TARGET_WIDTH);

    const finishedTrace = await vi.waitFor(
      async () => {
        const state = await readTraceState();
        if (state.status === "idle" || state.status === "running") {
          throw new Error(`Trace still ${state.status}`);
        }
        return state;
      },
      { timeout: 15_000, interval: 100 },
    );

    if (finishedTrace.status !== "done") {
      throw new Error(`Trace capture failed: ${JSON.stringify(finishedTrace)}`);
    }
    expect(finishedTrace.reloaded).toBe(false);

    const trace = JSON.parse(
      readFileSync(finishedTrace.nativeFramesPath, "utf8"),
    ) as GpuiFramesDocument;
    const { summary } = trace;

    expect(summary.frameCount).toBeGreaterThan(0);
    expect(Number.isFinite(summary.starvedRefreshes)).toBe(true);
    expect(summary.starvedRefreshes).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(summary.missedRefreshes)).toBe(true);
    expect(summary.missedRefreshes).toBeGreaterThanOrEqual(0);

    expect(summary.onFrameCount).toBeGreaterThan(0);
    expect(trace.onFrames.length).toBeGreaterThan(0);
    expectPercentiles(summary.onFrameMs, "summary.onFrameMs");

    // Require the capture to record the sweep moves (plus intermediate and terminal events)
    // so a partial trace that expired before the drag cannot pass.
    const minPointerEvents = DRAG_SWEEP_WIDTHS.length + 2;
    expect(summary.pointerEventCount).toBeGreaterThanOrEqual(minPointerEvents);
    expect(trace.pointerEvents.length).toBeGreaterThanOrEqual(minPointerEvents);
    expectPercentiles(summary.pointerEventMs, "summary.pointerEventMs");

    expect(trace.frames.length).toBeGreaterThan(0);
    for (const frame of trace.frames) {
      expect(Number.isFinite(frame.starvedRefreshes)).toBe(true);
      expect(frame.starvedRefreshes).toBeGreaterThanOrEqual(0);
    }

    // Coarse CI-resilient guards: fail on runaway refresh starvation or missed-frame storms
    // without asserting fragile sub-millisecond timing thresholds on headless runners.
    const maxAllowedRefreshes = Math.max(10, summary.frameCount * 2);
    expect(summary.starvedRefreshes).toBeLessThanOrEqual(maxAllowedRefreshes);
    expect(summary.missedRefreshes).toBeLessThanOrEqual(maxAllowedRefreshes);
  },
  45_000,
);

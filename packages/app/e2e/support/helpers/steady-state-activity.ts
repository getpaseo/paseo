import type { Browser, CDPSession, Page } from "@playwright/test";

/**
 * What a page costs while nothing on it is supposed to be changing: how often the main thread is
 * woken, how much it restyles and repaints, and how much CPU the renderer burns doing it.
 * Rates are per second of the sampled window.
 */
export interface SteadyStateActivity {
  animationFrameCallbacksPerSecond: number;
  timerCallbacksPerSecond: number;
  styleRecalcsPerSecond: number;
  layoutsPerSecond: number;
  paintsPerSecond: number;
  /** Repainted area per second, in viewports. */
  paintedViewportsPerSecond: number;
  /** Times the main thread committed new work to the compositor. */
  mainThreadCommitsPerSecond: number;
  rasterTasksPerSecond: number;
  /** Frames the compositor drew, with or without the main thread. */
  compositorFramesPerSecond: number;
  mainThreadBusyMsPerSecond: number;
  rendererCpuPercent: number;
  gpuCpuPercent: number;
}

interface TraceEvent {
  name: string;
  ph: string;
  pid: number;
  args?: {
    data?: {
      clip?: number[];
    };
  };
}

const TRACE_CATEGORIES = [
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
];

async function readProcessCpuSeconds(session: CDPSession): Promise<Map<string, number>> {
  const { processInfo } = await session.send("SystemInfo.getProcessInfo");
  const cpuByType = new Map<string, number>();
  for (const process of processInfo) {
    cpuByType.set(process.type, (cpuByType.get(process.type) ?? 0) + process.cpuTime);
  }
  return cpuByType;
}

async function readMainThreadBusySeconds(session: CDPSession): Promise<number> {
  const { metrics } = await session.send("Performance.getMetrics");
  return metrics.find((metric) => metric.name === "TaskDuration")?.value ?? 0;
}

function quadArea(clip: number[] | undefined): number {
  if (!clip || clip.length !== 8) {
    return 0;
  }
  const xs = [clip[0], clip[2], clip[4], clip[6]];
  const ys = [clip[1], clip[3], clip[5], clip[7]];
  return (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
}

function summarizeTrace(input: {
  events: TraceEvent[];
  seconds: number;
  viewportArea: number;
}): Pick<
  SteadyStateActivity,
  | "animationFrameCallbacksPerSecond"
  | "timerCallbacksPerSecond"
  | "styleRecalcsPerSecond"
  | "layoutsPerSecond"
  | "paintsPerSecond"
  | "paintedViewportsPerSecond"
  | "mainThreadCommitsPerSecond"
  | "rasterTasksPerSecond"
  | "compositorFramesPerSecond"
> {
  const { events, seconds, viewportArea } = input;
  const counts = new Map<string, number>();
  let paintedArea = 0;
  for (const event of events) {
    // "B"/"X" open a slice and "I" is an instant; skipping "E" keeps begin/end pairs at one count.
    if (event.ph === "E") {
      continue;
    }
    counts.set(event.name, (counts.get(event.name) ?? 0) + 1);
    if (event.name === "Paint") {
      paintedArea += quadArea(event.args?.data?.clip);
    }
  }
  const perSecond = (name: string) => (counts.get(name) ?? 0) / seconds;
  return {
    animationFrameCallbacksPerSecond: perSecond("FireAnimationFrame"),
    timerCallbacksPerSecond: perSecond("TimerFire"),
    styleRecalcsPerSecond: perSecond("UpdateLayoutTree"),
    layoutsPerSecond: perSecond("Layout"),
    paintsPerSecond: perSecond("Paint"),
    paintedViewportsPerSecond: paintedArea / viewportArea / seconds,
    mainThreadCommitsPerSecond: perSecond("BeginCommitCompositorFrame"),
    rasterTasksPerSecond: perSecond("RasterTask"),
    compositorFramesPerSecond: perSecond("DrawFrame"),
  };
}

/**
 * Samples the page twice: once untraced for CPU and main-thread time, so the tracer's own cost
 * stays out of those numbers, then once traced for the per-event counts.
 */
export async function measureSteadyStateActivity(input: {
  browser: Browser;
  page: Page;
  windowMs: number;
}): Promise<SteadyStateActivity> {
  const { browser, page, windowMs } = input;
  const seconds = windowMs / 1000;
  const viewport = page.viewportSize();
  if (!viewport) {
    throw new Error("Steady-state activity needs a fixed viewport");
  }

  const pageSession = await page.context().newCDPSession(page);
  const browserSession = await browser.newBrowserCDPSession();
  try {
    await pageSession.send("Performance.enable");
    const cpuBefore = await readProcessCpuSeconds(browserSession);
    const busyBefore = await readMainThreadBusySeconds(pageSession);
    await page.waitForTimeout(windowMs);
    const busyAfter = await readMainThreadBusySeconds(pageSession);
    const cpuAfter = await readProcessCpuSeconds(browserSession);

    await browser.startTracing(page, { categories: TRACE_CATEGORIES });
    await page.waitForTimeout(windowMs);
    const trace = JSON.parse((await browser.stopTracing()).toString("utf8")) as {
      traceEvents: TraceEvent[];
    };

    const cpuPercent = (type: string) =>
      (((cpuAfter.get(type) ?? 0) - (cpuBefore.get(type) ?? 0)) / seconds) * 100;
    return {
      ...summarizeTrace({
        events: trace.traceEvents,
        seconds,
        viewportArea: viewport.width * viewport.height,
      }),
      mainThreadBusyMsPerSecond: ((busyAfter - busyBefore) * 1000) / seconds,
      rendererCpuPercent: cpuPercent("renderer"),
      gpuCpuPercent: cpuPercent("GPU"),
    };
  } finally {
    await pageSession.detach().catch(() => undefined);
    await browserSession.detach().catch(() => undefined);
  }
}

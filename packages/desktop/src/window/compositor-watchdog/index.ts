import { app, powerMonitor } from "electron";

// COMPAT(darwinCompositorWatchdog): added in v0.1.78, target removal after
// 2026-11-19. Workaround for Electron/Chromium macOS display-sleep compositor
// stalls; re-test when Electron/Chromium is upgraded.

// How often the main process probes the renderer for frame production.
const FRAME_PROBE_INTERVAL_MS = 2000;
// A probed frame must arrive within this window or the probe counts as stalled.
const FRAME_PROBE_DEADLINE_MS = 300;
// Consecutive stalled probes before the watchdog restarts the GPU process (~6 s).
const FRAME_STALL_CHECKS_TO_RECOVER = 3;
// Minimum gap between GPU-process restarts.
const COMPOSITOR_RECOVERY_COOLDOWN_MS = 60_000;
// Grace period for Chromium to relaunch the GPU process before probing resumes.
const GPU_RELAUNCH_GRACE_MS = 5_000;
// Stop restarting the GPU process after this many tries without frames returning.
const MAX_CONSECUTIVE_RECOVERIES = 3;

// Resolves { producedFrame, visibilityState } for the renderer. The frame is
// requested with requestAnimationFrame; setTimeout (not vsync-driven) bounds the
// wait so the probe always resolves even when frame production has stopped.
const FRAME_PROBE_SOURCE = `new Promise((resolve) => {
  let settled = false;
  const finish = (producedFrame) => {
    if (settled) return;
    settled = true;
    resolve({ producedFrame, visibilityState: document.visibilityState });
  };
  requestAnimationFrame(() => finish(true));
  setTimeout(() => finish(false), ${FRAME_PROBE_DEADLINE_MS});
})`;

interface FrameStallState {
  stalledChecks: number;
  recovering: boolean;
  msSinceLastRecovery: number;
  consecutiveRecoveries: number;
}

interface WatchdogWebContents {
  executeJavaScript(code: string): Promise<unknown>;
}

interface WatchdogWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  on(event: "hide" | "minimize", listener: () => void): unknown;
  off(event: "hide" | "minimize", listener: () => void): unknown;
  once(event: "closed", listener: () => void): unknown;
  webContents: WatchdogWebContents;
}

interface WatchdogPowerMonitor {
  on(event: "lock-screen" | "unlock-screen", listener: () => void): unknown;
  off(event: "lock-screen" | "unlock-screen", listener: () => void): unknown;
}

interface WatchdogProcessMetric {
  type: string;
  pid: number;
}

interface CompositorWatchdogOptions {
  platform?: NodeJS.Platform;
  powerMonitor?: WatchdogPowerMonitor;
  getAppMetrics?: () => ReadonlyArray<WatchdogProcessMetric>;
  killProcess?: (pid: number, signal: NodeJS.Signals) => void;
  now?: () => number;
}

interface FrameProbeResult {
  producedFrame?: unknown;
  visibilityState?: unknown;
}

function isFrameProbeResult(value: unknown): value is FrameProbeResult {
  return typeof value === "object" && value !== null;
}

export function shouldRecoverFromFrameStall(state: FrameStallState): boolean {
  return (
    state.stalledChecks >= FRAME_STALL_CHECKS_TO_RECOVER &&
    !state.recovering &&
    state.msSinceLastRecovery >= COMPOSITOR_RECOVERY_COOLDOWN_MS &&
    state.consecutiveRecoveries < MAX_CONSECUTIVE_RECOVERIES
  );
}

function findGpuProcessPid(
  getAppMetrics: () => ReadonlyArray<WatchdogProcessMetric>,
): number | null {
  for (const metric of getAppMetrics()) {
    if (metric.type === "GPU") {
      return metric.pid;
    }
  }
  return null;
}

// macOS display sleep can leave Chromium's GPU-process display link (the vsync
// source that drives frame production) stuck on a stale display. The compositor
// then stops producing frames and the window looks frozen: unresponsive to
// clicks and keys even though the renderer and every process stay alive. This
// watchdog polls the renderer for frame production and, on a sustained stall,
// restarts the GPU process so Chromium rebuilds the display link.
export function setupDarwinCompositorWatchdog(
  win: WatchdogWindow,
  options: CompositorWatchdogOptions = {},
): void {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" || win.isDestroyed()) {
    return;
  }

  const monitor = options.powerMonitor ?? powerMonitor;
  const getAppMetrics = options.getAppMetrics ?? (() => app.getAppMetrics());
  const killProcess = options.killProcess ?? ((pid, signal) => process.kill(pid, signal));
  const now = options.now ?? Date.now;

  // Deliberately do NOT call win.webContents.setBackgroundThrottling(false) here.
  // Disabling background throttling keeps Chromium's compositor producing frames
  // continuously, which pins ProMotion displays at their max refresh rate (120Hz)
  // forever and drains the battery even while the app sits idle. The probe does
  // not need it: the visibility guards below (screen lock / isVisible /
  // isMinimized / document.visibilityState) already skip windows that legitimately
  // stop producing frames, so throttling cannot fool the probe into a false stall.
  // The freeze this watchdog targets happens while the window is visible and
  // focused (just after display wake), where background throttling never applies.

  let stalledChecks = 0;
  let probing = false;
  let recovering = false;
  let disposed = false;
  let lastRecoveryAt: number | null = null;
  let consecutiveRecoveries = 0;
  let screenLocked = false;
  let probeEpoch = 0;
  let recoveryGraceTimer: ReturnType<typeof setTimeout> | null = null;

  const isWindowProbeable = (): boolean => !screenLocked && win.isVisible() && !win.isMinimized();

  const invalidateProbes = () => {
    stalledChecks = 0;
    probeEpoch += 1;
  };

  const recoverCompositor = () => {
    recovering = true;
    lastRecoveryAt = now();
    consecutiveRecoveries += 1;
    stalledChecks = 0;
    const gpuPid = findGpuProcessPid(getAppMetrics);
    console.warn(
      `[compositor-watchdog] Desktop window stopped producing frames; restarting GPU process ` +
        `(pid=${gpuPid ?? "unknown"}, attempt ${consecutiveRecoveries}) to recover`,
    );
    if (gpuPid !== null) {
      try {
        killProcess(gpuPid, "SIGKILL");
      } catch (error) {
        console.warn("[compositor-watchdog] Could not restart GPU process", error);
      }
    }
    recoveryGraceTimer = setTimeout(() => {
      recoveryGraceTimer = null;
      recovering = false;
    }, GPU_RELAUNCH_GRACE_MS);
    recoveryGraceTimer.unref?.();
  };

  const probeFrameProduction = async () => {
    if (disposed || recovering || win.isDestroyed()) {
      return;
    }
    // A freeze is only meaningful, and only distinguishable from a normal idle
    // window, while the window is actually on screen. A locked screen, a
    // minimized window, or a hidden one legitimately stops producing frames.
    if (!isWindowProbeable()) {
      invalidateProbes();
      return;
    }
    if (probing) {
      return;
    }

    const epoch = probeEpoch;
    probing = true;
    let result: unknown;
    try {
      result = await win.webContents.executeJavaScript(FRAME_PROBE_SOURCE);
    } catch {
      return;
    } finally {
      probing = false;
    }

    if (disposed || recovering || win.isDestroyed()) {
      return;
    }
    if (epoch !== probeEpoch || !isWindowProbeable()) {
      stalledChecks = 0;
      return;
    }
    if (!isFrameProbeResult(result) || result.visibilityState !== "visible") {
      stalledChecks = 0;
      return;
    }
    if (result.producedFrame === true) {
      stalledChecks = 0;
      consecutiveRecoveries = 0;
      return;
    }

    stalledChecks += 1;
    const msSinceLastRecovery = lastRecoveryAt === null ? Infinity : now() - lastRecoveryAt;
    if (
      shouldRecoverFromFrameStall({
        stalledChecks,
        recovering,
        msSinceLastRecovery,
        consecutiveRecoveries,
      })
    ) {
      recoverCompositor();
    }
  };

  const probeTimer = setInterval(() => {
    void probeFrameProduction();
  }, FRAME_PROBE_INTERVAL_MS);
  probeTimer.unref?.();

  const handleScreenLocked = () => {
    screenLocked = true;
    invalidateProbes();
  };
  const handleScreenUnlocked = () => {
    screenLocked = false;
    invalidateProbes();
  };
  monitor.on("lock-screen", handleScreenLocked);
  monitor.on("unlock-screen", handleScreenUnlocked);
  win.on("hide", invalidateProbes);
  win.on("minimize", invalidateProbes);

  win.once("closed", () => {
    disposed = true;
    clearInterval(probeTimer);
    if (recoveryGraceTimer !== null) {
      clearTimeout(recoveryGraceTimer);
      recoveryGraceTimer = null;
    }
    monitor.off("lock-screen", handleScreenLocked);
    monitor.off("unlock-screen", handleScreenUnlocked);
    win.off("hide", invalidateProbes);
    win.off("minimize", invalidateProbes);
  });
}

import log from "electron-log/main";

// A window whose renderer exits keeps its frame but shows nothing until it is
// reloaded. Reload it, but stop when the renderer keeps exiting so a page that
// crashes on load does not restart in a loop.
const MAX_RELOADS_PER_WINDOW = 3;
const RELOAD_WINDOW_MS = 60_000;
// Electron can reject the first load before it reports the renderer exit. Give
// the exit event a moment to arrive and start a recovery reload, then stop.
const RENDERER_EXIT_GRACE_MS = 5_000;

interface RendererExit {
  reason: string;
  exitCode: number;
}

interface RecoverableWindow {
  isDestroyed(): boolean;
  webContents: {
    on(
      event: "render-process-gone",
      listener: (event: unknown, details: RendererExit) => void,
    ): unknown;
    on(
      event: "did-fail-load",
      listener: (
        event: unknown,
        errorCode: number,
        errorDescription: string,
        validatedURL: string,
        isMainFrame: boolean,
      ) => void,
    ): unknown;
    on(event: "did-finish-load", listener: () => void): unknown;
    getURL(): string;
    reload(): void;
  };
}

export interface RendererRecovery {
  /**
   * Navigates the window to its first page. A renderer exit during that load
   * rejects the navigation before Electron reports the exit; startup waits for
   * the recovery reload instead of failing. It still rejects when the page
   * cannot load or the renderer keeps exiting.
   */
  loadInitialPage(load: () => Promise<void>): Promise<void>;
}

interface StartupWaiter {
  resolve: () => void;
  reject: (error: unknown) => void;
  lastLoadError: unknown;
  timer: ReturnType<typeof setTimeout> | null;
}

export function reloadWhenRendererExits(
  win: RecoverableWindow,
  options: { now?: () => number; rendererExitGraceMs?: number } = {},
): RendererRecovery {
  const now = options.now ?? Date.now;
  const rendererExitGraceMs = options.rendererExitGraceMs ?? RENDERER_EXIT_GRACE_MS;
  let reloadTimes: number[] = [];
  let startup: StartupWaiter | null = null;
  let recoveryInProgress = false;

  const finishStartup = (error?: unknown) => {
    const current = startup;
    if (!current) return;
    startup = null;
    recoveryInProgress = false;
    if (current.timer) clearTimeout(current.timer);
    if (error === undefined) current.resolve();
    else current.reject(error);
  };

  win.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame) return;
      recoveryInProgress = false;
      finishStartup(
        new Error(
          `Failed to load the window page: ${errorDescription} (${errorCode}) loading '${validatedURL}'`,
        ),
      );
    },
  );

  win.webContents.on("did-finish-load", () => {
    if (!recoveryInProgress) return;
    recoveryInProgress = false;
    finishStartup();
  });

  win.webContents.on("render-process-gone", (_event, details) => {
    if (details.reason === "clean-exit" || win.isDestroyed()) {
      finishStartup(
        startup?.lastLoadError ??
          new Error(`Renderer exited (${details.reason}, code ${details.exitCode})`),
      );
      return;
    }
    // Before the first page commits, Chromium finishes the navigation in a new
    // renderer by itself. Reloading then would abort the window's initial load.
    if (win.webContents.getURL() === "") return;

    const time = now();
    reloadTimes = reloadTimes.filter((reloadTime) => time - reloadTime < RELOAD_WINDOW_MS);
    if (reloadTimes.length >= MAX_RELOADS_PER_WINDOW) {
      log.error(
        `[renderer-recovery] Renderer exited (${details.reason}, code ${details.exitCode}); ` +
          `not reloading after ${reloadTimes.length} reloads in the last minute`,
      );
      finishStartup(
        new Error(
          `Renderer exited repeatedly while loading the page (${details.reason}, code ${details.exitCode})`,
        ),
      );
      return;
    }

    reloadTimes.push(time);
    log.warn(
      `[renderer-recovery] Renderer exited (${details.reason}, code ${details.exitCode}); ` +
        `reloading the window (reload ${reloadTimes.length} in the last minute)`,
    );
    if (startup?.timer) {
      clearTimeout(startup.timer);
      startup.timer = null;
    }
    recoveryInProgress = true;
    win.webContents.reload();
  });

  return {
    loadInitialPage(load) {
      return new Promise<void>((resolve, reject) => {
        startup = { resolve, reject, lastLoadError: undefined, timer: null };
        void load().then(
          () => finishStartup(),
          (error: unknown) => {
            if (!startup) return;
            if (win.isDestroyed()) {
              finishStartup(error);
              return;
            }
            startup.lastLoadError = error;
            // Electron rejects the load with ERR_FAILED before it reports the
            // renderer exit. Wait for that exit to start a recovery reload; stop
            // if no recovery arrives.
            startup.timer = setTimeout(() => {
              finishStartup(startup?.lastLoadError ?? error);
            }, rendererExitGraceMs);
          },
        );
      });
    },
  };
}

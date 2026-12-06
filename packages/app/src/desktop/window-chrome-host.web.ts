import { getIsElectronRuntime } from "@/constants/layout";
import {
  closeDesktopWindow,
  getDesktopWindow,
  minimizeDesktopWindow,
  toggleDesktopMaximize,
  updateDesktopWindowChrome,
} from "@/desktop/electron/window";
import { getDesktopWindowChromeMode } from "@/desktop/host";
import type {
  DesktopWindowChromeHost,
  DesktopWindowChromeSnapshot,
  DesktopWindowChromeUpdate,
} from "./window-chrome-host.types";

export type {
  DesktopWindowChromeHost,
  DesktopWindowChromeSnapshot,
  DesktopWindowChromeUpdate,
} from "./window-chrome-host.types";

const MAX_PRELOAD_RETRIES = 40;
const PRELOAD_RETRY_DELAY_MS = 250;

function readCurrentMode() {
  return getIsElectronRuntime() ? getDesktopWindowChromeMode() : null;
}

export function createElectronWindowChromeHost(): DesktopWindowChromeHost {
  const listeners = new Set<() => void>();
  let snapshot: DesktopWindowChromeSnapshot = {
    mode: readCurrentMode(),
    isFullscreen: false,
    isMaximized: false,
  };
  let connectionGeneration = 0;
  let connecting = false;
  let disposeResize: (() => void) | undefined;
  let retryCount = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  function setSnapshot(next: DesktopWindowChromeSnapshot): void {
    if (
      snapshot.mode === next.mode &&
      snapshot.isFullscreen === next.isFullscreen &&
      snapshot.isMaximized === next.isMaximized
    ) {
      return;
    }
    snapshot = next;
    for (const listener of listeners) {
      listener();
    }
  }

  function stopConnection(): void {
    connectionGeneration += 1;
    connecting = false;
    retryCount = 0;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    const dispose = disposeResize;
    disposeResize = undefined;
    dispose?.();
  }

  function scheduleRetry(generation: number, warnOnExhaustion = false): void {
    if (
      generation !== connectionGeneration ||
      listeners.size === 0 ||
      disposeResize ||
      retryTimer
    ) {
      return;
    }
    if (retryCount >= MAX_PRELOAD_RETRIES) {
      if (warnOnExhaustion) {
        console.warn("[DesktopWindow] Chrome bridge unavailable; window controls may overlap UI");
      }
      return;
    }
    retryCount += 1;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      connect(generation);
    }, PRELOAD_RETRY_DELAY_MS);
  }

  function connect(generation: number): void {
    if (
      generation !== connectionGeneration ||
      listeners.size === 0 ||
      disposeResize ||
      connecting
    ) {
      return;
    }
    if (!getIsElectronRuntime()) {
      scheduleRetry(generation);
      return;
    }
    const desktopWindow = getDesktopWindow();
    if (
      !desktopWindow ||
      typeof desktopWindow.isFullscreen !== "function" ||
      typeof desktopWindow.onResized !== "function"
    ) {
      scheduleRetry(generation, true);
      return;
    }
    const readFullscreen = desktopWindow.isFullscreen;
    const readMaximized = desktopWindow.isMaximized;
    const subscribeToResized = desktopWindow.onResized;
    connecting = true;
    void (async () => {
      async function syncWindowState(): Promise<void> {
        if (generation !== connectionGeneration || listeners.size === 0) return;
        try {
          const [isFullscreen, isMaximized] = await Promise.all([
            readFullscreen(),
            readMaximized?.() ?? false,
          ]);
          if (generation !== connectionGeneration || listeners.size === 0) return;
          setSnapshot({
            mode: readCurrentMode(),
            isFullscreen,
            isMaximized,
          });
        } catch (error) {
          if (generation === connectionGeneration && listeners.size > 0) {
            console.warn("[DesktopWindow] Failed to read window state", error);
          }
        }
      }

      try {
        const nextDispose = await subscribeToResized(() => {
          void syncWindowState();
        });
        if (generation !== connectionGeneration || listeners.size === 0) {
          nextDispose();
          return;
        }
        disposeResize = nextDispose;
        setSnapshot({
          mode: readCurrentMode(),
          isFullscreen: snapshot.isFullscreen,
          isMaximized: snapshot.isMaximized,
        });
        await syncWindowState();
      } catch (error) {
        if (generation === connectionGeneration && listeners.size > 0) {
          console.warn("[DesktopWindow] Failed to subscribe to resize", error);
        }
      } finally {
        if (generation === connectionGeneration) {
          connecting = false;
          if (!disposeResize) {
            scheduleRetry(generation);
          }
        }
      }
    })();
  }

  return {
    getSnapshot() {
      if (!disposeResize) {
        const mode = readCurrentMode();
        if (mode !== snapshot.mode) {
          snapshot = {
            mode,
            isFullscreen: false,
            isMaximized: false,
          };
        }
      }
      return snapshot;
    },
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) {
        connect(connectionGeneration);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          stopConnection();
        }
      };
    },
    minimize: () => minimizeDesktopWindow(),
    toggleMaximize: () => toggleDesktopMaximize(),
    close: () => closeDesktopWindow(),
    async setFullscreen(fullscreen: boolean) {
      await getDesktopWindow()?.setFullscreen?.(fullscreen);
    },
    async updateChrome(update: DesktopWindowChromeUpdate) {
      const electronUpdate = {
        ...(update.backgroundColor !== undefined
          ? { backgroundColor: update.backgroundColor }
          : {}),
        ...(update.trafficLightOffsetY !== undefined
          ? { trafficLightOffsetY: update.trafficLightOffsetY }
          : {}),
      };
      if (
        electronUpdate.backgroundColor === undefined &&
        electronUpdate.trafficLightOffsetY === undefined
      ) {
        return;
      }
      await updateDesktopWindowChrome(electronUpdate);
    },
  };
}

export const desktopWindowChromeHost: DesktopWindowChromeHost = createElectronWindowChromeHost();

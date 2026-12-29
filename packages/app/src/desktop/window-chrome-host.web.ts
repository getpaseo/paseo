import { getDesktopWindow } from "@/desktop/electron/window";
import {
  getDesktopWindowChromeMode,
  isElectronRuntime,
  type DesktopWindowBridge,
  type DesktopWindowChromeMode,
} from "@/desktop/host";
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

export interface ElectronWindowChromeDeps {
  isElectronRuntime: () => boolean;
  getChromeMode: () => DesktopWindowChromeMode | null;
  getWindow: () => DesktopWindowBridge | null;
}

const DEFAULT_ELECTRON_DEPS: ElectronWindowChromeDeps = {
  isElectronRuntime,
  getChromeMode: getDesktopWindowChromeMode,
  getWindow: getDesktopWindow,
};

const MAX_PRELOAD_RETRIES = 40;
const PRELOAD_RETRY_DELAY_MS = 250;

export function createElectronWindowChromeHost(
  deps: ElectronWindowChromeDeps = DEFAULT_ELECTRON_DEPS,
): DesktopWindowChromeHost {
  const listeners = new Set<() => void>();
  const readCurrentMode = () => (deps.isElectronRuntime() ? deps.getChromeMode() : null);

  let snapshot: DesktopWindowChromeSnapshot | null = null;
  let connectionGeneration = 0;
  let connecting = false;
  let disposeResize: (() => void) | undefined;
  let retryCount = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  function ensureSnapshot(): DesktopWindowChromeSnapshot {
    if (snapshot === null) {
      snapshot = {
        mode: readCurrentMode(),
        isFullscreen: false,
        isMaximized: false,
      };
    }
    return snapshot;
  }

  function setSnapshot(next: DesktopWindowChromeSnapshot): void {
    const current = ensureSnapshot();
    if (
      current.mode === next.mode &&
      current.isFullscreen === next.isFullscreen &&
      current.isMaximized === next.isMaximized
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
    if (!deps.isElectronRuntime()) {
      scheduleRetry(generation);
      return;
    }
    const desktopWindow = deps.getWindow();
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
        const current = ensureSnapshot();
        setSnapshot({
          mode: readCurrentMode(),
          isFullscreen: current.isFullscreen,
          isMaximized: current.isMaximized,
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
      const current = ensureSnapshot();
      if (!disposeResize) {
        const mode = readCurrentMode();
        if (mode !== current.mode) {
          snapshot = {
            mode,
            isFullscreen: false,
            isMaximized: false,
          };
        }
      }
      return ensureSnapshot();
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
    async minimize() {
      await deps.getWindow()?.minimize?.();
    },
    async toggleMaximize() {
      const win = deps.getWindow();
      if (typeof win?.toggleMaximize === "function") {
        await win.toggleMaximize();
      }
    },
    async close() {
      await deps.getWindow()?.close?.();
    },
    async setFullscreen(fullscreen: boolean) {
      await deps.getWindow()?.setFullscreen?.(fullscreen);
    },
    async updateChrome(update: DesktopWindowChromeUpdate) {
      const win = deps.getWindow();
      if (typeof win?.updateChrome !== "function") {
        return;
      }
      const electronUpdate = {
        ...(update.backgroundColor !== undefined
          ? { backgroundColor: update.backgroundColor }
          : {}),
        ...(update.appearance !== undefined ? { appearance: update.appearance } : {}),
        ...(update.appearance === "system" && update.darkBackgroundColor !== undefined
          ? { darkBackgroundColor: update.darkBackgroundColor }
          : {}),
        ...(update.appearance === "system" && update.lightBackgroundColor !== undefined
          ? { lightBackgroundColor: update.lightBackgroundColor }
          : {}),
        ...(update.trafficLightOffsetY !== undefined
          ? { trafficLightOffsetY: update.trafficLightOffsetY }
          : {}),
      };
      if (
        electronUpdate.backgroundColor === undefined &&
        electronUpdate.appearance === undefined &&
        electronUpdate.darkBackgroundColor === undefined &&
        electronUpdate.lightBackgroundColor === undefined &&
        electronUpdate.trafficLightOffsetY === undefined
      ) {
        return;
      }
      await win.updateChrome(electronUpdate);
    },
  };
}

export const desktopWindowChromeHost: DesktopWindowChromeHost = createElectronWindowChromeHost();

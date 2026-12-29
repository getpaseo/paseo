import { DeviceEventEmitter, Platform, processColor, TurboModuleRegistry } from "react-native";
import type { DesktopWindowChromeMode } from "@/desktop/host";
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

const MAIN_WINDOW_ID = 1;

export interface GpuiWindowStateResult {
  windowId?: number;
  isFullscreen?: boolean;
  isMaximized?: boolean;
}

export interface GpuiWindowsModule {
  windowGetStateSync?(windowId: number): GpuiWindowStateResult | null | undefined;
  windowMinimize?(windowId: number): Promise<void>;
  windowToggleMaximize?(windowId: number): Promise<void>;
  windowClose?(windowId: number, force: boolean): Promise<void>;
  windowSetFullscreen?(windowId: number, fullscreen: boolean): Promise<void>;
  windowSetBackgroundColor?(windowId: number, color: number): Promise<void>;
  windowSetChromeAppearance?(windowId: number, appearance: string): Promise<void>;
}

export interface GpuiDesktopModule {
  capabilities?(): { clientDecorations?: boolean; menuBarInWindow?: boolean } | null | undefined;
}

export interface GpuiAppMenuModule {
  menuSetMenuBarVisible?(visible: boolean, windowId?: number): Promise<void>;
}

export interface GpuiPaseoDesktopModule {
  setStartupWindowChrome?(json: string): boolean | void;
}

export interface GpuiEventSubscription {
  remove(): void;
}

export interface GpuiWindowChromeDeps {
  getPlatformOS: () => string;
  getWindowsModule: () => GpuiWindowsModule | null;
  getDesktopModule: () => GpuiDesktopModule | null;
  getAppMenuModule?: () => GpuiAppMenuModule | null;
  getPaseoDesktopModule?: () => GpuiPaseoDesktopModule | null;
  addEventListener: (
    eventName: string,
    handler: (payload: unknown) => void,
  ) => GpuiEventSubscription;
  resolveColor: (color: string) => number | null | undefined;
}

const DEFAULT_GPUI_DEPS: GpuiWindowChromeDeps = {
  getPlatformOS: () => Platform.OS,
  getWindowsModule: () => TurboModuleRegistry.get("GpuiWindows") as GpuiWindowsModule | null,
  getDesktopModule: () => TurboModuleRegistry.get("GpuiDesktop") as GpuiDesktopModule | null,
  getAppMenuModule: () => TurboModuleRegistry.get("GpuiAppMenu") as GpuiAppMenuModule | null,
  getPaseoDesktopModule: () =>
    TurboModuleRegistry.get("PaseoDesktop") as GpuiPaseoDesktopModule | null,
  addEventListener: (eventName, handler) => DeviceEventEmitter.addListener(eventName, handler),
  resolveColor: (color) => {
    const resolved = processColor(color);
    return typeof resolved === "number" ? resolved : null;
  },
};

function resolveChromeMode(deps: GpuiWindowChromeDeps): DesktopWindowChromeMode | null {
  const os = deps.getPlatformOS();
  if (os === "macos") return "native-mac";
  if (os === "windows") return "custom-windows";
  if (os === "linux") {
    return deps.getDesktopModule()?.capabilities?.()?.clientDecorations ? "custom-linux" : null;
  }
  return null;
}

function readWindowFlags(deps: GpuiWindowChromeDeps): {
  isFullscreen: boolean;
  isMaximized: boolean;
} {
  try {
    const state = deps.getWindowsModule()?.windowGetStateSync?.(MAIN_WINDOW_ID);
    return {
      isFullscreen: Boolean(state?.isFullscreen),
      isMaximized: Boolean(state?.isMaximized),
    };
  } catch {
    return { isFullscreen: false, isMaximized: false };
  }
}

function isUnsupportedError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  if (code === "unsupported") {
    return true;
  }
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && /not supported/i.test(message);
}

function ignoreUnsupported(promise: Promise<void> | undefined): Promise<void> {
  if (!promise) return Promise.resolve();
  return promise.catch((error: unknown) => {
    if (!isUnsupportedError(error)) {
      throw error;
    }
  });
}

function serializeStartupWindowChrome(update: DesktopWindowChromeUpdate): string | null {
  if (update.appearance === undefined) {
    return null;
  }
  const payload: {
    version: 1;
    appearance: "light" | "dark" | "system";
    backgroundColor?: string;
    darkBackgroundColor?: string;
    lightBackgroundColor?: string;
  } = {
    version: 1,
    appearance: update.appearance,
  };
  if (update.backgroundColor !== undefined) {
    payload.backgroundColor = update.backgroundColor;
  }
  if (update.appearance === "system") {
    if (update.darkBackgroundColor !== undefined) {
      payload.darkBackgroundColor = update.darkBackgroundColor;
    }
    if (update.lightBackgroundColor !== undefined) {
      payload.lightBackgroundColor = update.lightBackgroundColor;
    }
  }
  return JSON.stringify(payload);
}

export function createGpuiWindowChromeHost(
  deps: GpuiWindowChromeDeps = DEFAULT_GPUI_DEPS,
): DesktopWindowChromeHost {
  const listeners = new Set<() => void>();
  let snapshot: DesktopWindowChromeSnapshot | null = null;
  let stateSub: GpuiEventSubscription | undefined;
  let decorationsSub: GpuiEventSubscription | undefined;
  let lastPersistedChromeJson: string | null = null;

  function persistStartupChrome(update: DesktopWindowChromeUpdate): void {
    const serialized = serializeStartupWindowChrome(update);
    if (serialized === null || serialized === lastPersistedChromeJson) {
      return;
    }
    const persist = deps.getPaseoDesktopModule?.()?.setStartupWindowChrome;
    if (typeof persist !== "function") {
      return;
    }
    try {
      if (persist(serialized) === false) {
        return;
      }
      lastPersistedChromeJson = serialized;
    } catch (error) {
      console.warn("[DesktopWindow] Failed to persist startup window chrome", error);
    }
  }

  function readSnapshot(): DesktopWindowChromeSnapshot {
    const { isFullscreen, isMaximized } = readWindowFlags(deps);
    return {
      mode: resolveChromeMode(deps),
      isFullscreen,
      isMaximized,
    };
  }

  function ensureSnapshot(): DesktopWindowChromeSnapshot {
    if (snapshot === null) {
      snapshot = readSnapshot();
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

  function startListening(): void {
    if (deps.getDesktopModule()?.capabilities?.()?.menuBarInWindow) {
      // Re-sync hidden menu bar so rn-gpui reclaims the 26pt strip reserved before bootstrap hid it.
      void deps
        .getAppMenuModule?.()
        ?.menuSetMenuBarVisible?.(false, MAIN_WINDOW_ID)
        ?.catch(() => {});
    }

    stateSub = deps.addEventListener("gpuiDesktop:windowStateChange", (payload: unknown) => {
      if (!payload || typeof payload !== "object") return;
      const event = payload as {
        windowId?: unknown;
        isFullscreen?: unknown;
        isMaximized?: unknown;
      };
      if (event.windowId !== MAIN_WINDOW_ID) return;
      const current = ensureSnapshot();
      setSnapshot({
        mode: resolveChromeMode(deps),
        isFullscreen:
          typeof event.isFullscreen === "boolean" ? event.isFullscreen : current.isFullscreen,
        isMaximized:
          typeof event.isMaximized === "boolean" ? event.isMaximized : current.isMaximized,
      });
    });

    decorationsSub = deps.addEventListener("gpuiDesktop:windowDecorations", () => {
      const current = ensureSnapshot();
      setSnapshot({
        mode: resolveChromeMode(deps),
        isFullscreen: current.isFullscreen,
        isMaximized: current.isMaximized,
      });
    });

    setSnapshot(readSnapshot());
  }

  function stopListening(): void {
    stateSub?.remove();
    stateSub = undefined;
    decorationsSub?.remove();
    decorationsSub = undefined;
  }

  return {
    getSnapshot() {
      const current = ensureSnapshot();
      if (!stateSub) {
        const next = readSnapshot();
        if (
          current.mode !== next.mode ||
          current.isFullscreen !== next.isFullscreen ||
          current.isMaximized !== next.isMaximized
        ) {
          snapshot = next;
        }
      }
      return ensureSnapshot();
    },
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) {
        startListening();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          stopListening();
        }
      };
    },
    async minimize() {
      await deps.getWindowsModule()?.windowMinimize?.(MAIN_WINDOW_ID);
    },
    async toggleMaximize() {
      await deps.getWindowsModule()?.windowToggleMaximize?.(MAIN_WINDOW_ID);
    },
    async close() {
      await deps.getWindowsModule()?.windowClose?.(MAIN_WINDOW_ID, false);
    },
    async setFullscreen(fullscreen: boolean) {
      await deps.getWindowsModule()?.windowSetFullscreen?.(MAIN_WINDOW_ID, fullscreen);
    },
    async updateChrome(update: DesktopWindowChromeUpdate) {
      persistStartupChrome(update);
      if (deps.getPlatformOS() !== "macos") return;
      const win = deps.getWindowsModule();
      if (!win) return;
      const tasks: Promise<void>[] = [];
      if (update.backgroundColor !== undefined) {
        const argb = deps.resolveColor(update.backgroundColor);
        if (typeof argb === "number") {
          tasks.push(ignoreUnsupported(win.windowSetBackgroundColor?.(MAIN_WINDOW_ID, argb)));
        }
      }
      if (update.appearance !== undefined) {
        tasks.push(
          ignoreUnsupported(win.windowSetChromeAppearance?.(MAIN_WINDOW_ID, update.appearance)),
        );
      }
      await Promise.all(tasks);
    },
  };
}

export const desktopWindowChromeHost: DesktopWindowChromeHost = createGpuiWindowChromeHost();

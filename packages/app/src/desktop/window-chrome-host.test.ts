import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopWindowBridge, DesktopWindowChromeMode } from "@/desktop/host";
import { desktopWindowChromeHost as defaultWindowChromeHost } from "@/desktop/window-chrome-host.noop";
import {
  createElectronWindowChromeHost,
  type ElectronWindowChromeDeps,
} from "@/desktop/window-chrome-host.web";
import {
  createGpuiWindowChromeHost,
  type GpuiDesktopModule,
  type GpuiWindowChromeDeps,
  type GpuiWindowsModule,
} from "@/desktop/window-chrome-host.gpui";

interface FakeElectronBridgeOptions {
  mode: DesktopWindowChromeMode;
  ready?: boolean;
  isFullscreen?: boolean;
  isMaximized?: boolean;
}

function createFakeElectronDeps(options: FakeElectronBridgeOptions) {
  let ready = options.ready ?? true;
  let isFullscreen = options.isFullscreen ?? false;
  let isMaximized = options.isMaximized ?? false;
  let resizeHandler: (() => void) | null = null;
  const calls: Array<{ method: string; arg?: unknown }> = [];

  const bridge: DesktopWindowBridge = {
    minimize: async () => {
      calls.push({ method: "minimize" });
    },
    toggleMaximize: async () => {
      calls.push({ method: "toggleMaximize" });
    },
    close: async () => {
      calls.push({ method: "close" });
    },
    setFullscreen: async (fullscreen: boolean) => {
      calls.push({ method: "setFullscreen", arg: fullscreen });
    },
    updateChrome: async (update) => {
      calls.push({ method: "updateChrome", arg: update });
    },
    isFullscreen: async () => isFullscreen,
    isMaximized: async () => isMaximized,
    onResized: <TEvent = unknown>(handler: (event: TEvent) => void) => {
      const invoke = () => handler({} as TEvent);
      resizeHandler = invoke;
      return () => {
        if (resizeHandler === invoke) {
          resizeHandler = null;
        }
      };
    },
  };

  const deps: ElectronWindowChromeDeps = {
    isElectronRuntime: () => ready,
    getChromeMode: () => (ready ? options.mode : null),
    getWindow: () => (ready ? bridge : null),
  };

  return {
    deps,
    calls,
    hasResizeListener: () => resizeHandler !== null,
    setReady(nextReady: boolean) {
      ready = nextReady;
    },
    emitResize(next: { isFullscreen?: boolean; isMaximized?: boolean }) {
      if (next.isFullscreen !== undefined) isFullscreen = next.isFullscreen;
      if (next.isMaximized !== undefined) isMaximized = next.isMaximized;
      resizeHandler?.();
    },
  };
}

async function flushAsyncWork() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("window-chrome-host", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("provides a null-mode no-op host through the default module", async () => {
    expect(defaultWindowChromeHost.getSnapshot()).toEqual({
      mode: null,
      isFullscreen: false,
      isMaximized: false,
    });
    const listener = vi.fn();
    const unsubscribe = defaultWindowChromeHost.subscribe(listener);
    await expect(defaultWindowChromeHost.minimize()).resolves.toBeUndefined();
    await expect(defaultWindowChromeHost.toggleMaximize()).resolves.toBeUndefined();
    await expect(defaultWindowChromeHost.close()).resolves.toBeUndefined();
    await expect(defaultWindowChromeHost.setFullscreen(true)).resolves.toBeUndefined();
    await expect(
      defaultWindowChromeHost.updateChrome({ backgroundColor: "#181b1a", appearance: "dark" }),
    ).resolves.toBeUndefined();
    unsubscribe();
    expect(listener).not.toHaveBeenCalled();
  });

  it("syncs Electron window state and forwards window chrome commands including appearance fields", async () => {
    const fake = createFakeElectronDeps({
      mode: "custom-linux",
      isFullscreen: false,
      isMaximized: false,
    });
    const host = createElectronWindowChromeHost(fake.deps);
    expect(host.getSnapshot()).toEqual({
      mode: "custom-linux",
      isFullscreen: false,
      isMaximized: false,
    });

    const onChange = vi.fn();
    const unsubscribe = host.subscribe(onChange);
    await flushAsyncWork();
    expect(fake.hasResizeListener()).toBe(true);

    fake.emitResize({ isMaximized: true });
    await flushAsyncWork();
    expect(host.getSnapshot()).toEqual({
      mode: "custom-linux",
      isFullscreen: false,
      isMaximized: true,
    });
    expect(onChange).toHaveBeenCalled();

    fake.emitResize({ isFullscreen: true });
    await flushAsyncWork();
    expect(host.getSnapshot()).toEqual({
      mode: "custom-linux",
      isFullscreen: true,
      isMaximized: true,
    });

    await host.minimize();
    await host.toggleMaximize();
    await host.close();
    await host.setFullscreen(false);
    await host.updateChrome({
      backgroundColor: "#181B1A",
      appearance: "dark",
      darkBackgroundColor: "#000000",
      lightBackgroundColor: "#ffffff",
      trafficLightOffsetY: -4,
    });
    await host.updateChrome({
      backgroundColor: "#ffffff",
      appearance: "system",
      darkBackgroundColor: "#181B1A",
      lightBackgroundColor: "#ffffff",
    });
    expect(fake.calls).toEqual([
      { method: "minimize" },
      { method: "toggleMaximize" },
      { method: "close" },
      { method: "setFullscreen", arg: false },
      {
        method: "updateChrome",
        arg: {
          backgroundColor: "#181B1A",
          appearance: "dark",
          darkBackgroundColor: "#000000",
          lightBackgroundColor: "#ffffff",
          trafficLightOffsetY: -4,
        },
      },
      {
        method: "updateChrome",
        arg: {
          backgroundColor: "#ffffff",
          appearance: "system",
          darkBackgroundColor: "#181B1A",
          lightBackgroundColor: "#ffffff",
        },
      },
    ]);

    unsubscribe();
    expect(fake.hasResizeListener()).toBe(false);
  });

  it("retries until the Electron preload bridge becomes available", async () => {
    vi.useFakeTimers();
    const fake = createFakeElectronDeps({
      mode: "native-mac",
      ready: false,
      isFullscreen: false,
      isMaximized: false,
    });
    const host = createElectronWindowChromeHost(fake.deps);
    expect(host.getSnapshot()).toEqual({
      mode: null,
      isFullscreen: false,
      isMaximized: false,
    });

    const onChange = vi.fn();
    const unsubscribe = host.subscribe(onChange);
    expect(onChange).not.toHaveBeenCalled();

    fake.setReady(true);
    await vi.advanceTimersByTimeAsync(250);
    await flushAsyncWork();

    expect(fake.hasResizeListener()).toBe(true);
    expect(host.getSnapshot()).toEqual({
      mode: "native-mac",
      isFullscreen: false,
      isMaximized: false,
    });
    expect(onChange).toHaveBeenCalled();

    unsubscribe();
  });

  it("reads GPUI sync window state, maps OS/CSD chrome modes, subscribes to main-window events, and forwards commands", async () => {
    let platformOS = "macos";
    let clientDecorations = true;
    let isFullscreen = false;
    let isMaximized = true;
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    const calls: Array<{ method: string; args: unknown[] }> = [];

    const windowsModule: GpuiWindowsModule = {
      windowGetStateSync: (windowId) => ({
        windowId,
        isFullscreen,
        isMaximized,
      }),
      windowMinimize: async (windowId) => {
        calls.push({ method: "windowMinimize", args: [windowId] });
      },
      windowToggleMaximize: async (windowId) => {
        calls.push({ method: "windowToggleMaximize", args: [windowId] });
      },
      windowClose: async (windowId, force) => {
        calls.push({ method: "windowClose", args: [windowId, force] });
      },
      windowSetFullscreen: async (windowId, fullscreen) => {
        calls.push({ method: "windowSetFullscreen", args: [windowId, fullscreen] });
      },
      windowSetBackgroundColor: async (windowId, color) => {
        calls.push({ method: "windowSetBackgroundColor", args: [windowId, color] });
      },
      windowSetChromeAppearance: async (windowId, appearance) => {
        calls.push({ method: "windowSetChromeAppearance", args: [windowId, appearance] });
      },
    };

    const desktopModule: GpuiDesktopModule = {
      capabilities: () => ({ clientDecorations, menuBarInWindow: platformOS !== "macos" }),
    };

    const deps: GpuiWindowChromeDeps = {
      getPlatformOS: () => platformOS,
      getWindowsModule: () => windowsModule,
      getDesktopModule: () => desktopModule,
      getAppMenuModule: () => ({
        menuSetMenuBarVisible: async (visible, windowId) => {
          calls.push({ method: "menuSetMenuBarVisible", args: [visible, windowId] });
        },
      }),
      addEventListener: (eventName, handler) => {
        let bucket = listeners.get(eventName);
        if (!bucket) {
          bucket = new Set();
          listeners.set(eventName, bucket);
        }
        bucket.add(handler);
        return {
          remove: () => {
            bucket.delete(handler);
          },
        };
      },
      resolveColor: () => 0xff181b1a,
    };

    const emit = (eventName: string, payload: unknown) => {
      for (const handler of listeners.get(eventName) ?? []) {
        handler(payload);
      }
    };

    // macOS -> native-mac with initial sync state
    const macHost = createGpuiWindowChromeHost(deps);
    expect(macHost.getSnapshot()).toEqual({
      mode: "native-mac",
      isFullscreen: false,
      isMaximized: true,
    });

    // Windows -> custom-windows
    platformOS = "windows";
    expect(createGpuiWindowChromeHost(deps).getSnapshot().mode).toBe("custom-windows");

    // Linux -> custom-linux when CSD is active, null when SSD
    platformOS = "linux";
    isMaximized = false;
    const linuxHost = createGpuiWindowChromeHost(deps);
    expect(linuxHost.getSnapshot()).toEqual({
      mode: "custom-linux",
      isFullscreen: false,
      isMaximized: false,
    });

    const onChange = vi.fn();
    const unsubscribe = linuxHost.subscribe(onChange);
    expect(listeners.get("gpuiDesktop:windowStateChange")?.size).toBe(1);
    expect(listeners.get("gpuiDesktop:windowDecorations")?.size).toBe(1);

    // Secondary window state changes must not affect main window snapshot
    emit("gpuiDesktop:windowStateChange", {
      windowId: 2,
      isFullscreen: true,
      isMaximized: true,
    });
    expect(linuxHost.getSnapshot()).toEqual({
      mode: "custom-linux",
      isFullscreen: false,
      isMaximized: false,
    });

    // Main window state changes update snapshot
    emit("gpuiDesktop:windowStateChange", {
      windowId: 1,
      isFullscreen: true,
      isMaximized: true,
    });
    expect(linuxHost.getSnapshot()).toEqual({
      mode: "custom-linux",
      isFullscreen: true,
      isMaximized: true,
    });

    // Wayland decorations settling to SSD switches mode to null
    clientDecorations = false;
    emit("gpuiDesktop:windowDecorations", {});
    expect(linuxHost.getSnapshot()).toEqual({
      mode: null,
      isFullscreen: true,
      isMaximized: true,
    });
    expect(onChange).toHaveBeenCalledTimes(2);

    await linuxHost.minimize();
    await linuxHost.toggleMaximize();
    await linuxHost.close();
    await linuxHost.setFullscreen(false);
    // Non-macOS updateChrome skips unsupported macOS-only calls; macOS forwards them.
    await linuxHost.updateChrome({
      backgroundColor: "#181B1A",
      appearance: "dark",
      trafficLightOffsetY: -4,
    });
    platformOS = "macos";
    await linuxHost.updateChrome({
      backgroundColor: "#181B1A",
      appearance: "dark",
      trafficLightOffsetY: -4,
    });
    expect(calls).toEqual([
      { method: "menuSetMenuBarVisible", args: [false, 1] },
      { method: "windowMinimize", args: [1] },
      { method: "windowToggleMaximize", args: [1] },
      { method: "windowClose", args: [1, false] },
      { method: "windowSetFullscreen", args: [1, false] },
      { method: "windowSetBackgroundColor", args: [1, 0xff181b1a] },
      { method: "windowSetChromeAppearance", args: [1, "dark"] },
    ]);

    unsubscribe();
    expect(listeners.get("gpuiDesktop:windowStateChange")?.size).toBe(0);
    expect(listeners.get("gpuiDesktop:windowDecorations")?.size).toBe(0);
  });

  it("ignores unsupported rejections in GPUI updateChrome", async () => {
    const unsupported = Object.assign(
      new Error("window background colors are not supported on this platform"),
      {
        code: "",
      },
    );
    const host = createGpuiWindowChromeHost({
      getPlatformOS: () => "macos",
      getWindowsModule: () => ({
        windowSetBackgroundColor: async () => {
          throw unsupported;
        },
        windowSetChromeAppearance: async () => {
          throw Object.assign(new Error("unsupported"), { code: "unsupported" });
        },
      }),
      getDesktopModule: () => ({ capabilities: () => ({ clientDecorations: true }) }),
      addEventListener: () => ({ remove: () => {} }),
      resolveColor: () => 0xff181b1a,
    });

    await expect(
      host.updateChrome({ backgroundColor: "#181B1A", appearance: "dark" }),
    ).resolves.toBeUndefined();
  });

  it("persists normalized startup window chrome, deduplicates unchanged writes, and tolerates persistence errors", async () => {
    let platformOS = "macos";
    const persisted: string[] = [];
    let saveOutcome: "ok" | "false" | "throw" = "ok";

    const host = createGpuiWindowChromeHost({
      getPlatformOS: () => platformOS,
      getWindowsModule: () => ({
        windowSetBackgroundColor: async () => {},
        windowSetChromeAppearance: async () => {},
      }),
      getDesktopModule: () => ({ capabilities: () => ({ clientDecorations: true }) }),
      getPaseoDesktopModule: () => ({
        setStartupWindowChrome: (json) => {
          if (saveOutcome === "throw") {
            throw new Error("disk full");
          }
          if (saveOutcome === "false") {
            return false;
          }
          persisted.push(json);
          return true;
        },
      }),
      addEventListener: () => ({ remove: () => {} }),
      resolveColor: () => 0xff000000,
    });

    // Omitting appearance must not overwrite persisted startup chrome.
    await host.updateChrome({ backgroundColor: "#1f1f1e" });
    expect(persisted).toEqual([]);

    // System mode persists both dark and light background colors.
    await host.updateChrome({
      appearance: "system",
      backgroundColor: "#000000",
      darkBackgroundColor: "#000000",
      lightBackgroundColor: "#ffffff",
    });
    // Identical update is deduplicated.
    await host.updateChrome({
      appearance: "system",
      backgroundColor: "#000000",
      darkBackgroundColor: "#000000",
      lightBackgroundColor: "#ffffff",
    });
    // Explicit light mode persists without system fallback colors.
    await host.updateChrome({
      appearance: "light",
      backgroundColor: "#ffffff",
    });
    // Non-macOS still persists startup chrome for frame 0.
    platformOS = "linux";
    await host.updateChrome({
      appearance: "dark",
      backgroundColor: "#1f1f1e",
    });

    expect(persisted.map((entry) => JSON.parse(entry))).toEqual([
      {
        version: 1,
        appearance: "system",
        backgroundColor: "#000000",
        darkBackgroundColor: "#000000",
        lightBackgroundColor: "#ffffff",
      },
      {
        version: 1,
        appearance: "light",
        backgroundColor: "#ffffff",
      },
      {
        version: 1,
        appearance: "dark",
        backgroundColor: "#1f1f1e",
      },
    ]);

    // Returning false or throwing does not break updateChrome and is retried on the next call.
    saveOutcome = "false";
    await expect(
      host.updateChrome({ appearance: "dark", backgroundColor: "#282c34" }),
    ).resolves.toBeUndefined();
    saveOutcome = "throw";
    await expect(
      host.updateChrome({ appearance: "dark", backgroundColor: "#282c34" }),
    ).resolves.toBeUndefined();
    expect(persisted).toHaveLength(3);
    saveOutcome = "ok";
    await host.updateChrome({ appearance: "dark", backgroundColor: "#282c34" });
    expect(JSON.parse(persisted[persisted.length - 1] ?? "")).toEqual({
      version: 1,
      appearance: "dark",
      backgroundColor: "#282c34",
    });
  });
});

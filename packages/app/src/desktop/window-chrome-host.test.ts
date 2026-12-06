import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopWindowBridge, DesktopWindowChromeMode } from "@/desktop/host";
import { desktopWindowChromeHost as defaultWindowChromeHost } from "@/desktop/window-chrome-host.noop";
import {
  createElectronWindowChromeHost,
  type ElectronWindowChromeDeps,
} from "@/desktop/window-chrome-host.web";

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

  it("syncs Electron window state, forwards commands, and strips GPUI-only chrome fields", async () => {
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
      trafficLightOffsetY: -4,
    });
    expect(fake.calls).toEqual([
      { method: "minimize" },
      { method: "toggleMaximize" },
      { method: "close" },
      { method: "setFullscreen", arg: false },
      {
        method: "updateChrome",
        arg: { backgroundColor: "#181B1A", trafficLightOffsetY: -4 },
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
});

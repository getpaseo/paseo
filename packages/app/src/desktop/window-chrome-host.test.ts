import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElectronWindowChromeHost } from "@/desktop/window-chrome-host.web";

interface FakeElectronWindowOptions {
  mode: "native-mac" | "custom-windows" | "custom-linux";
  isFullscreen?: boolean;
  isMaximized?: boolean;
}

function installFakeElectronWindow(options: FakeElectronWindowOptions) {
  let isFullscreen = options.isFullscreen ?? false;
  let isMaximized = options.isMaximized ?? false;
  let resizeHandler: ((event: unknown) => void) | null = null;
  const calls: Array<{ method: string; arg?: unknown }> = [];

  Object.assign(globalThis, {
    window: {
      paseoDesktop: {
        platform: options.mode === "native-mac" ? "darwin" : "linux",
        windowChromeMode: options.mode,
        window: {
          getCurrentWindow: () => ({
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
            updateChrome: async (update: unknown) => {
              calls.push({ method: "updateChrome", arg: update });
            },
            isFullscreen: async () => isFullscreen,
            isMaximized: async () => isMaximized,
            onResized: (handler: (event: unknown) => void) => {
              resizeHandler = handler;
              return () => {
                if (resizeHandler === handler) {
                  resizeHandler = null;
                }
              };
            },
          }),
        },
      },
    },
  });

  return {
    calls,
    hasResizeListener: () => resizeHandler !== null,
    emitResize(next: { isFullscreen?: boolean; isMaximized?: boolean }) {
      if (next.isFullscreen !== undefined) isFullscreen = next.isFullscreen;
      if (next.isMaximized !== undefined) isMaximized = next.isMaximized;
      resizeHandler?.({});
    },
  };
}

async function flushAsyncWork() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("window-chrome-host", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.assign(globalThis, { window: originalWindow });
    }
  });

  it("provides a null-mode no-op host outside desktop runtimes", async () => {
    const host = createElectronWindowChromeHost();
    expect(host.getSnapshot()).toEqual({
      mode: null,
      isFullscreen: false,
      isMaximized: false,
    });
    const listener = vi.fn();
    const unsubscribe = host.subscribe(listener);
    await expect(host.minimize()).resolves.toBeUndefined();
    await expect(host.toggleMaximize()).resolves.toBeUndefined();
    await expect(host.close()).resolves.toBeUndefined();
    await expect(host.setFullscreen(true)).resolves.toBeUndefined();
    await expect(
      host.updateChrome({ backgroundColor: "#181b1a", appearance: "dark" }),
    ).resolves.toBeUndefined();
    unsubscribe();
    expect(listener).not.toHaveBeenCalled();
  });

  it("syncs Electron window state, forwards commands, and strips GPUI-only chrome fields", async () => {
    const fake = installFakeElectronWindow({
      mode: "custom-linux",
      isFullscreen: false,
      isMaximized: false,
    });
    const host = createElectronWindowChromeHost();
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
    const host = createElectronWindowChromeHost();
    expect(host.getSnapshot()).toEqual({
      mode: null,
      isFullscreen: false,
      isMaximized: false,
    });

    const onChange = vi.fn();
    const unsubscribe = host.subscribe(onChange);
    expect(onChange).not.toHaveBeenCalled();

    const fake = installFakeElectronWindow({
      mode: "native-mac",
      isFullscreen: false,
      isMaximized: false,
    });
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

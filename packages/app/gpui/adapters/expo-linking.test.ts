import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { extractExpoPathFromURL } from "expo-router/build/fork/extractPathFromURL";
import { redirectSystemPath } from "../../src/hosts/native-intent";
import { createDesktopLinking } from "./expo-linking-ops";
import gpuiConstants from "./expo-constants";

const GPUI_DIR = path.resolve(import.meta.dirname, "..");

function createFakeLinking(initialURL: Promise<string | null> | string | null = null) {
  const listeners = new Set<(event: { url: string }) => void>();
  let removedCount = 0;

  return {
    listeners,
    get removedCount() {
      return removedCount;
    },
    getInitialURL: async () => initialURL,
    addEventListener: (_type: "url", handler: (event: { url: string }) => void) => {
      listeners.add(handler);
      return {
        remove: () => {
          removedCount += 1;
          listeners.delete(handler);
        },
      };
    },
    emitUrl: (url: string) => {
      for (const listener of listeners) {
        listener({ url });
      }
    },
  };
}

class FakeNativeModule {
  events: Array<{ name: string; payload: unknown }> = [];
  emit(name: string, payload: unknown) {
    this.events.push({ name, payload });
  }
}

describe("GPUI expo-linking adapter", () => {
  test("delivers cold-start initial URL with { url } event shape and clears cleanly", async () => {
    const url = "paseo://h/srv-1/agent/ag-2";
    const fakeLinking = createFakeLinking(url);
    const module = createDesktopLinking({
      linking: fakeLinking,
      NativeModule: FakeNativeModule,
    });

    await vi.waitFor(() => {
      expect(module.getLinkingURL()).toBe(url);
    });
    expect(module.events).toEqual([{ name: "onURLReceived", payload: { url } }]);

    module.clearInitialURL();
    expect(module.getLinkingURL()).toBeNull();
  });

  test("delivers warm URL events and avoids resurrecting a cleared initial URL", async () => {
    let resolveInitial!: (value: string | null) => void;
    const initialPromise = new Promise<string | null>((resolve) => {
      resolveInitial = resolve;
    });
    const fakeLinking = createFakeLinking(initialPromise);
    const module = createDesktopLinking({
      linking: fakeLinking,
      NativeModule: FakeNativeModule,
    });

    module.startObserving();
    // Calling startObserving twice must replace the prior subscription rather than leaking it.
    module.startObserving();
    expect(fakeLinking.listeners.size).toBe(1);
    expect(fakeLinking.removedCount).toBe(1);

    module.clearInitialURL();
    resolveInitial("paseo://h/srv-1/agent/stale");
    await initialPromise;
    await Promise.resolve();
    expect(module.getLinkingURL()).toBeNull();
    expect(module.events).toEqual([]);

    const warmUrl = "paseo://h/srv-1/workspace/ws-9";
    fakeLinking.emitUrl(warmUrl);
    expect(module.events).toEqual([{ name: "onURLReceived", payload: { url: warmUrl } }]);

    module.stopObserving();
    expect(fakeLinking.listeners.size).toBe(0);
    expect(fakeLinking.removedCount).toBe(2);
  });

  test("routes cold-start and warm Paseo deep links cleanly without losing pairing interception", () => {
    const routesSource = readFileSync(path.join(GPUI_DIR, "routes.js"), "utf8");
    const match = routesSource.match(
      /require\.context\(\s*"[^"]+",\s*true,\s*\/(.*)\/([a-z]*)\s*,?\s*\)/,
    );
    expect(match).not.toBeNull();
    const routePattern = new RegExp(match![1], match![2]);

    expect(routePattern.test("./+native-intent.ts")).toBe(true);
    expect(routePattern.test("./+html.tsx")).toBe(false);
    expect(routePattern.test("./hello+api.ts")).toBe(false);
    expect(routePattern.test("./h/[serverId]/agent/[agentId].tsx")).toBe(true);

    expect(extractExpoPathFromURL([], "paseo://h/srv-1/agent/ag-2")).toBe("h/srv-1/agent/ag-2");
    expect(extractExpoPathFromURL([], "paseo://h/srv-1/workspace/ws-2")).toBe(
      "h/srv-1/workspace/ws-2",
    );
    expect(extractExpoPathFromURL([], "paseo://settings")).toBe("settings");
    expect(extractExpoPathFromURL([], "paseo://settings/appearance")).toBe("settings/appearance");
    expect(extractExpoPathFromURL([], "paseo://settings/hosts/srv-1")).toBe("settings/hosts/srv-1");

    expect(redirectSystemPath({ path: "paseo://pair#offer=abc", initial: true })).toBe("/");
    expect(redirectSystemPath({ path: "paseo://pair#offer=abc", initial: false })).toBeNull();
    expect(redirectSystemPath({ path: "tcp://127.0.0.1:6767?invite=abc", initial: true })).toBe(
      "/",
    );
    expect(
      redirectSystemPath({ path: "tcp://127.0.0.1:6767?invite=abc", initial: false }),
    ).toBeNull();
    expect(redirectSystemPath({ path: "paseo://h/srv-1/agent/ag-2", initial: true })).toBe(
      "paseo://h/srv-1/agent/ag-2",
    );
  });

  test("ignores a stale initial URL that resolves after a warm URL event", async () => {
    let resolveInitial!: (value: string | null) => void;
    const initialPromise = new Promise<string | null>((resolve) => {
      resolveInitial = resolve;
    });
    const fakeLinking = createFakeLinking(initialPromise);
    const module = createDesktopLinking({
      linking: fakeLinking,
      NativeModule: FakeNativeModule,
    });

    module.startObserving();
    fakeLinking.emitUrl("paseo://h/srv-1/agent/warm");
    resolveInitial("paseo://h/srv-1/agent/cold-stale");
    await initialPromise;
    await Promise.resolve();

    expect(module.getLinkingURL()).toBeNull();
    expect(module.events).toEqual([
      { name: "onURLReceived", payload: { url: "paseo://h/srv-1/agent/warm" } },
    ]);
    module.stopObserving();
  });

  test("expo-constants adapter exposes paseo scheme from desktop.json for expo-linking", () => {
    expect(gpuiConstants.executionEnvironment).toBe("bare");
    expect(gpuiConstants.linkingUri).toBe("paseo://");
    expect(gpuiConstants.expoConfig).toMatchObject({
      name: "Paseo",
      scheme: "paseo",
    });
  });
});

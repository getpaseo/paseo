import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, Profiler, type ProfilerOnRenderCallback } from "react";
import { View } from "react-native";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_SETTINGS_QUERY_KEY } from "@/hooks/use-settings/storage";
import { DEFAULT_APP_SETTINGS } from "@/hooks/use-settings";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { layoutDelivery } from "@/test/resize";
import { ComposerDock } from "./index.native";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const FRAME_STYLE = { width: 390, height: 600 };
const COMPOSER_STYLES = { short: { height: 80 }, tall: { height: 140 } };

const updates: string[] = [];
const recordUpdates: ProfilerOnRenderCallback = (_id, phase) => {
  if (phase !== "mount") updates.push(phase);
};

describe("ComposerDock on native", () => {
  let host: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;
  beforeEach(() => {
    vi.stubGlobal("React", React);
    updates.length = 0;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_APP_SETTINGS);
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    host.remove();
    vi.unstubAllGlobals();
  });

  function renderDock(options: { fullscreen: boolean; composer: keyof typeof COMPOSER_STYLES }) {
    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <KeyboardShiftProvider>
            <View style={FRAME_STYLE}>
              <Profiler id="dock" onRender={recordUpdates}>
                <ComposerDock fullscreen={options.fullscreen}>
                  <View testID="conversation" />
                  <View testID="composer" style={COMPOSER_STYLES[options.composer]} />
                </ComposerDock>
              </Profiler>
            </View>
          </KeyboardShiftProvider>
        </QueryClientProvider>,
      ),
    );
  }

  const settleLayout = () => act(() => layoutDelivery(host));

  const conversationHeight = () =>
    host.querySelector('[data-testid="composer-dock-content"]')!.getBoundingClientRect().height;

  it("does not re-render when the inline composer is measured", async () => {
    renderDock({ fullscreen: false, composer: "short" });
    await settleLayout();
    const mountedHeight = conversationHeight();
    updates.length = 0;

    // Resized outside React, so only the measurement could render the dock.
    host.querySelector<HTMLElement>('[data-testid="composer"]')!.style.height = "140px";
    await settleLayout();

    expect(conversationHeight()).toBeLessThan(mountedHeight);

    expect(updates).toEqual([]);
  });

  it("keeps the conversation at its inline height while fullscreen", async () => {
    renderDock({ fullscreen: false, composer: "short" });
    await settleLayout();
    renderDock({ fullscreen: false, composer: "tall" });
    await settleLayout();
    const inlineHeight = conversationHeight();

    renderDock({ fullscreen: true, composer: "tall" });
    expect(conversationHeight()).toBe(inlineHeight);
    await settleLayout();
    expect(conversationHeight()).toBe(inlineHeight);

    renderDock({ fullscreen: false, composer: "tall" });
    expect(conversationHeight()).toBe(inlineHeight);
  });
});

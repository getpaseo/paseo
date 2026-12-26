import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, Profiler, type ProfilerOnRenderCallback } from "react";
import { StyleSheet, View } from "react-native";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_SETTINGS_QUERY_KEY } from "@/hooks/use-settings/storage";
import { DEFAULT_APP_SETTINGS } from "@/hooks/use-settings";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { layoutDelivery } from "@/test/resize";
import {
  assertDraftPreservedAcrossCenteredTransitions,
  COMPACT_FRAME_STYLE,
  getProbeCounts,
  resetProbeCounts,
  StatefulSlotProbe,
  WIDE_FRAME_STYLE,
  type DockRenderOptions,
} from "./draft-preservation-suite";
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
    resetProbeCounts();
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

  function renderDock(options: {
    centered?: boolean;
    fullscreen: boolean;
    composer: keyof typeof COMPOSER_STYLES;
  }) {
    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <KeyboardShiftProvider>
            <View style={FRAME_STYLE}>
              <Profiler id="dock" onRender={recordUpdates}>
                <ComposerDock centered={options.centered} fullscreen={options.fullscreen}>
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

  function renderCustomDock(options: DockRenderOptions) {
    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <KeyboardShiftProvider>
            <View style={options.frameStyle}>
              <ComposerDock centered={options.centered} fullscreen={options.fullscreen}>
                {options.content}
                {options.composer}
                {options.overlay}
              </ComposerDock>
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

  it("preserves child identity and draft state when centered flips true and false", async () => {
    await assertDraftPreservedAcrossCenteredTransitions({
      host,
      renderDock: renderCustomDock,
      settleLayout,
    });
  });

  it("lays out centered content above the composer and hides it cleanly in fullscreen", async () => {
    const content = <StatefulSlotProbe testID="setup-probe" size="setup" />;
    const composer = <StatefulSlotProbe testID="composer-probe" size="composer" withDraftInput />;

    renderCustomDock({
      centered: true,
      fullscreen: false,
      frameStyle: WIDE_FRAME_STYLE,
      content,
      composer,
    });
    await settleLayout();

    const setupRect = host.querySelector('[data-testid="setup-probe"]')!.getBoundingClientRect();
    const composerRect = host
      .querySelector('[data-testid="composer-probe"]')!
      .getBoundingClientRect();
    expect(setupRect.height).toBeGreaterThan(0);
    expect(composerRect.height).toBeGreaterThan(0);
    expect(setupRect.bottom).toBeLessThanOrEqual(composerRect.top + 1);

    // Entering fullscreen in centered mode hides setup and preserves mounted instances.
    renderCustomDock({
      centered: true,
      fullscreen: true,
      frameStyle: WIDE_FRAME_STYLE,
      content,
      composer,
    });
    await settleLayout();

    const hiddenSetupRect = host
      .querySelector('[data-testid="setup-probe"]')!
      .getBoundingClientRect();
    const fullscreenViewportRect = host
      .querySelector('[data-testid="composer-viewport"]')!
      .getBoundingClientRect();
    expect(hiddenSetupRect.height).toBe(0);
    expect(fullscreenViewportRect.height).toBe(669);
    expect(getProbeCounts("composer-probe")).toEqual({ mounts: 1, unmounts: 0 });
    expect(getProbeCounts("setup-probe")).toEqual({ mounts: 1, unmounts: 0 });

    // Flipping centered while fullscreen keeps instances mounted.
    renderCustomDock({
      centered: false,
      fullscreen: true,
      frameStyle: COMPACT_FRAME_STYLE,
      content,
      composer,
    });
    await settleLayout();
    expect(getProbeCounts("composer-probe")).toEqual({ mounts: 1, unmounts: 0 });
    expect(getProbeCounts("setup-probe")).toEqual({ mounts: 1, unmounts: 0 });

    // Exiting fullscreen restores setup without remounting.
    renderCustomDock({
      centered: true,
      fullscreen: false,
      frameStyle: WIDE_FRAME_STYLE,
      content,
      composer,
    });
    await settleLayout();
    expect(host.querySelector('[data-testid="setup-probe"]')!.getBoundingClientRect().height).toBe(
      120,
    );
    expect(getProbeCounts("composer-probe")).toEqual({ mounts: 1, unmounts: 0 });
    expect(getProbeCounts("setup-probe")).toEqual({ mounts: 1, unmounts: 0 });
  });

  it("keeps dock overlays stationary outside translated content and composer views", async () => {
    const modes: ReadonlyArray<{ centered: boolean; fullscreen: boolean }> = [
      { centered: true, fullscreen: false },
      { centered: false, fullscreen: false },
      { centered: true, fullscreen: true },
      { centered: false, fullscreen: true },
    ];

    for (const mode of modes) {
      renderCustomDock({
        centered: mode.centered,
        fullscreen: mode.fullscreen,
        frameStyle: mode.centered ? WIDE_FRAME_STYLE : COMPACT_FRAME_STYLE,
        content: <View testID="content-slot" style={COMPOSER_STYLES.short} />,
        composer: <View testID="composer-slot" style={COMPOSER_STYLES.short} />,
        overlay: <View testID="overlay-slot" style={StyleSheet.absoluteFill} />,
      });
      await settleLayout();

      const viewport = host.querySelector<HTMLElement>('[data-testid="composer-viewport"]')!;
      const overlay = host.querySelector<HTMLElement>('[data-testid="overlay-slot"]')!;
      const content = host.querySelector<HTMLElement>('[data-testid="content-slot"]')!;
      const composer = host.querySelector<HTMLElement>('[data-testid="composer-slot"]')!;

      // Overlay must mount directly under the stationary viewport, never inside the translated frame.
      expect(overlay.parentElement).toBe(viewport);

      const overlayRectBefore = overlay.getBoundingClientRect();
      const frame = viewport.firstElementChild as HTMLElement;
      expect(frame).not.toBe(overlay);
      expect(frame.contains(content)).toBe(true);
      expect(frame.contains(composer)).toBe(true);
      expect(frame.contains(overlay)).toBe(false);

      // Simulating keyboard translation on content and composer wrappers must leave the overlay fixed.
      const composerBefore = composer.getBoundingClientRect();
      frame.style.transform = "translateY(-180px)";
      const overlayRectAfter = overlay.getBoundingClientRect();
      const composerAfter = composer.getBoundingClientRect();

      expect(composerAfter.top).toBeCloseTo(composerBefore.top - 180, 1);
      expect(overlayRectAfter.top).toBeCloseTo(overlayRectBefore.top, 1);
      expect(overlayRectAfter.left).toBeCloseTo(overlayRectBefore.left, 1);
      expect(overlayRectAfter.width).toBeCloseTo(overlayRectBefore.width, 1);
      expect(overlayRectAfter.height).toBeCloseTo(overlayRectBefore.height, 1);
      frame.style.transform = "";
    }
  });
});

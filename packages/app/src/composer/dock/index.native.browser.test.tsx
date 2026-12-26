import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, {
  act,
  createContext,
  Profiler,
  useContext,
  useMemo,
  type ComponentProps,
  type ComponentType,
  type ProfilerOnRenderCallback,
} from "react";
import { StyleSheet, View } from "react-native";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_SETTINGS_QUERY_KEY } from "@/hooks/use-settings/storage";
import { DEFAULT_APP_SETTINGS } from "@/hooks/use-settings";
import { KeyboardShiftProvider, type KeyboardTranslateView } from "@/keyboard/shift";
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

const TestKeyboardShiftContext = createContext(0);

/** Test adapter mirroring native KeyboardTranslateView lift from its passed props. */
function TestKeyboardTranslateView({
  children,
  enabled = true,
  bottomClearance = 0,
  keyboardGap = 0,
  style,
  ...props
}: ComponentProps<typeof KeyboardTranslateView>) {
  const shift = useContext(TestKeyboardShiftContext);
  const lift = enabled ? Math.max(0, shift - bottomClearance) + Math.min(keyboardGap, shift) : 0;
  const translatedStyle = useMemo(
    () => (lift > 0 ? { transform: [{ translateY: -lift }] } : undefined),
    [lift],
  );
  const combinedStyle = useMemo(
    () => (translatedStyle ? [style, translatedStyle] : style),
    [style, translatedStyle],
  );
  return (
    <View {...props} style={combinedStyle}>
      {children}
    </View>
  );
}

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

  function renderCustomDock(
    options: DockRenderOptions & {
      keyboardShift?: number;
      TranslateView?: ComponentType<ComponentProps<typeof KeyboardTranslateView>>;
    },
  ) {
    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <KeyboardShiftProvider>
            <TestKeyboardShiftContext.Provider value={options.keyboardShift ?? 0}>
              <View style={options.frameStyle}>
                <ComposerDock
                  centered={options.centered}
                  fullscreen={options.fullscreen}
                  TranslateView={options.TranslateView}
                >
                  {options.content}
                  {options.composer}
                  {options.overlay}
                </ComposerDock>
              </View>
            </TestKeyboardShiftContext.Provider>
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

  it("keeps dock overlays stationary while enabled translation surfaces move", async () => {
    const modes: ReadonlyArray<{
      centered: boolean;
      fullscreen: boolean;
      expectContentMoves: boolean;
      expectComposerMoves: boolean;
    }> = [
      { centered: true, fullscreen: false, expectContentMoves: true, expectComposerMoves: true },
      { centered: false, fullscreen: false, expectContentMoves: true, expectComposerMoves: true },
      { centered: true, fullscreen: true, expectContentMoves: false, expectComposerMoves: false },
      { centered: false, fullscreen: true, expectContentMoves: true, expectComposerMoves: false },
    ];

    const content = <View testID="content-slot" style={COMPOSER_STYLES.short} />;
    const composer = <View testID="composer-slot" style={COMPOSER_STYLES.short} />;
    const overlay = <View testID="overlay-slot" style={StyleSheet.absoluteFill} />;

    for (const mode of modes) {
      const frameStyle = mode.centered ? WIDE_FRAME_STYLE : COMPACT_FRAME_STYLE;
      renderCustomDock({
        centered: mode.centered,
        fullscreen: mode.fullscreen,
        frameStyle,
        content,
        composer,
        overlay,
        keyboardShift: 0,
        TranslateView: TestKeyboardTranslateView,
      });
      await settleLayout();

      const overlayBefore = host
        .querySelector('[data-testid="overlay-slot"]')!
        .getBoundingClientRect();
      const contentBefore = host
        .querySelector('[data-testid="content-slot"]')!
        .getBoundingClientRect();
      const composerBefore = host
        .querySelector('[data-testid="composer-slot"]')!
        .getBoundingClientRect();

      // Open keyboard past centered clearance so both centered and inline enabled slots lift.
      renderCustomDock({
        centered: mode.centered,
        fullscreen: mode.fullscreen,
        frameStyle,
        content,
        composer,
        overlay,
        keyboardShift: 360,
        TranslateView: TestKeyboardTranslateView,
      });
      await settleLayout();

      const overlayAfter = host
        .querySelector('[data-testid="overlay-slot"]')!
        .getBoundingClientRect();
      const contentAfter = host
        .querySelector('[data-testid="content-slot"]')!
        .getBoundingClientRect();
      const composerAfter = host
        .querySelector('[data-testid="composer-slot"]')!
        .getBoundingClientRect();

      if (mode.expectContentMoves) {
        expect(contentAfter.top).toBeLessThan(contentBefore.top - 50);
      } else {
        expect(contentAfter.top).toBeCloseTo(contentBefore.top, 1);
      }

      if (mode.expectComposerMoves) {
        expect(composerAfter.top).toBeLessThan(composerBefore.top - 50);
      } else {
        expect(composerAfter.top).toBeCloseTo(composerBefore.top, 1);
      }

      // In centered mode both surfaces must lift together by the exact same offset.
      if (mode.centered && !mode.fullscreen) {
        expect(contentBefore.top - contentAfter.top).toBeCloseTo(
          composerBefore.top - composerAfter.top,
          1,
        );
      }

      // Overlay must stay completely stationary in every mode.
      expect(overlayAfter.top).toBeCloseTo(overlayBefore.top, 1);
      expect(overlayAfter.left).toBeCloseTo(overlayBefore.left, 1);
      expect(overlayAfter.width).toBeCloseTo(overlayBefore.width, 1);
      expect(overlayAfter.height).toBeCloseTo(overlayBefore.height, 1);
    }
  });
});

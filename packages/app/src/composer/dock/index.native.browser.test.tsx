import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, {
  act,
  Profiler,
  useCallback,
  useEffect,
  useState,
  type ChangeEvent,
  type ProfilerOnRenderCallback,
  type ReactNode,
} from "react";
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
const WIDE_FRAME_STYLE = { width: 950, height: 669 };
const COMPACT_FRAME_STYLE = { width: 466, height: 678 };
const COMPOSER_STYLES = { short: { height: 80 }, tall: { height: 140 } };
const PROBE_STYLES = {
  setup: { height: 120 },
  composer: { height: 96 },
};

const updates: string[] = [];
const recordUpdates: ProfilerOnRenderCallback = (_id, phase) => {
  if (phase !== "mount") updates.push(phase);
};

interface LifecycleCounts {
  mounts: number;
  unmounts: number;
}

const probeCounts = new Map<string, LifecycleCounts>();

function getProbeCounts(testID: string): LifecycleCounts {
  let counts = probeCounts.get(testID);
  if (!counts) {
    counts = { mounts: 0, unmounts: 0 };
    probeCounts.set(testID, counts);
  }
  return counts;
}

function StatefulSlotProbe({
  testID,
  size,
  withDraftInput = false,
}: {
  testID: string;
  size?: keyof typeof PROBE_STYLES;
  withDraftInput?: boolean;
}) {
  const [draft, setDraft] = useState("initial");
  const handleChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
    setDraft(event.target.value);
  }, []);

  useEffect(() => {
    const counts = getProbeCounts(testID);
    counts.mounts += 1;
    return () => {
      counts.unmounts += 1;
    };
  }, [testID]);

  return (
    <View testID={testID} style={size ? PROBE_STYLES[size] : undefined}>
      {withDraftInput ? (
        <textarea data-testid={`${testID}-input`} value={draft} onChange={handleChange} />
      ) : null}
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
    probeCounts.clear();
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

  function renderCustomDock(options: {
    centered: boolean;
    fullscreen: boolean;
    frameStyle?: { width: number; height: number };
    content: ReactNode;
    composer: ReactNode;
    overlay?: ReactNode;
  }) {
    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <KeyboardShiftProvider>
            <View style={options.frameStyle ?? FRAME_STYLE}>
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
    const content = <StatefulSlotProbe testID="setup-probe" size="setup" />;
    const composer = <StatefulSlotProbe testID="composer-probe" size="composer" withDraftInput />;
    const overlay = <StatefulSlotProbe testID="overlay-probe" />;

    renderCustomDock({
      centered: true,
      fullscreen: false,
      frameStyle: WIDE_FRAME_STYLE,
      content,
      composer,
      overlay,
    });
    await settleLayout();

    const inputBefore = host.querySelector<HTMLTextAreaElement>(
      '[data-testid="composer-probe-input"]',
    )!;
    expect(inputBefore).not.toBeNull();
    act(() => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!;
      valueSetter.call(inputBefore, "keep this draft across fold");
      inputBefore.dispatchEvent(new Event("input", { bubbles: true }));
      inputBefore.setSelectionRange(5, 15);
    });
    expect(inputBefore.value).toBe("keep this draft across fold");
    expect(inputBefore.selectionStart).toBe(5);
    expect(inputBefore.selectionEnd).toBe(15);

    // Flip centered true -> false (e.g. folding across the 600pt breakpoint).
    renderCustomDock({
      centered: false,
      fullscreen: false,
      frameStyle: COMPACT_FRAME_STYLE,
      content,
      composer,
      overlay,
    });
    await settleLayout();

    const inputAfterFold = host.querySelector<HTMLTextAreaElement>(
      '[data-testid="composer-probe-input"]',
    )!;
    expect(inputAfterFold).toBe(inputBefore);
    expect(inputAfterFold.value).toBe("keep this draft across fold");
    expect(inputAfterFold.selectionStart).toBe(5);
    expect(inputAfterFold.selectionEnd).toBe(15);
    expect(getProbeCounts("composer-probe")).toEqual({ mounts: 1, unmounts: 0 });
    expect(getProbeCounts("setup-probe")).toEqual({ mounts: 1, unmounts: 0 });
    expect(getProbeCounts("overlay-probe")).toEqual({ mounts: 1, unmounts: 0 });

    // Flip centered false -> true (unfolding back across the 600pt breakpoint).
    renderCustomDock({
      centered: true,
      fullscreen: false,
      frameStyle: WIDE_FRAME_STYLE,
      content,
      composer,
      overlay,
    });
    await settleLayout();

    const inputAfterUnfold = host.querySelector<HTMLTextAreaElement>(
      '[data-testid="composer-probe-input"]',
    )!;
    expect(inputAfterUnfold).toBe(inputBefore);
    expect(inputAfterUnfold.value).toBe("keep this draft across fold");
    expect(inputAfterUnfold.selectionStart).toBe(5);
    expect(inputAfterUnfold.selectionEnd).toBe(15);
    expect(getProbeCounts("composer-probe")).toEqual({ mounts: 1, unmounts: 0 });
    expect(getProbeCounts("setup-probe")).toEqual({ mounts: 1, unmounts: 0 });
    expect(getProbeCounts("overlay-probe")).toEqual({ mounts: 1, unmounts: 0 });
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
});

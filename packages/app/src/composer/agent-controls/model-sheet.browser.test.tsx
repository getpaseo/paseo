import React, { act, useMemo, type ReactNode } from "react";
import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { PortalHost, PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent } from "@testing-library/react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { SheetSearchDock } from "@/components/mobile-model-page";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { KeyboardRoot } from "@/keyboard";
import type { ProviderSelectorProvider } from "@/provider-selection/provider-selection";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { layoutDelivery } from "@/test/resize";
import { isShown } from "@/test/visibility";
import { useAgentControlItems } from "./control-items";
import { composerToolbarGeometry, resolveComposerControlPresentation } from "./layout";
import { CompactModelSheet } from "./model-sheet";
import type { AgentSheetControls } from "./sheet-home";

const SAFE_AREA = {
  frame: { x: 0, y: 0, width: 820, height: 1180 },
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
};
const GESTURE_ROOT_STYLE = { flex: 1 } as const;
const PRESENTATION = resolveComposerControlPresentation("compact");
const GLYPHS = composerToolbarGeometry("touch").glyphs;
const PROVIDERS: ProviderSelectorProvider[] = [
  {
    id: "claude",
    label: "Claude",
    modelSelection: {
      kind: "models",
      rows: [
        {
          favoriteKey: "claude:claude-opus-4",
          provider: "claude",
          providerLabel: "Claude",
          modelId: "claude-opus-4",
          modelLabel: "Opus 4",
        },
        {
          favoriteKey: "claude:claude-sonnet-4",
          provider: "claude",
          providerLabel: "Claude",
          modelId: "claude-sonnet-4",
          modelLabel: "Sonnet 4",
        },
      ],
    },
  },
  {
    id: "codex",
    label: "Codex",
    modelSelection: {
      kind: "models",
      rows: [
        {
          favoriteKey: "codex:gpt-5.4",
          provider: "codex",
          providerLabel: "Codex",
          modelId: "gpt-5.4",
          modelLabel: "GPT-5.4",
        },
      ],
    },
  },
];
const THINKING_OPTIONS = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "max", label: "Extra high" },
] as const;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let queryClient: QueryClient | null = null;

beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  queryClient?.clear();
  root = null;
  container = null;
  queryClient = null;
});

function nextPaint(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

const TOAST = { error: () => {}, info: () => {} } as unknown as ToastApi;
const NOOP = () => {};

function OuterProviders({ client, children }: { client: QueryClient; children: ReactNode }) {
  return (
    <GestureHandlerRootView style={GESTURE_ROOT_STYLE}>
      <QueryClientProvider client={client}>
        <ToastApiProvider api={TOAST}>
          <I18nextProvider i18n={i18n}>
            <SafeAreaProvider initialMetrics={SAFE_AREA}>{children}</SafeAreaProvider>
          </I18nextProvider>
        </ToastApiProvider>
      </QueryClientProvider>
    </GestureHandlerRootView>
  );
}

function mount(node: ReactNode, width = 360) {
  container = document.createElement("div");
  container.style.cssText = `width:${width}px;height:100px;display:flex;flex-direction:column;position:relative;`;
  document.body.appendChild(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  root = createRoot(container);
  act(() => {
    root?.render(
      <OuterProviders client={queryClient!}>
        <ViewportProvider>
          <CoreRegistriesProvider>
            <KeyboardRoot>
              <PortalProvider>
                <BottomSheetModalProvider>
                  {node}
                  <PortalHost name="modal" />
                </BottomSheetModalProvider>
              </PortalProvider>
            </KeyboardRoot>
          </CoreRegistriesProvider>
        </ViewportProvider>
      </OuterProviders>,
    );
  });
}

const MANY_PROVIDERS: ProviderSelectorProvider[] = [
  {
    id: "claude",
    label: "Claude",
    modelSelection: {
      kind: "models",
      rows: Array.from({ length: 24 }, (_, index) => ({
        favoriteKey: `claude:model-${index + 1}`,
        provider: "claude",
        providerLabel: "Claude",
        modelId: `model-${index + 1}`,
        modelLabel: `Claude Match ${index + 1}`,
      })),
    },
  },
];

function FoldedHarness({
  providers = PROVIDERS,
  selectedModel = "claude-opus-4",
  onSelectModel = () => {},
  onSelectThinking = () => {},
  onSelectMode = () => {},
}: {
  providers?: ProviderSelectorProvider[];
  selectedModel?: string;
  onSelectModel?: (provider: string, modelId: string) => void;
  onSelectThinking?: (thinkingId: string) => void;
  onSelectMode?: (modeId: string) => void;
}) {
  const items = useAgentControlItems({
    surface: "sheet",
    presentation: PRESENTATION,
    thinking: {
      options: THINKING_OPTIONS,
      selectedId: "max",
      onSelect: onSelectThinking,
      displayLabel: "Extra high",
    },
    optionControls: {
      controls: [{ type: "toggle", key: "fast_mode", label: "Fast", defaultValue: false }],
      options: { fast_mode: false },
      onSetOption: () => {},
    },
  });
  const controls = useMemo<AgentSheetControls>(
    () => ({
      thinkingItems: items.thinking,
      featureItems: items.features,
      modeControl: {
        provider: "claude",
        providerDefinitions: [],
        selectedModeId: "default",
        modeOptions: [
          { id: "default", label: "Default" },
          { id: "plan", label: "Plan" },
        ],
        onSelectMode,
      },
    }),
    [items.features, items.thinking, onSelectMode],
  );
  return (
    <CompactModelSheet
      targetKey="agent"
      providers={providers}
      selectedProvider="claude"
      selectedModel={selectedModel}
      thinkingLabel="Extra high"
      effortKeys={null}
      onSelect={onSelectModel}
      isLoading={false}
      glyphs={GLYPHS}
      showLabels
      canSwitchProvider
      controls={controls}
      pluginItems={null}
    />
  );
}

function queryTestId(testID: string): HTMLElement | null {
  const found = document.querySelector(`[data-testid="${testID}"]`);
  return found instanceof HTMLElement ? found : null;
}

function requireTestId(testID: string): HTMLElement {
  const found = queryTestId(testID);
  if (!found) throw new Error(`Expected element with data-testid="${testID}"`);
  return found;
}

describe("CompactModelSheet on wide viewports (iPad / narrow desktop split pane)", () => {
  it("opens AgentSettingsDrawer with bounded desktopHeight instead of legacy NarrowPaneModelDialog", async () => {
    await page.viewport(820, 1180);
    const onSelectModel = vi.fn();
    const onSelectThinking = vi.fn();
    mount(<FoldedHarness onSelectModel={onSelectModel} onSelectThinking={onSelectThinking} />);
    await nextPaint();

    const trigger = requireTestId("combined-model-selector");
    act(() => trigger.click());
    await nextPaint();

    const sheet = requireTestId("agent-controls-model-sheet");
    const dialog = sheet.querySelector('[role="dialog"]');
    expect(dialog).toBeInstanceOf(HTMLElement);
    const dialogEl = dialog as HTMLElement;

    // Definite desktopHeight keeps native Yoga from collapsing flex: 1 pages to 0pt.
    expect(dialogEl.style.height).toBe("80%");
    expect(dialogEl.getBoundingClientRect().height).toBeGreaterThan(400);

    // Home renders Agent settings (Model row, Thinking slider, Fast switch, Mode radios) — not "Select model".
    expect(dialogEl.textContent).toContain("Agent settings");
    expect(queryTestId("agent-controls-model-viewport")).toBeNull();

    const modelRow = requireTestId("agent-controls-model");
    const thinkingSlider = requireTestId("agent-controls-thinking");
    const modeCard = requireTestId("mode-control");
    const fastSwitch = dialogEl.querySelector('[role="switch"]');
    expect(fastSwitch).toBeInstanceOf(HTMLElement);

    expect(modelRow.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(thinkingSlider.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(modeCard.getBoundingClientRect().height).toBeGreaterThan(0);
    expect((fastSwitch as HTMLElement).getBoundingClientRect().height).toBeGreaterThan(0);

    // Drill into Model page: search dock auto-focuses on desktop/pointer web (!hasSoftwareKeyboard).
    const modelButton = modelRow.querySelector('[role="button"]');
    expect(modelButton).toBeInstanceOf(HTMLElement);
    act(() => (modelButton as HTMLElement).click());
    await nextPaint();

    const modelPage = requireTestId("mobile-model-page");
    expect(modelPage.getBoundingClientRect().height).toBeGreaterThan(100);
    const searchInput = requireTestId("model-search-all-input") as HTMLInputElement;
    expect(document.activeElement).toBe(searchInput);

    // Typing a search query, stepping with ArrowDown, and pressing Enter selects the active match.
    act(() => {
      fireEvent.change(searchInput, { target: { value: "4" } });
    });
    await nextPaint();
    const results = requireTestId("mobile-model-search-results");
    const rows = Array.from(
      results.querySelectorAll<HTMLElement>('[data-model-browser-row="true"]'),
    );
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows[0].getAttribute("data-active")).toBe("true");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    await nextPaint();
    expect(rows[1].getAttribute("data-active")).toBe("true");

    const secondRowTestId = rows[1].dataset.testid;
    expect(secondRowTestId).toBe("model-row-codex-gpt-5.4");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await nextPaint();
    expect(onSelectModel).toHaveBeenCalledTimes(1);
    expect(onSelectModel).toHaveBeenCalledWith("codex", "gpt-5.4");
    // Picking a model returns to Home.
    expect(queryTestId("agent-controls-model")).not.toBeNull();

    // Re-enter Model page: focusing Back and pressing Enter must not hijack Enter to pick a model.
    const modelButtonAgain = requireTestId("agent-controls-model").querySelector('[role="button"]');
    act(() => (modelButtonAgain as HTMLElement).click());
    await nextPaint();
    expect(queryTestId("mobile-model-page")).not.toBeNull();
    const searchInputAgain = requireTestId("model-search-all-input") as HTMLInputElement;
    act(() => {
      fireEvent.change(searchInputAgain, { target: { value: "4" } });
    });
    await nextPaint();
    const backButton = requireTestId("sheet-header-back");
    act(() => backButton.focus());
    const enterEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      backButton.dispatchEvent(enterEvent);
    });
    await nextPaint();
    expect(enterEvent.defaultPrevented).toBe(false);
    expect(onSelectModel).toHaveBeenCalledTimes(1);

    // Clear search and verify Escape returns to Home, then closes the drawer.
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await nextPaint();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await nextPaint();
    expect(queryTestId("agent-controls-model")).not.toBeNull();

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await nextPaint();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(queryTestId("agent-controls-model-sheet")).toBeNull();
  });

  it("scrolls the search results list to keep the keyboard-active row visible", async () => {
    await page.viewport(820, 640);
    mount(<FoldedHarness providers={MANY_PROVIDERS} selectedModel="model-1" />);
    await nextPaint();

    act(() => requireTestId("combined-model-selector").click());
    await nextPaint();
    const modelButton = requireTestId("agent-controls-model").querySelector('[role="button"]');
    act(() => (modelButton as HTMLElement).click());
    await nextPaint();

    const searchInput = requireTestId("model-search-all-input") as HTMLInputElement;
    act(() => {
      fireEvent.change(searchInput, { target: { value: "Match" } });
    });
    await nextPaint();

    const results = requireTestId("mobile-model-search-results");
    expect(results.scrollHeight).toBeGreaterThan(results.clientHeight);
    expect(results.scrollTop).toBe(0);

    // Step past the visible viewport so FlatList scroll-reveal scrolls down.
    for (let step = 0; step < 18; step += 1) {
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      });
    }
    await nextPaint();
    await nextPaint();

    expect(results.scrollTop).toBeGreaterThan(0);
    const activeRow = results.querySelector<HTMLElement>('[data-active="true"]');
    expect(activeRow).not.toBeNull();
    const listRect = results.getBoundingClientRect();
    const activeRect = activeRow!.getBoundingClientRect();
    expect(activeRect.bottom).toBeLessThanOrEqual(listRect.bottom + 2);
    expect(activeRect.top).toBeGreaterThanOrEqual(listRect.top - 2);
  });

  it("gates SheetSearchDock auto-focus on keyboard capability", async () => {
    await page.viewport(820, 1180);
    mount(
      <SheetSearchDock
        query=""
        searchKey={1}
        onChangeText={NOOP}
        placeholder="Search models"
        testID="dock-default-focus"
      />,
    );
    await nextPaint();
    // On web, hasSoftwareKeyboard is false, so SheetSearchDock auto-focuses.
    expect(document.activeElement).toBe(requireTestId("dock-default-focus"));

    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;

    mount(
      <SheetSearchDock
        query=""
        searchKey={2}
        onChangeText={NOOP}
        placeholder="Search models"
        autoFocus={false}
        testID="dock-touch-no-focus"
      />,
    );
    await nextPaint();
    expect(document.activeElement).not.toBe(requireTestId("dock-touch-no-focus"));
  });
});

function labelledProviders(modelLabel: string): ProviderSelectorProvider[] {
  return [
    {
      id: "claude",
      label: "Claude",
      modelSelection: {
        kind: "models",
        rows: [
          {
            favoriteKey: "claude:claude-opus-4",
            provider: "claude",
            providerLabel: "Claude",
            modelId: "claude-opus-4",
            modelLabel,
          },
        ],
      },
    },
  ];
}

function shownText(testID: string): string | null {
  const element = queryTestId(testID);
  return element && isShown(element) ? element.textContent : null;
}

function shownLabels() {
  return {
    model: shownText("combined-model-selector-model-label"),
    thinking: shownText("combined-model-selector-thinking-label"),
  };
}

function mountTrigger(modelLabel: string, width = 360) {
  act(() => root?.unmount());
  container?.remove();
  queryClient?.clear();
  mount(<FoldedHarness providers={labelledProviders(modelLabel)} />, width);
}

const settleLayout = () => act(() => layoutDelivery(container!));

// Nothing waits here, so these see what is drawn before any layout event is delivered.
describe("folded model trigger before layout events", () => {
  it("draws both labels when they fit", async () => {
    mount(<FoldedHarness providers={labelledProviders("Fits")} />);
    expect(shownLabels()).toEqual({ model: "Fits", thinking: "Extra high" });

    await settleLayout();
    expect(shownLabels()).toEqual({ model: "Fits", thinking: "Extra high" });
  });

  it("draws the model label alone, shortened at a word, when both do not fit", async () => {
    const label = "Reasoning Preview With A Name Much Longer Than The Toolbar Has Room For";
    mount(<FoldedHarness providers={labelledProviders(label)} />);
    const first = shownLabels();
    expect(first.thinking).toBeNull();
    expect(first.model).toMatch(/^Reasoning Preview .*\w…\w/);

    await settleLayout();
    expect(shownLabels()).toEqual(first);
  });

  const FUSION_PAIRINGS = [
    { label: "Fusion (GPT-6.2 Astra High Thinking + Claude Haiku 5.5 Medium)", sidekick: "Haiku" },
    { label: "Fusion (GPT-6.2 Astra High Thinking + Claude Opus 5.5 Medium)", sidekick: "Opus" },
  ] as const;

  async function shownTriggerLabel(modelLabel: string): Promise<string> {
    mountTrigger(modelLabel, 260);
    await settleLayout();
    await expect.poll(() => shownText("combined-model-selector-model-label") ?? "").toContain("…");
    return shownText("combined-model-selector-model-label") ?? "";
  }

  it("keeps the sidekick readable when a long paired model name truncates", async () => {
    const shown: string[] = [];
    for (const pairing of FUSION_PAIRINGS) {
      shown.push(await shownTriggerLabel(pairing.label));
    }
    expect(shown[0]).toContain(FUSION_PAIRINGS[0].sidekick);
    expect(shown[1]).toContain(FUSION_PAIRINGS[1].sidekick);
    expect(shown[0]).not.toBe(shown[1]);
    expect(shown[0]).not.toContain("High Thinking…");
    const label = requireTestId("combined-model-selector-model-label");
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth + 1);
  });
});

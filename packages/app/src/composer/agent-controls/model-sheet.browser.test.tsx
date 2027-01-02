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
import { CommandCenterProvider, useCommandCenterContributions } from "@/command-center/provider";
import { ComposerKeyboardScopeProvider } from "@/composer/keyboard-scope";
import { ComposerInputProvider, type ComposerInput } from "@/composer/session";
import { catalogFixture } from "@/plugins/catalog-fixture";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { pluginRegistry } from "@/plugins/registry";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { providersSnapshotQueryKey } from "@/data/providers-snapshot";
import { createTestIdleAgent } from "@/test/agent";
import { createConnectedHostClient } from "@/test/connected-host";
import { seedSessionHosts } from "@/test/seed-session";
import { createSwitchDriver } from "@/test/workspace-switch";
import { workspaceRef } from "@/workspace/ref";
import { AgentControls, DraftAgentControls } from "./index";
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

function mount(node: ReactNode) {
  container = document.createElement("div");
  container.style.cssText =
    "width:360px;height:100px;display:flex;flex-direction:column;position:relative;";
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
  targetKey = "agent",
  providers = PROVIDERS,
  selectedModel = "claude-opus-4",
  onSelectModel = () => {},
  onSelectThinking = () => {},
  onSelectMode = () => {},
}: {
  targetKey?: string;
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
      targetKey={targetKey}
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
    expect(first.model).toMatch(/^Reasoning Preview .*\w…$/);

    await settleLayout();
    expect(shownLabels()).toEqual(first);
  });
});

function rerender(node: ReactNode) {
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

const DRAFT_PROVIDER_DEFINITIONS = [
  {
    id: "claude",
    label: "Claude",
    defaultModeId: "default",
    modes: [{ id: "default", label: "Default", description: "" }],
  },
  {
    id: "codex",
    label: "Codex",
    defaultModeId: "default",
    modes: [{ id: "default", label: "Default", description: "" }],
  },
] as unknown as Parameters<typeof DraftAgentControls>[0]["providerDefinitions"];
const DRAFT_MODELS = [
  { provider: "claude" as const, id: "claude-sonnet-4-6", label: "Sonnet 4.6", isDefault: true },
];
const DRAFT_MODE_OPTIONS = [{ id: "default", label: "Default", description: "" }];
const DRAFT_THINKING_OPTIONS = [{ id: "high", label: "High" }];
const EMPTY_DRAFT_OPTIONS = {};
const SELECT_PROVIDER_AND_MODEL = () => true;
const PLUGIN_TEST_COMPOSER_INPUT: ComposerInput = {
  locked: false,
  isLocked: () => false,
  isLive: () => true,
  revealed: true,
  isRevealed: () => true,
  isFocused: () => false,
  focus: async () => undefined,
  textSource: {
    getSnapshot: () => "",
    subscribe: () => NOOP,
  },
  setText: NOOP,
  insertText: NOOP,
  attachments: [],
  changeAttachments: NOOP,
};

describe("lazy AgentSettingsDrawer and compact AgentControls", () => {
  afterEach(() => {
    act(() => seedSessionHosts([]));
    useSessionStore.getState().clearSession("srv-compact-controls");
  });

  it("keeps AgentSettingsDrawer unmounted while closed and resets cleanly across target switches", async () => {
    await page.viewport(820, 1180);
    const driver = createSwitchDriver(workspaceRef("srv-draft-lazy", "ws-draft"));
    let secondaryCatalogReads = 0;
    const lazyProbedProviders: ProviderSelectorProvider[] = [
      PROVIDERS[0],
      {
        id: "codex",
        label: "Codex",
        get modelSelection() {
          secondaryCatalogReads += 1;
          return PROVIDERS[1].modelSelection;
        },
      },
    ];
    const renderDraft = (draftId: string) => (
      <driver.Provider>
        <CommandCenterProvider>
          <ComposerKeyboardScopeProvider
            isPaneFocused
            isActiveComposer
            isCommandCenterTarget={false}
          >
            <DraftAgentControls
              showToolbar
              isCompactLayout
              draftId={draftId}
              serverId="srv-draft-lazy"
              providerDefinitions={DRAFT_PROVIDER_DEFINITIONS}
              selectedProvider="claude"
              modeOptions={DRAFT_MODE_OPTIONS}
              selectedMode="default"
              onSelectMode={NOOP}
              models={DRAFT_MODELS}
              selectedModel="claude-sonnet-4-6"
              effectiveModelId="claude-sonnet-4-6"
              onSelectModel={NOOP}
              isModelLoading={false}
              modelSelectorProviders={lazyProbedProviders}
              isAllModelsLoading={false}
              onSelectProviderAndModel={SELECT_PROVIDER_AND_MODEL}
              thinkingOptions={DRAFT_THINKING_OPTIONS}
              selectedThinkingOptionId="high"
              onSelectThinkingOption={NOOP}
              onApplyAgentProfile={NOOP}
              options={EMPTY_DRAFT_OPTIONS}
              onSetOption={NOOP}
              metadata={EMPTY_DRAFT_OPTIONS}
              onSetMetadata={NOOP}
            />
          </ComposerKeyboardScopeProvider>
        </CommandCenterProvider>
      </driver.Provider>
    );

    mount(<driver.Provider>{null}</driver.Provider>);
    await driver.begin();
    rerender(renderDraft("draft-a"));
    await nextPaint();
    // Closed trigger resolves only the selected provider; SheetAgentControlsContent keeps the drawer unmounted.
    expect(secondaryCatalogReads).toBe(0);
    expect(queryTestId("agent-controls-model-sheet")).toBeNull();

    // Switching targets while closed still never mounts the drawer.
    rerender(renderDraft("draft-b"));
    await nextPaint();
    expect(secondaryCatalogReads).toBe(0);

    // Opening mounts AgentSettingsSheetDrawer and evaluates the full catalog.
    act(() => requireTestId("combined-model-selector").click());
    await nextPaint();
    expect(secondaryCatalogReads).toBeGreaterThan(0);
    expect(queryTestId("agent-controls-model-sheet")).not.toBeNull();

    // Switching targetKey while open immediately closes and unmounts the drawer.
    const readsWhileOpen = secondaryCatalogReads;
    rerender(renderDraft("draft-c"));
    await nextPaint();
    expect(queryTestId("agent-controls-model-sheet")).toBeNull();
    expect(secondaryCatalogReads).toBe(readsWhileOpen);
  });

  it("defers AgentControls Command Center registration across compact workspace switches without stale targets", async () => {
    await page.viewport(820, 1180);
    const serverId = "srv-compact-controls";
    const workspace = workspaceRef(serverId, "ws-1");
    const driver = createSwitchDriver(workspace);
    const now = new Date("2026-12-01T12:00:00.000Z");
    const makeAgent = (id: string, model: string): Agent => ({
      ...createTestIdleAgent({
        serverId,
        id,
        workspaceId: workspace.workspaceId,
        title: id,
        cwd: "/repo",
        model,
        runtimeInfo: {
          provider: "claude",
          sessionId: `s-${id}`,
          model,
          modeId: "default",
          thinkingOptionId: "high",
        },
      }),
      availableModes: [
        { id: "default", label: "Default", description: "" },
        { id: "plan", label: "Plan", description: "" },
      ],
      thinkingOptionId: "high",
      options: {},
      controls: [{ type: "toggle", key: "fast_mode", label: "Fast", defaultValue: false }],
    });

    const setAgentModel = vi.fn().mockResolvedValue(undefined);
    const client = createConnectedHostClient({
      serverId,
      features: { providersSnapshot: true },
      answers: { setAgentModel },
    });
    const store = useSessionStore.getState();
    store.initializeSession(serverId, client);
    store.updateSessionServerInfo(serverId, {
      serverId,
      hostname: null,
      version: null,
      features: { providersSnapshot: true },
    });
    store.setAgents(
      serverId,
      new Map([
        ["agent-1", makeAgent("agent-1", "claude-opus-4")],
        ["agent-2", makeAgent("agent-2", "claude-sonnet-4")],
      ]),
    );

    let latestContributions: ReturnType<typeof useCommandCenterContributions>["contributions"] = [];
    function CommandProbe() {
      const { contributions } = useCommandCenterContributions();
      latestContributions = contributions;
      const switchModel = contributions.find((c) => c.id.endsWith(":switch-model"));
      const selectedValue =
        switchModel?.presentation.kind === "action" ? (switchModel.presentation.value ?? "") : "";
      return (
        <span data-testid="cc-agent-controls">
          {contributions
            .map((c) => `${c.id}:${c.id.endsWith(":switch-model") ? selectedValue : ""}`)
            .join(",")}
        </span>
      );
    }

    const renderAgent = (agentId: string) => (
      <driver.Provider>
        <CommandCenterProvider>
          <ComposerKeyboardScopeProvider isPaneFocused isActiveComposer isCommandCenterTarget>
            <AgentControls serverId={serverId} agentId={agentId} showToolbar isCompactLayout />
            <CommandProbe />
          </ComposerKeyboardScopeProvider>
        </CommandCenterProvider>
      </driver.Provider>
    );

    mount(renderAgent("agent-1"));
    act(() => {
      queryClient!.setQueryData(providersSnapshotQueryKey(serverId, "/repo"), {
        entries: [
          {
            provider: "claude",
            label: "Claude",
            enabled: true,
            status: "ready" as const,
            defaultModeId: "default",
            modes: [
              { id: "default", label: "Default" },
              { id: "plan", label: "Plan" },
            ],
            models: [
              {
                id: "claude-opus-4",
                label: "Opus 4",
                isDefault: true,
                thinkingOptions: [
                  { id: "low", label: "Low" },
                  { id: "high", label: "High" },
                ],
                defaultThinkingOptionId: "high",
              },
              {
                id: "claude-sonnet-4",
                label: "Sonnet 4",
                thinkingOptions: [
                  { id: "low", label: "Low" },
                  { id: "high", label: "High" },
                ],
                defaultThinkingOptionId: "high",
              },
            ],
          },
        ],
        generatedAt: now.toISOString(),
        requestId: "req-1",
      });
    });
    await vi.waitFor(() => {
      expect(requireTestId("cc-agent-controls").textContent).toContain(
        `agent:${serverId}:agent-1:switch-model:Opus 4`,
      );
    });
    expect(shownText("combined-model-selector-model-label")).toBe("Opus 4");
    expect(queryTestId("agent-controls-model-sheet")).toBeNull();

    // Start a workspace switch to agent-2: old agent-1 commands unregister immediately,
    // new agent-2 trigger shows immediately, and new agent-2 commands wait for reveal.
    await driver.begin();
    rerender(renderAgent("agent-2"));
    expect(shownText("combined-model-selector-model-label")).toBe("Sonnet 4");
    expect(requireTestId("cc-agent-controls").textContent).toBe("");
    expect(queryTestId("agent-controls-model-sheet")).toBeNull();

    await driver.reveal();
    await vi.waitFor(() => {
      expect(requireTestId("cc-agent-controls").textContent).toContain(
        `agent:${serverId}:agent-2:switch-model:Sonnet 4`,
      );
    });
    const revealedSwitchModel = latestContributions.find((c) => c.id.endsWith(":switch-model"));
    expect(revealedSwitchModel?.sublist?.kind).toBe("items");
    const sublistItems =
      revealedSwitchModel?.sublist?.kind === "items" ? revealedSwitchModel.sublist.items : [];
    const sonnetItem = sublistItems.find((item) => item.id.endsWith(":claude:claude-sonnet-4"));
    const opusItem = sublistItems.find((item) => item.id.endsWith(":claude:claude-opus-4"));
    expect(sonnetItem?.presentation.kind).toBe("choice");
    expect(sonnetItem?.presentation.kind === "choice" && sonnetItem.presentation.selected).toBe(
      true,
    );
    expect(opusItem?.presentation.kind === "choice" && opusItem.presentation.selected).toBe(false);
    await act(async () => {
      await opusItem?.run?.();
    });
    expect(setAgentModel).toHaveBeenCalledWith("agent-2", "claude-opus-4", {
      expectedProvider: "claude",
    });

    // Opening the trigger mounts the lazy sheet host with full controls.
    act(() => requireTestId("combined-model-selector").click());
    await vi.waitFor(() => {
      expect(queryTestId("agent-controls-model-sheet")).not.toBeNull();
    });
    expect(queryTestId("agent-controls-model")).not.toBeNull();
    expect(queryTestId("mode-control")).not.toBeNull();

    // Switching back to agent-1 while open closes and unmounts the sheet cleanly.
    rerender(renderAgent("agent-1"));
    await nextPaint();
    expect(queryTestId("agent-controls-model-sheet")).toBeNull();
    expect(shownText("combined-model-selector-model-label")).toBe("Opus 4");
  });

  it("keeps plugin composer controls accessible in the compact sheet and inline on wide layouts", async () => {
    const serverId = "srv-plugin-composer-controls";
    const pluginId = "plugin-composer-controls-test";
    const driver = createSwitchDriver(workspaceRef(serverId, "ws-plugin"));
    const client = createConnectedHostClient({ serverId });

    pluginExecutionApprovals.setDecision(serverId, pluginId, "approved");
    pluginRegistry.installCatalog(
      serverId,
      [
        catalogFixture({
          id: pluginId,
          requirements: { paseo: ">=0.8.0" },
          clientBundle: `(function(require) {
            const React = require("react");
            const { useComposer } = require("@getpaseo/plugin/client");
            const { Toggle } = require("@getpaseo/plugin/client/ui");
            function Observer() {
              useComposer();
              return null;
            }
            function FlagToggle() {
              const [value, setValue] = React.useState(false);
              return React.createElement(Toggle, {
                title: "Plugin flag",
                icon: "Lock",
                value,
                onValueChange: ({ value: next }) => setValue(next),
              });
            }
            return {
              default: function(pluginClient) {
                pluginClient.addComposerItem({ id: "observer", Component: Observer });
                pluginClient.addComposerItem({ id: "flag", Component: FlagToggle });
                return function() {};
              },
            };
          })`,
        }),
      ],
      { client, audio: { play: async () => 0 } },
    );

    const renderDraft = (isCompactLayout: boolean) => (
      <driver.Provider>
        <CommandCenterProvider>
          <ComposerKeyboardScopeProvider
            isPaneFocused
            isActiveComposer
            isCommandCenterTarget={false}
          >
            <ComposerInputProvider value={PLUGIN_TEST_COMPOSER_INPUT}>
              <DraftAgentControls
                showToolbar
                isCompactLayout={isCompactLayout}
                draftId="draft-plugin"
                serverId={serverId}
                modelSelectorServerId={serverId}
                providerDefinitions={DRAFT_PROVIDER_DEFINITIONS}
                selectedProvider="claude"
                modeOptions={DRAFT_MODE_OPTIONS}
                selectedMode="default"
                onSelectMode={NOOP}
                models={DRAFT_MODELS}
                selectedModel="claude-sonnet-4-6"
                effectiveModelId="claude-sonnet-4-6"
                onSelectModel={NOOP}
                isModelLoading={false}
                modelSelectorProviders={PROVIDERS}
                isAllModelsLoading={false}
                onSelectProviderAndModel={SELECT_PROVIDER_AND_MODEL}
                thinkingOptions={DRAFT_THINKING_OPTIONS}
                selectedThinkingOptionId="high"
                onSelectThinkingOption={NOOP}
                onApplyAgentProfile={NOOP}
                options={EMPTY_DRAFT_OPTIONS}
                onSetOption={NOOP}
                metadata={EMPTY_DRAFT_OPTIONS}
                onSetMetadata={NOOP}
              />
            </ComposerInputProvider>
          </ComposerKeyboardScopeProvider>
        </CommandCenterProvider>
      </driver.Provider>
    );

    try {
      await page.viewport(820, 1180);
      mount(renderDraft(true));
      await nextPaint();
      expect(queryTestId("agent-controls-toolbar")).not.toBeNull();
      expect(queryTestId("plugin-toolbar-items")).toBeNull();

      act(() => requireTestId("combined-model-selector").click());
      await vi.waitFor(() => {
        const sheet = queryTestId("agent-controls-model-sheet");
        expect(sheet).not.toBeNull();
        expect(queryTestId("agent-controls-model")).not.toBeNull();
        expect(queryTestId("mode-control")).not.toBeNull();
        expect(sheet?.querySelector('[role="button"][aria-label^="Plugin flag"]')).not.toBeNull();
      });

      await page.viewport(1280, 800);
      if (container) {
        container.style.width = "900px";
      }
      rerender(renderDraft(false));
      await vi.waitFor(() => {
        const slot = queryTestId("plugin-toolbar-items");
        expect(slot).not.toBeNull();
        const toggle = slot?.querySelector<HTMLElement>(
          '[role="button"][aria-label^="Plugin flag"]',
        );
        expect(toggle).not.toBeNull();
        expect(toggle ? isShown(toggle) : false).toBe(true);
      });
    } finally {
      pluginRegistry.removeHost(serverId);
      pluginExecutionApprovals.clearHost(serverId);
    }
  });
});

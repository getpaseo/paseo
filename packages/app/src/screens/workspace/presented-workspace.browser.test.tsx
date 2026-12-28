import React, {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { PortalHost, PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { within } from "@testing-library/dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Dimensions, Text, View, type LayoutChangeEvent } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import {
  unstable_NormalPriority as NormalPriority,
  unstable_scheduleCallback as scheduleTask,
} from "scheduler";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import { EndPinnedScrollView } from "@/agent-stream/native-end-pin";
import { UserMessage } from "@/components/message";
import { createUserMessageExpansion } from "@/components/user-message/expansion";
import { UserMessageExpansionContext } from "@/components/user-message/expansion-context";
import { TailEllipsisText } from "@/components/ui/tail-ellipsis-text";
import { composerToolbarGeometry } from "@/composer/agent-controls/layout";
import { CompactModelSheet } from "@/composer/agent-controls/model-sheet";
import type { AgentSheetControls } from "@/composer/agent-controls/sheet-home";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { createCoreRegistries } from "@/core-actions";
import { useAgentAttentionClear } from "@/hooks/use-agent-attention-clear";
import { useContainerWidthBelow } from "@/hooks/use-container-width";
import { useGlobalWorkspaceArchiveAction } from "@/hooks/use-global-workspace-archive-action";
import { useKeyedState } from "@/hooks/use-keyed-state";
import { useCombinedMeasuredWidthSelection, useMeasuredWidth } from "@/hooks/use-measured-width";
import { i18n } from "@/i18n/i18next";
import { KeyboardRoot } from "@/keyboard";
import { useWorkspaceExplorerGestureEnabled } from "@/mobile-panels/explorer-open-gesture";
import { createWorkspaceSwitch } from "@/mobile-panels/workspace-switch";
import {
  createMemoryRouteLocationStore,
  RouteLocationProvider,
  useActiveWorkspaceRef,
  useDeferredActiveWorkspaceSelection,
  useIsWorkspaceRoute,
  type MemoryRouteLocationStore,
} from "@/navigation/route-location";
import type { ProviderSelectorProvider } from "@/provider-selection/provider-selection";
import { makeShellIntent } from "@/screens/workspace/explorer-sidebar/testing";
import { coverWorkspace, WorkspaceGate, type WorkspaceGateState } from "@/screens/workspace/gate";
import {
  PresentedWorkspaceProvider,
  useDeckWorkspace,
} from "@/screens/workspace/presented-workspace";
import { ShellLayoutProvider, useTrailingRegionLayout } from "@/shell-layout/provider";
import { useActiveWorkspaceExplorerIntent } from "@/shell-layout/use-active-workspace-explorer-intent";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { createManualAfterPaintScheduler } from "@/test/after-paint";
import { createRecordingSwitchCover } from "@/test/switch-cover";
import {
  expectPassiveEffectsAfterTaskEnd,
  flushScheduler,
  useWorkspaceCommitEvents,
} from "@/test/scheduler-split";
import { seedSessionWorkspaces } from "@/test/seed-session";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { LayoutCommitDeferralProvider } from "@/utils/layout-commit-deferral";
import { WorkspaceProvider } from "@/workspace/context";
import { workspaceRef, type WorkspaceRef } from "@/workspace/ref";
import {
  isWorkspaceArchiveAttemptPending,
  subscribeWorkspaceArchiveAttempts,
} from "@/workspace/workspace-archive";

beforeEach(async () => {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
});

let root: Root;
let host: HTMLDivElement;
let routeStore: MemoryRouteLocationStore;
let latestContainerLayout: ((event: LayoutChangeEvent) => void) | null = null;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  latestContainerLayout = null;
  routeStore = createMemoryRouteLocationStore("/");
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  useSessionStore.setState({ sessions: {} });
});

function layoutEvent(width: number): LayoutChangeEvent {
  return {
    nativeEvent: {
      layout: { width, height: 48, x: 0, y: 0 },
    },
  } as LayoutChangeEvent;
}

const WS_A = workspaceRef("srv", "ws-a");
const WS_B = workspaceRef("srv", "ws-b");
const WS_C = workspaceRef("srv", "ws-c");

/** Commits a navigation: the route store and the route's own screen take it together. */
function renderOnRoute(screen: React.ReactElement<{ routeWorkspace: WorkspaceRef | null }>) {
  const { routeWorkspace } = screen.props;
  routeStore.setPathname(
    routeWorkspace
      ? buildHostWorkspaceRoute(routeWorkspace.serverId, routeWorkspace.workspaceId)
      : "/settings/general",
  );
  root.render(
    <RouteLocationProvider store={routeStore}>
      <PresentedWorkspaceProvider>{screen}</PresentedWorkspaceProvider>
    </RouteLocationProvider>,
  );
}

const LABEL_ROW_STYLE = { width: 90, flexDirection: "row" as const };
const LABEL_TEXT_STYLE = { fontSize: 16, fontFamily: "monospace" };
const FRAME_STYLE = { width: 120 };
const PILL_FIT_STYLE = { width: 60 };
const PILL_OVERFLOW_STYLE = { width: 180 };
const MESSAGE_COLUMN_STYLE = { width: 390 };
const MODEL_BOX_STYLE = { width: 220 };
const GESTURE_ROOT_STYLE = { flex: 1 } as const;
const TEST_SAFE_AREA = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
};
const TEST_GLYPHS = composerToolbarGeometry("touch").glyphs;
const TEST_NOOP = () => {};
const SWITCH_CHAT_SCROLL_STYLE = { width: 390, height: 400 } as const;
const SWITCH_CHAT_ROW_STYLE = { width: 390, height: 120 } as const;
const READY_SWITCH_GATE: WorkspaceGateState = {
  ...coverWorkspace({ routeState: { kind: "ready" }, isHoldingHandoff: false }),
  isPaneRouteFocused: true,
  paneFocusSuspended: false,
  visibleAgentIds: [],
  actions: {
    onRetryHost: TEST_NOOP,
    onManageHost: TEST_NOOP,
    onDismissMissingWorkspace: TEST_NOOP,
    onUnarchiveWorkspace: TEST_NOOP,
    onRetryRecoveryInspection: TEST_NOOP,
  },
};
const TEST_TOAST = {
  show: () => TEST_NOOP,
  copied: TEST_NOOP,
  error: TEST_NOOP,
  info: TEST_NOOP,
} as unknown as Parameters<typeof ToastApiProvider>[0]["api"];
const EMPTY_SHEET_CONTROLS: AgentSheetControls = {
  thinkingItems: [],
  featureItems: [],
  modeControl: null,
};

function ModelSheetOuterProviders({
  client,
  children,
}: {
  client: QueryClient;
  children: React.ReactNode;
}) {
  return (
    <GestureHandlerRootView style={GESTURE_ROOT_STYLE}>
      <QueryClientProvider client={client}>
        <ToastApiProvider api={TEST_TOAST}>
          <I18nextProvider i18n={i18n}>
            <SafeAreaProvider initialMetrics={TEST_SAFE_AREA}>{children}</SafeAreaProvider>
          </I18nextProvider>
        </ToastApiProvider>
      </QueryClientProvider>
    </GestureHandlerRootView>
  );
}

function ModelSheetInnerProviders({ children }: { children: React.ReactNode }) {
  return (
    <ViewportProvider>
      <CoreRegistriesProvider>
        <KeyboardRoot>
          <PortalProvider>
            <BottomSheetModalProvider>
              {children}
              <PortalHost name="modal" />
            </BottomSheetModalProvider>
          </PortalProvider>
        </KeyboardRoot>
      </CoreRegistriesProvider>
    </ViewportProvider>
  );
}

function LeakProbe({
  workspace,
  forceSyncLeak,
  events,
}: {
  workspace: WorkspaceRef;
  forceSyncLeak: boolean;
  events: string[];
}) {
  const [leakedFor, setLeakedFor] = useState<string | null>(null);

  useWorkspaceCommitEvents(events, workspace.workspaceId);
  useLayoutEffect(() => {
    if (forceSyncLeak && workspace.workspaceId === "ws-b" && leakedFor !== workspace.workspaceId) {
      setLeakedFor(workspace.workspaceId);
    }
  }, [events, forceSyncLeak, leakedFor, workspace.workspaceId]);

  return <Text>{`${workspace.workspaceId}:${leakedFor ?? ""}`}</Text>;
}

function DestinationWidgets({ workspace, events }: { workspace: WorkspaceRef; events: string[] }) {
  const isB = workspace.workspaceId === "ws-b";
  const modelLabel = isB ? "Claude Opus 4.6 Extended Thinking" : "opus-4-6";
  const { onLayout } = useContainerWidthBelow(700);
  latestContainerLayout = onLayout;

  const frameRef = useRef<View>(null);
  const pillRef = useRef<View>(null);
  const frame = useMeasuredWidth(frameRef);
  const pill = useMeasuredWidth(pillRef);
  const fits = useCombinedMeasuredWidthSelection(frame, pill, (frameWidth, pillWidth) =>
    frameWidth === null || pillWidth === null ? true : pillWidth <= frameWidth,
  );

  useWorkspaceCommitEvents(events, workspace.workspaceId);

  return (
    <View>
      <View style={LABEL_ROW_STYLE}>
        <TailEllipsisText text={modelLabel} style={LABEL_TEXT_STYLE} testID="model-label" />
      </View>
      <View ref={frameRef} style={FRAME_STYLE}>
        <View
          ref={pillRef}
          style={isB ? PILL_OVERFLOW_STYLE : PILL_FIT_STYLE}
          testID="measured-fit"
          accessibilityLabel={fits ? "fits" : "compact"}
        />
      </View>
    </View>
  );
}

describe("useDeckWorkspace", () => {
  it("keeps passive effects out of the destination commit task and catches sync layout leaks", async () => {
    const events: string[] = [];

    function Harness({
      routeWorkspace,
      forceSyncLeak,
    }: {
      routeWorkspace: WorkspaceRef | null;
      forceSyncLeak: boolean;
    }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      return (
        <LayoutCommitDeferralProvider value={deckWorkspace?.key ?? null}>
          {deckWorkspace ? (
            <LeakProbe workspace={deckWorkspace} forceSyncLeak={forceSyncLeak} events={events} />
          ) : null}
        </LayoutCommitDeferralProvider>
      );
    }

    // 1. Clean switch: passive effects run AFTER the destination commit task yields.
    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_A} forceSyncLeak={false} />);
    });
    await flushScheduler();
    events.length = 0;

    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_B} forceSyncLeak={false} />);
    });
    // Route commit left the deck on WS_A until the split task runs.
    expect(events).toEqual([]);

    await flushScheduler();
    const layoutIdx = events.indexOf("layout:ws-b");
    const taskEndIdx = events.indexOf("task-end:ws-b");
    const unmountIdx = events.indexOf("passive-unmount:ws-a");
    const mountIdx = events.indexOf("passive-mount:ws-b");
    expect(layoutIdx).toBeGreaterThanOrEqual(0);
    expect(taskEndIdx).toBeGreaterThan(layoutIdx);
    expect(unmountIdx).toBeGreaterThan(taskEndIdx);
    expect(mountIdx).toBeGreaterThan(taskEndIdx);

    // 2. Negative control: a synchronous useLayoutEffect setState pulls passive effects into
    // the destination commit task (before the next scheduler turn).
    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_A} forceSyncLeak={false} />);
    });
    await flushScheduler();
    events.length = 0;

    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_B} forceSyncLeak={true} />);
    });
    await flushScheduler();

    const leakTaskEndIdx = events.indexOf("task-end:ws-b");
    const leakUnmountIdx = events.indexOf("passive-unmount:ws-a");
    expect(leakTaskEndIdx).toBeGreaterThanOrEqual(0);
    expect(leakUnmountIdx).toBeGreaterThanOrEqual(0);
    expect(leakUnmountIdx).toBeLessThan(leakTaskEndIdx);
  });

  it("keeps passive effects out of the destination commit task when TailEllipsisText truncates, measured widths change, and onLayout fired unchanged beforehand", async () => {
    const events: string[] = [];

    function Harness({ routeWorkspace }: { routeWorkspace: WorkspaceRef | null }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      return (
        <LayoutCommitDeferralProvider value={deckWorkspace?.key ?? null}>
          {deckWorkspace ? <DestinationWidgets workspace={deckWorkspace} events={events} /> : null}
        </LayoutCommitDeferralProvider>
      );
    }

    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_A} />);
    });
    // Simulate cold-boot onLayout reporting an unchanged threshold bucket before first switch.
    latestContainerLayout?.(layoutEvent(412));
    await flushScheduler();
    events.length = 0;

    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_B} />);
    });
    await flushScheduler();

    const taskEndIdx = events.indexOf("task-end:ws-b");
    const unmountIdx = events.indexOf("passive-unmount:ws-a");
    const mountIdx = events.indexOf("passive-mount:ws-b");
    expect(taskEndIdx).toBeGreaterThanOrEqual(0);
    expect(unmountIdx).toBeGreaterThan(taskEndIdx);
    expect(mountIdx).toBeGreaterThan(taskEndIdx);

    // Deferred layout measurement still settles to the truncated label and compact fit state.
    const labelEl = host.querySelector<HTMLElement>('[data-testid="model-label"]');
    expect(labelEl?.textContent).toContain("…");
    const fitEl = host.querySelector<HTMLElement>('[data-testid="measured-fit"]');
    expect(fitEl?.getAttribute("aria-label")).toBe("compact");
  });

  it("renders Show more and collapsed attachment summary on the very first commit of a workspace switch without leaking passive effects", async () => {
    const events: string[] = [];
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const expansionA = createUserMessageExpansion();
    const expansionB = createUserMessageExpansion();
    const longPrompt = Array.from(
      { length: 28 },
      (_, idx) => `Paragraph ${idx + 1}: Reload plan and orchestrate rules before spawning tasks.`,
    ).join("\n");
    const manyFiles: AgentAttachment[] = Array.from({ length: 6 }, (_, i) => ({
      type: "uploaded_file",
      id: `file-${i}`,
      fileName: `data_cached_2026-12-10T07-30-0${i}.csv`,
      mimeType: "text/csv",
      size: 10,
      path: `/tmp/file-${i}.csv`,
    }));

    let firstCommitHasShowMore: boolean | null = null;
    let firstCommitHasControl: boolean | null = null;
    let firstCommitShortHasShowMore: boolean | null = null;
    let firstCommitHasAttachmentSummary: boolean | null = null;

    function WorkspaceMessages({ workspace }: { workspace: WorkspaceRef }) {
      const isB = workspace.workspaceId === "ws-b";
      const expansion = isB ? expansionB : expansionA;

      useWorkspaceCommitEvents(events, workspace.workspaceId);
      useLayoutEffect(() => {
        if (isB) {
          const longBox = host.querySelector<HTMLElement>('[data-testid="long-msg-box"]');
          const shortBox = host.querySelector<HTMLElement>('[data-testid="short-msg-box"]');
          const attBox = host.querySelector<HTMLElement>('[data-testid="att-msg-box"]');
          firstCommitHasShowMore =
            longBox !== null &&
            within(longBox).queryByRole("button", { name: "Show more" }) !== null;
          firstCommitHasControl =
            longBox !== null &&
            longBox.querySelector('[data-testid="user-message-preview-control"]') !== null;
          firstCommitShortHasShowMore =
            shortBox !== null &&
            within(shortBox).queryByRole("button", { name: "Show more" }) !== null;
          firstCommitHasAttachmentSummary =
            attBox !== null && attBox.querySelector('[data-testid="attachment-summary"]') !== null;
        }
      }, [isB, workspace.workspaceId]);

      return (
        <UserMessageExpansionContext.Provider value={expansion}>
          {isB ? (
            <View style={MESSAGE_COLUMN_STYLE}>
              <View testID="long-msg-box">
                <UserMessage
                  itemId="msg-long-b"
                  serverId="srv"
                  message={longPrompt}
                  timestamp={1000}
                />
              </View>
              <View testID="short-msg-box">
                <UserMessage
                  itemId="msg-short-b"
                  serverId="srv"
                  message="Short prompt"
                  timestamp={2000}
                />
              </View>
              <View testID="att-msg-box">
                <UserMessage
                  itemId="msg-att-b"
                  serverId="srv"
                  message="See attached"
                  attachments={manyFiles}
                  timestamp={3000}
                />
              </View>
            </View>
          ) : (
            <View style={MESSAGE_COLUMN_STYLE}>
              <UserMessage
                itemId="msg-short-a"
                serverId="srv"
                message="Workspace A"
                timestamp={500}
              />
            </View>
          )}
        </UserMessageExpansionContext.Provider>
      );
    }

    function Harness({ routeWorkspace }: { routeWorkspace: WorkspaceRef | null }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      return (
        <ViewportProvider>
          <QueryClientProvider client={queryClient}>
            <ToastApiProvider api={TEST_TOAST}>
              <CoreRegistriesProvider>
                <LayoutCommitDeferralProvider value={deckWorkspace?.key ?? null}>
                  {deckWorkspace ? <WorkspaceMessages workspace={deckWorkspace} /> : null}
                </LayoutCommitDeferralProvider>
              </CoreRegistriesProvider>
            </ToastApiProvider>
          </QueryClientProvider>
        </ViewportProvider>
      );
    }

    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_A} />);
    });
    await flushScheduler();
    events.length = 0;

    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_B} />);
    });
    await flushScheduler();

    // Very first commit must already render "Show more" + collapsed scrim control for long
    // messages, omit it for short messages, and collapse overflowing attachments into the summary.
    expect(firstCommitHasShowMore).toBe(true);
    expect(firstCommitHasControl).toBe(true);
    expect(firstCommitShortHasShowMore).toBe(false);
    expect(firstCommitHasAttachmentSummary).toBe(true);

    // Passive effects must stay out of ws-b's commit task (0 split leaks).
    const taskEndIdx = events.indexOf("task-end:ws-b");
    const unmountIdx = events.indexOf("passive-unmount:ws-a");
    const mountIdx = events.indexOf("passive-mount:ws-b");
    expect(taskEndIdx).toBeGreaterThanOrEqual(0);
    expect(unmountIdx).toBeGreaterThan(taskEndIdx);
    expect(mountIdx).toBeGreaterThan(taskEndIdx);
    queryClient.clear();
  });

  it("renders folded model trigger labels and revisited TailEllipsisText accurately on the first commit without leaking passive effects", async () => {
    const events: string[] = [];
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const providersFor = (modelLabel: string): ProviderSelectorProvider[] => [
      {
        id: "claude",
        label: "Claude",
        modelSelection: {
          kind: "models",
          rows: [
            {
              favoriteKey: "claude:m1",
              provider: "claude",
              providerLabel: "Claude",
              modelId: "m1",
              modelLabel,
            },
          ],
        },
      },
    ];
    const shortProviders = providersFor("Fits");
    const longProviders = providersFor(
      "Reasoning Preview With A Name Much Longer Than The Toolbar Has Room For",
    );

    const firstCommitObservations: Array<{
      ws: string;
      thinkingShown: boolean;
      modelText: string;
    }> = [];

    function ModelTriggerSwitchProbe({ workspace }: { workspace: WorkspaceRef }) {
      const isB = workspace.workspaceId === "ws-b";
      const providers = isB ? longProviders : shortProviders;

      useWorkspaceCommitEvents(events, workspace.workspaceId);
      useLayoutEffect(() => {
        const thinkingEl = host.querySelector<HTMLElement>(
          '[data-testid="combined-model-selector-thinking-label"]',
        );
        const modelEl = host.querySelector<HTMLElement>(
          '[data-testid="combined-model-selector-model-label"]',
        );
        firstCommitObservations.push({
          ws: workspace.workspaceId,
          thinkingShown: thinkingEl !== null,
          modelText: modelEl?.textContent ?? "",
        });
      }, [workspace.workspaceId]);

      return (
        <View style={MODEL_BOX_STYLE}>
          <CompactModelSheet
            targetKey={workspace.key}
            providers={providers}
            selectedProvider="claude"
            selectedModel="m1"
            thinkingLabel="Extra high"
            effortKeys={null}
            onSelect={TEST_NOOP}
            isLoading={false}
            glyphs={TEST_GLYPHS}
            showLabels
            canSwitchProvider
            controls={EMPTY_SHEET_CONTROLS}
            pluginItems={null}
          />
        </View>
      );
    }

    function Harness({ routeWorkspace }: { routeWorkspace: WorkspaceRef | null }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      return (
        <ModelSheetOuterProviders client={queryClient}>
          <ModelSheetInnerProviders>
            <LayoutCommitDeferralProvider value={deckWorkspace?.key ?? null}>
              {deckWorkspace ? <ModelTriggerSwitchProbe workspace={deckWorkspace} /> : null}
            </LayoutCommitDeferralProvider>
          </ModelSheetInnerProviders>
        </ModelSheetOuterProviders>
      );
    }

    // 1. Mount WS_A ("Fits" + "Extra high" -> fits)
    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_A} />);
    });
    await flushScheduler();
    events.length = 0;
    firstCommitObservations.length = 0;

    // 2. Switch WS_A -> WS_B (long model + "Extra high" -> thinking must be hidden on first commit!)
    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_B} />);
    });
    await flushScheduler();

    expect(firstCommitObservations.at(-1)?.ws).toBe("ws-b");
    expect(firstCommitObservations.at(-1)?.thinkingShown).toBe(false);
    expectPassiveEffectsAfterTaskEnd(events, { fromId: "ws-a", toId: "ws-b" });

    // 3. Switch back WS_B -> WS_A ("Fits" + "Extra high" -> thinking must be shown on first commit!)
    events.length = 0;
    firstCommitObservations.length = 0;
    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_A} />);
    });
    await flushScheduler();

    expect(firstCommitObservations.at(-1)?.ws).toBe("ws-a");
    expect(firstCommitObservations.at(-1)?.thinkingShown).toBe(true);
    expectPassiveEffectsAfterTaskEnd(events, { fromId: "ws-b", toId: "ws-a" });

    // 4. Revisit WS_A -> WS_B: TailEllipsisText must already be word-truncated on first commit!
    events.length = 0;
    firstCommitObservations.length = 0;
    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_B} />);
    });
    await flushScheduler();

    expect(firstCommitObservations.at(-1)?.ws).toBe("ws-b");
    expect(firstCommitObservations.at(-1)?.thinkingShown).toBe(false);
    expect(firstCommitObservations.at(-1)?.modelText).toContain("…");
    expectPassiveEffectsAfterTaskEnd(events, { fromId: "ws-a", toId: "ws-b" });
    queryClient.clear();
  });

  it("folds thinking label and uses remembered ellipsis on the very first commit when CompactModelSheet mounts fresh from a terminal workspace", async () => {
    const initialViewportWidth = window.innerWidth;
    const initialViewportHeight = window.innerHeight;
    // Use a real compact phone viewport (distinct from the default desktop viewport used by
    // earlier tests) so the cold frame-width estimate is exercised independently of test order.
    await page.viewport(390, 844);
    await expect.poll(() => Dimensions.get("window").width).toBe(390);
    const events: string[] = [];
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const longProviders: ProviderSelectorProvider[] = [
      {
        id: "claude",
        label: "Claude",
        modelSelection: {
          kind: "models",
          rows: [
            {
              favoriteKey: "claude:fresh-m1",
              provider: "claude",
              providerLabel: "Claude",
              modelId: "fresh-m1",
              modelLabel: "Fresh Mount Model Name Far Longer Than Any Phone Toolbar Frame",
            },
          ],
        },
      },
    ];

    const firstCommitObservations: Array<{
      ws: string;
      thinkingShown: boolean;
      modelText: string;
    }> = [];

    function TerminalOrChatProbe({ workspace }: { workspace: WorkspaceRef }) {
      const isChat = workspace.workspaceId === "ws-b";

      useWorkspaceCommitEvents(events, workspace.workspaceId);
      useLayoutEffect(() => {
        if (isChat) {
          const thinkingEl = host.querySelector<HTMLElement>(
            '[data-testid="combined-model-selector-thinking-label"]',
          );
          const modelEl = host.querySelector<HTMLElement>(
            '[data-testid="combined-model-selector-model-label"]',
          );
          firstCommitObservations.push({
            ws: workspace.workspaceId,
            thinkingShown: thinkingEl !== null,
            modelText: modelEl?.textContent ?? "",
          });
        }
      }, [isChat, workspace.workspaceId]);

      if (!isChat) {
        return <Text testID="terminal-view">Terminal workspace</Text>;
      }
      return (
        <View style={MODEL_BOX_STYLE}>
          <CompactModelSheet
            targetKey={workspace.key}
            providers={longProviders}
            selectedProvider="claude"
            selectedModel="fresh-m1"
            thinkingLabel="Extra high"
            effortKeys={null}
            onSelect={TEST_NOOP}
            isLoading={false}
            glyphs={TEST_GLYPHS}
            showLabels
            canSwitchProvider
            controls={EMPTY_SHEET_CONTROLS}
            pluginItems={null}
          />
        </View>
      );
    }

    function Harness({ routeWorkspace }: { routeWorkspace: WorkspaceRef | null }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      return (
        <ModelSheetOuterProviders client={queryClient}>
          <ModelSheetInnerProviders>
            <LayoutCommitDeferralProvider value={deckWorkspace?.key ?? null}>
              {deckWorkspace ? <TerminalOrChatProbe workspace={deckWorkspace} /> : null}
            </LayoutCommitDeferralProvider>
          </ModelSheetInnerProviders>
        </ModelSheetOuterProviders>
      );
    }

    try {
      // 1. Start on terminal workspace (no CompactModelSheet mounted)
      flushSync(() => {
        renderOnRoute(<Harness routeWorkspace={WS_A} />);
      });
      await flushScheduler();
      events.length = 0;

      // 2. Switch terminal (WS_A) -> chat (WS_B): CompactModelSheet mounts fresh and must fold
      // thinking label on the very first commit using the cold phone frame estimate (no cache).
      flushSync(() => {
        renderOnRoute(<Harness routeWorkspace={WS_B} />);
      });
      await flushScheduler();

      expect(firstCommitObservations.at(-1)?.ws).toBe("ws-b");
      expect(firstCommitObservations.at(-1)?.thinkingShown).toBe(false);
      expectPassiveEffectsAfterTaskEnd(events, { fromId: "ws-a", toId: "ws-b" });

      // 3. Switch back to terminal (unmounts CompactModelSheet), then return to WS_B:
      // fresh mount must reuse remembered frame width and word-boundary ellipsis on Frame 1.
      flushSync(() => {
        renderOnRoute(<Harness routeWorkspace={WS_A} />);
      });
      await flushScheduler();
      events.length = 0;
      firstCommitObservations.length = 0;

      flushSync(() => {
        renderOnRoute(<Harness routeWorkspace={WS_B} />);
      });
      await flushScheduler();

      expect(firstCommitObservations.at(-1)?.ws).toBe("ws-b");
      expect(firstCommitObservations.at(-1)?.thinkingShown).toBe(false);
      expect(firstCommitObservations.at(-1)?.modelText).toContain("…");
      expectPassiveEffectsAfterTaskEnd(events, { fromId: "ws-a", toId: "ws-b" });
    } finally {
      queryClient.clear();
      await page.viewport(initialViewportWidth, initialViewportHeight);
    }
  });

  it("cancels the first pending workspace on double-tap within the split window and jumps straight to the second", async () => {
    const renderedDeckIds: (string | null)[] = [];

    function Harness({ routeWorkspace }: { routeWorkspace: WorkspaceRef | null }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      renderedDeckIds.push(deckWorkspace?.workspaceId ?? null);
      return null;
    }

    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_A} />);
    });
    await flushScheduler();
    renderedDeckIds.length = 0;

    // Rapid double-tap: WS_A -> WS_B, then WS_B -> WS_C before WS_B's task runs.
    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_B} />);
    });
    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_C} />);
    });
    await flushScheduler();

    expect(renderedDeckIds).not.toContain("ws-b");
    expect(renderedDeckIds.at(-1)).toBe("ws-c");
  });

  it("cancels a pending switch when bouncing back to the original workspace within the split window", async () => {
    const renderedDeckIds: (string | null)[] = [];

    function Harness({ routeWorkspace }: { routeWorkspace: WorkspaceRef | null }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      renderedDeckIds.push(deckWorkspace?.workspaceId ?? null);
      return null;
    }

    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_A} />);
    });
    await flushScheduler();
    renderedDeckIds.length = 0;

    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_B} />);
    });
    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_A} />);
    });
    await flushScheduler();

    expect(renderedDeckIds).toEqual(["ws-a", "ws-a"]);
  });

  it("synchronizes immediately when leaving or returning to the workspace route and cancels pending switches on leave", async () => {
    const renderedDeckIds: (string | null)[] = [];

    function Harness({ routeWorkspace }: { routeWorkspace: WorkspaceRef | null }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      renderedDeckIds.push(deckWorkspace?.workspaceId ?? null);
      return null;
    }

    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_A} />);
    });
    await flushScheduler();
    renderedDeckIds.length = 0;

    // Leave route immediately (no stale WS_A after route commit).
    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={null} />);
    });
    expect(renderedDeckIds.at(-1)).toBeNull();

    // Return to route immediately (no empty deck frame on return).
    renderedDeckIds.length = 0;
    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_B} />);
    });
    expect(renderedDeckIds.at(-1)).toBe("ws-b");

    // Start switching WS_B -> WS_C, then leave the route before WS_C's split task fires.
    renderedDeckIds.length = 0;
    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_C} />);
    });
    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={null} />);
    });
    await flushScheduler();

    expect(renderedDeckIds).not.toContain("ws-c");
    expect(renderedDeckIds.at(-1)).toBeNull();
  });

  it("holds an optimistic same-host switch while the route's own screen still names the last workspace", async () => {
    const renderedDeckIds: (string | null)[] = [];

    function Harness({ routeWorkspace }: { routeWorkspace: WorkspaceRef | null }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      renderedDeckIds.push(deckWorkspace?.workspaceId ?? null);
      return null;
    }

    flushSync(() => renderOnRoute(<Harness routeWorkspace={WS_A} />));
    expect(renderedDeckIds).toEqual(["ws-a"]);

    // The route store takes a same-host switch at the press. React Navigation's params, which the
    // screen reads, follow in a later task.
    routeStore.setPathname("/h/srv/workspace/ws-b");
    await flushScheduler();
    expect(renderedDeckIds).toEqual(["ws-a", "ws-b"]);

    flushSync(() => renderOnRoute(<Harness routeWorkspace={WS_B} />));
    await flushScheduler();
    expect(renderedDeckIds).toEqual(["ws-a", "ws-b", "ws-b"]);
  });
});

/** The workspace screen's cost: long enough that the browser can paint before it commits. */
function SlowScreen({ workspaceId }: { workspaceId: string }) {
  useMemo(() => {
    const deadline = performance.now() + 30;
    while (performance.now() < deadline) {
      // Stand in for rendering the destination chat.
    }
    return workspaceId;
  }, [workspaceId]);
  return null;
}

function AppShellFixture({
  isCompact,
  renders,
  children,
}: {
  isCompact: boolean;
  renders: string[];
  children: React.ReactNode;
}) {
  renders.push("shell");
  const isWorkspaceRoute = useIsWorkspaceRoute();
  const explorer = useActiveWorkspaceExplorerIntent({ enabled: isWorkspaceRoute && !isCompact });
  const intent = useMemo(
    () =>
      makeShellIntent({
        trailingWantedOpen: explorer.open,
        trailingPreferredWidth: explorer.preferredWidth,
        trailingMinWidth: explorer.minWidth,
      }),
    [explorer.minWidth, explorer.open, explorer.preferredWidth],
  );
  return (
    <ShellLayoutProvider intent={intent} reconcileOverlayStore={false}>
      {children}
    </ShellLayoutProvider>
  );
}

function RouteLeafFixture({ screens, events }: { screens: string[]; events: string[] }) {
  const workspaceId = useDeckWorkspace(useActiveWorkspaceRef())?.workspaceId ?? null;
  const trailing = useTrailingRegionLayout();
  const dock = trailing.placement === "dock" ? trailing.width : "closed";
  useLayoutEffect(() => {
    screens.push(`${workspaceId} ${dock}`);
  }, [dock, screens, workspaceId]);
  useWorkspaceCommitEvents(events, workspaceId);
  return workspaceId ? <SlowScreen workspaceId={workspaceId} /> : null;
}

describe("the right sidebar on a workspace switch", () => {
  const CLOSED = "/h/srv/workspace/ws-closed";
  const NARROW = "/h/srv/workspace/ws-narrow";
  const WIDE = "/h/srv/workspace/ws-wide";
  const OTHER_HOST = "/h/other/workspace/ws-narrow";
  const queryClient = new QueryClient();
  let initialViewport: { width: number; height: number };
  let initialLayout: ReturnType<typeof useWorkspaceLayoutStore.getState>;

  beforeEach(() => {
    initialViewport = { width: window.innerWidth, height: window.innerHeight };
    initialLayout = useWorkspaceLayoutStore.getState();
  });

  afterEach(async () => {
    useWorkspaceLayoutStore.setState(initialLayout, true);
    await page.viewport(initialViewport.width, initialViewport.height);
  });

  /** Mounts the app's own wiring; `screens` is every chat and dock pair committed since. */
  async function mountShell(initialPathname: string, { isCompact = false } = {}) {
    await page.viewport(1400, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(1400);
    const layout = useWorkspaceLayoutStore.getState();
    layout.hideExplorerSidebar("srv:ws-closed");
    layout.showExplorerSidebar("srv:ws-narrow");
    layout.showExplorerSidebar("srv:ws-wide");
    layout.resizeExplorerSidebar("srv:ws-wide", 480);
    layout.showExplorerSidebar("other:ws-narrow");
    layout.resizeExplorerSidebar("other:ws-narrow", 400);

    const store = createMemoryRouteLocationStore(initialPathname);
    const screens: string[] = [];
    const events: string[] = [];
    const shellRenders: string[] = [];
    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ViewportProvider>
            <RouteLocationProvider store={store}>
              <PresentedWorkspaceProvider>
                <AppShellFixture isCompact={isCompact} renders={shellRenders}>
                  <RouteLeafFixture screens={screens} events={events} />
                </AppShellFixture>
              </PresentedWorkspaceProvider>
            </RouteLocationProvider>
          </ViewportProvider>
        </QueryClientProvider>,
      );
    });
    await flushScheduler();
    const clear = () => {
      screens.length = 0;
      events.length = 0;
      shellRenders.length = 0;
    };
    clear();
    return {
      screens,
      events,
      clear,
      shellRenders,
      press: (pathname: string) => flushSync(() => store.setPathname(pathname)),
    };
  }

  it.each([
    { name: "open to closed", from: NARROW, to: CLOSED, shown: "ws-closed closed" },
    { name: "closed to open", from: CLOSED, to: NARROW, shown: "ws-narrow 320" },
    { name: "one width to another", from: NARROW, to: WIDE, shown: "ws-wide 480" },
    { name: "one host to another", from: NARROW, to: OTHER_HOST, shown: "ws-narrow 400" },
  ])("commits with the destination chat, $name", async ({ from, to, shown }) => {
    const shell = await mountShell(from);
    shell.press(to);
    // The press leaves the outgoing chat and its own sidebar as they were.
    expect(shell.screens).toEqual([]);
    await flushScheduler();
    expect(shell.screens).toEqual([shown]);
  });

  it("keeps passive effects out of the commit that also moves the sidebar", async () => {
    const shell = await mountShell(NARROW);
    shell.press(CLOSED);
    await flushScheduler();
    expectPassiveEffectsAfterTaskEnd(shell.events, { fromId: "ws-narrow", toId: "ws-closed" });
  });

  it("never lays out a workspace that a second press skipped", async () => {
    const shell = await mountShell(NARROW);
    shell.press(CLOSED);
    shell.press(NARROW);
    await flushScheduler();
    expect(shell.screens).toEqual([]);

    shell.press(CLOSED);
    shell.press(WIDE);
    await flushScheduler();
    expect(shell.screens).toEqual(["ws-wide 480"]);
  });

  it("leaves and returns with the chat and sidebar in one commit", async () => {
    const shell = await mountShell(NARROW);
    shell.press("/settings/general");
    expect(shell.screens).toEqual(["null closed"]);
    shell.clear();
    shell.press(WIDE);
    expect(shell.screens).toEqual(["ws-wide 480"]);
    await flushScheduler();
    expect(shell.screens).toEqual(["ws-wide 480"]);

    shell.press("/new");
    shell.clear();
    shell.press(CLOSED);
    expect(shell.screens).toEqual(["ws-closed closed"]);
  });

  it("does not render the shell for a switch on a compact layout", async () => {
    const shell = await mountShell(NARROW, { isCompact: true });
    shell.press(CLOSED);
    await flushScheduler();
    expect(shell.screens).toEqual(["ws-closed closed"]);
    expect(shell.shellRenders).toEqual([]);
    expectPassiveEffectsAfterTaskEnd(shell.events, { fromId: "ws-narrow", toId: "ws-closed" });
  });
});

function makeWorkspace(id: string): WorkspaceDescriptor {
  return {
    id,
    name: id,
    projectId: "prj-1",
    projectDisplayName: "paseo",
    projectRootPath: "/tmp/paseo",
    workspaceDirectory: `/tmp/paseo/${id}`,
    worktreeSlug: id,
    projectKind: "git",
    workspaceKind: "local_checkout",
    status: "done",
    diffStat: null,
    scripts: [],
    createdAt: null,
    lastUserMessageAt: null,
    statusEnteredAt: new Date("2026-12-01T00:00:00.000Z"),
    archivingAt: null,
    background: false,
  };
}

describe("narrowed route-commit subscribers", () => {
  it("avoids synchronous re-renders in explorer gesture gate and deferred chrome observers on live-to-live workspace switch", async () => {
    seedSessionWorkspaces(
      "srv",
      new Map([
        ["ws-a", makeWorkspace("ws-a")],
        ["ws-b", makeWorkspace("ws-b")],
      ]),
    );

    const store = createMemoryRouteLocationStore("/h/srv/workspace/ws-a");
    const committed: string[] = [];
    const onCommit = vi.fn((selection: { workspaceId: string }) => {
      committed.push(selection.workspaceId);
    });
    let gestureRenders = 0;
    let deferredRenders = 0;
    let latestDeferredId: string | null = null;

    function GestureProbe() {
      gestureRenders += 1;
      const enabled = useWorkspaceExplorerGestureEnabled(true);
      return <Text testID="gesture">{String(enabled)}</Text>;
    }

    function DeferredChromeProbe() {
      deferredRenders += 1;
      const selection = useDeferredActiveWorkspaceSelection();
      latestDeferredId = selection?.workspaceId ?? null;
      return <Text testID="deferred">{latestDeferredId ?? "none"}</Text>;
    }

    flushSync(() => {
      root.render(
        <RouteLocationProvider store={store} onCommitActiveWorkspace={onCommit}>
          <GestureProbe />
          <DeferredChromeProbe />
        </RouteLocationProvider>,
      );
    });
    await flushScheduler();

    expect(committed).toEqual(["ws-a"]);
    expect(latestDeferredId).toBe("ws-a");
    gestureRenders = 0;
    deferredRenders = 0;

    // Synchronous route change ws-a -> ws-b:
    // - onCommitActiveWorkspace fires immediately via non-rendering store subscription
    // - explorer gesture stays true with 0 re-renders
    // - deferred chrome does not re-render synchronously inside the route commit
    flushSync(() => {
      store.setPathname("/h/srv/workspace/ws-b");
    });

    expect(committed).toEqual(["ws-a", "ws-b"]);
    expect(gestureRenders).toBe(0);
    expect(deferredRenders).toBe(0);

    // After the NormalPriority task runs, deferred chrome catches up to ws-b.
    await flushScheduler();
    expect(deferredRenders).toBe(1);
    expect(latestDeferredId).toBe("ws-b");
    expect(gestureRenders).toBe(0);
  });

  it("recovers to ws-a when the route bounces back after ws-b queued its deferred state update", async () => {
    const store = createMemoryRouteLocationStore("/h/srv/workspace/ws-a");
    let latestDeferredId: string | null = null;

    function DeferredChromeProbe() {
      const selection = useDeferredActiveWorkspaceSelection();
      latestDeferredId = selection?.workspaceId ?? null;
      return <Text testID="deferred-bounce">{latestDeferredId ?? "none"}</Text>;
    }

    flushSync(() => {
      root.render(
        <RouteLocationProvider store={store}>
          <DeferredChromeProbe />
        </RouteLocationProvider>,
      );
    });
    await flushScheduler();
    expect(latestDeferredId).toBe("ws-a");

    // Switch A -> B so the NormalPriority task schedules `setSelection(B)`, then bounce back
    // B -> A immediately after that task queues `setSelection(B)` and before React renders B.
    store.setPathname("/h/srv/workspace/ws-b");
    scheduleTask(NormalPriority, () => {
      store.setPathname("/h/srv/workspace/ws-a");
    });
    await flushScheduler();

    expect(latestDeferredId).toBe("ws-a");
  });

  it("dispatches the global Archive shortcut against the live route ws-b while deferred selection still reports ws-a", async () => {
    useSessionStore.getState().initializeSession("srv", null, 1);
    seedSessionWorkspaces(
      "srv",
      new Map([
        ["ws-a", makeWorkspace("ws-a")],
        ["ws-b", makeWorkspace("ws-b")],
      ]),
    );
    const store = createMemoryRouteLocationStore("/h/srv/workspace/ws-a");
    const core = createCoreRegistries();
    let latestDeferredId: string | null = null;
    const startedTargets: string[] = [];

    const stopObserving = subscribeWorkspaceArchiveAttempts(() => {
      if (isWorkspaceArchiveAttemptPending({ serverId: "srv", workspaceId: "ws-a" })) {
        startedTargets.push("ws-a");
      }
      if (isWorkspaceArchiveAttemptPending({ serverId: "srv", workspaceId: "ws-b" })) {
        startedTargets.push("ws-b");
      }
    });

    function ArchiveShortcutProbe() {
      const deferred = useDeferredActiveWorkspaceSelection();
      latestDeferredId = deferred?.workspaceId ?? null;
      useGlobalWorkspaceArchiveAction();
      return null;
    }

    try {
      flushSync(() => {
        root.render(
          <ToastApiProvider api={TEST_TOAST}>
            <CoreRegistriesProvider registries={core}>
              <KeyboardRoot>
                <RouteLocationProvider store={store}>
                  <ArchiveShortcutProbe />
                </RouteLocationProvider>
              </KeyboardRoot>
            </CoreRegistriesProvider>
          </ToastApiProvider>,
        );
      });
      await flushScheduler();
      expect(latestDeferredId).toBe("ws-a");

      // Navigate A -> B synchronously; deferred chrome still reports ws-a until its NormalPriority
      // task runs, so dispatching Archive right now must target ws-b (not ws-a).
      store.setPathname("/h/srv/workspace/ws-b");
      expect(latestDeferredId).toBe("ws-a");
      expect(core.actions.dispatch("paseo.workspace.archive")).toBe(true);

      await flushScheduler();
      expect(startedTargets).toContain("ws-b");
      expect(startedTargets).not.toContain("ws-a");
    } finally {
      stopObserving();
    }
  });

  it("does not re-render outgoing chat attention hook when focusWorkspace moves focusRequest to another workspace", async () => {
    let probeRenders = 0;
    const clearAgentAttention = vi.fn(async () => {});
    const fakeClient = { clearAgentAttention } as unknown as Parameters<
      typeof useAgentAttentionClear
    >[0]["client"];
    const onError = vi.fn();

    function OutgoingChatProbe() {
      probeRenders += 1;
      useAgentAttentionClear({
        agentId: "agent-a",
        client: fakeClient,
        isConnected: true,
        isAgentDataReady: true,
        requiresAttention: false,
        attentionReason: null,
        isScreenFocused: true,
        workspaceKey: WS_A.key,
        tabId: "tab-a",
        onError,
      });
      return null;
    }

    useWorkspaceLayoutStore.setState({
      focusRequest: { workspaceKey: WS_A.key, tabId: "tab-a" },
    });

    flushSync(() => {
      root.render(<OutgoingChatProbe />);
    });
    await flushScheduler();
    probeRenders = 0;

    // Switching to WS_B moves focusRequest to WS_B: outgoing WS_A chat must not re-render.
    flushSync(() => {
      useWorkspaceLayoutStore.setState({
        focusRequest: { workspaceKey: WS_B.key, tabId: "tab-b" },
      });
    });

    expect(probeRenders).toBe(0);
    useWorkspaceLayoutStore.setState({ focusRequest: null });
  });

  it("arms native cover uncover in the post-commit microtask without triggering a SyncLane commit or T8 passive-effect split leak", async () => {
    const events: string[] = [];
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const core = createCoreRegistries();
    const afterPaint = createManualAfterPaintScheduler();
    const controller = createWorkspaceSwitch({
      cover: createRecordingSwitchCover(events),
      prepare: () => () => {},
      navigate: () => {},
      afterPaint,
    });
    controller.subscribe(() => {
      if (!controller.getSnapshot()) events.push("switch-ended");
    });

    function SwitchableChatPane({ workspace }: { workspace: WorkspaceRef }) {
      const destination = useSyncExternalStore(
        controller.subscribe,
        () => controller.getOpeningDestination(workspace.serverId, workspace.workspaceId),
        () => controller.getOpeningDestination(workspace.serverId, workspace.workspaceId),
      );
      const [, setIsRevealed] = useKeyedState(workspace.key, false);

      useWorkspaceCommitEvents(events, workspace.workspaceId);

      const handleContentSizeChange = useCallback(() => {
        events.push(`list-ready:${workspace.workspaceId}`);
        setIsRevealed(true);
        destination?.present({ kind: "fallthrough", view: "chat" });
      }, [destination, setIsRevealed, workspace.workspaceId]);

      return (
        <WorkspaceProvider workspace={workspace}>
          <WorkspaceGate gate={READY_SWITCH_GATE} isFocused switchDestination={destination}>
            <EndPinnedScrollView
              key={workspace.key}
              endPinMode="initial"
              style={SWITCH_CHAT_SCROLL_STYLE}
              onContentSizeChange={handleContentSizeChange}
            >
              <View style={SWITCH_CHAT_ROW_STYLE} />
            </EndPinnedScrollView>
          </WorkspaceGate>
        </WorkspaceProvider>
      );
    }

    function Harness({ routeWorkspace }: { routeWorkspace: WorkspaceRef | null }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      return (
        <QueryClientProvider client={queryClient}>
          <CoreRegistriesProvider registries={core}>
            <LayoutCommitDeferralProvider value={deckWorkspace?.key ?? null}>
              {deckWorkspace ? <SwitchableChatPane workspace={deckWorkspace} /> : null}
            </LayoutCommitDeferralProvider>
          </CoreRegistriesProvider>
        </QueryClientProvider>
      );
    }

    host.style.display = "flex";
    host.style.width = "390px";
    host.style.height = "400px";

    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_A} />);
    });
    await flushScheduler();
    events.length = 0;

    controller.begin(WS_B, TEST_NOOP);
    flushSync(() => {
      renderOnRoute(<Harness routeWorkspace={WS_B} />);
    });
    await flushScheduler();

    // T8 invariant: ws-a passive unmount and ws-b passive mount MUST run strictly AFTER task-end:ws-b.
    // If finishIfReady called emit() synchronously inside the microtask, useSyncExternalStore would
    // schedule SyncLane in Commit 1's microtask checkpoint and flush passive effects BEFORE task-end:ws-b.
    expectPassiveEffectsAfterTaskEnd(events, { fromId: "ws-a", toId: "ws-b" });

    // Microtask uncover invariant: native uncover command fires AFTER Commit 1's layout and
    // STRICTLY BEFORE task-end:ws-b (ImmediatePriority macrotask) and passive effects!
    const layoutIdx = events.indexOf("layout:ws-b");
    const uncoverIdx = events.indexOf("lift:1");
    const taskEndIdx = events.indexOf("task-end:ws-b");

    expect(uncoverIdx).toBeGreaterThan(layoutIdx);
    expect(uncoverIdx).toBeLessThan(taskEndIdx);
    expect(events.indexOf("switch-ended")).toBeGreaterThan(uncoverIdx);
    expect(events.filter((event) => event.includes("lift:"))).toEqual(["lift:1"]);
    expect(controller.getSnapshot()).toBeNull();

    queryClient.clear();
  });
});

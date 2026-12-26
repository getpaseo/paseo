import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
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
  unstable_IdlePriority as IdlePriority,
  unstable_ImmediatePriority as ImmediatePriority,
  unstable_LowPriority as LowPriority,
  unstable_NormalPriority as NormalPriority,
  unstable_scheduleCallback as scheduleTask,
} from "scheduler";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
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
import { useCombinedMeasuredWidthSelection, useMeasuredWidth } from "@/hooks/use-measured-width";
import { i18n } from "@/i18n/i18next";
import { KeyboardRoot } from "@/keyboard";
import { useWorkspaceExplorerGestureEnabled } from "@/mobile-panels/explorer-open-gesture";
import {
  createMemoryRouteLocationStore,
  RouteLocationProvider,
  useDeferredActiveWorkspaceSelection,
  type RouteLocationStore,
} from "@/navigation/route-location";
import type { ProviderSelectorProvider } from "@/provider-selection/provider-selection";
import { useDeckWorkspace } from "@/screens/workspace/use-deck-workspace";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import { LayoutCommitDeferralProvider } from "@/utils/layout-commit-deferral";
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
let latestContainerLayout: ((event: LayoutChangeEvent) => void) | null = null;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  latestContainerLayout = null;
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  useSessionStore.setState({ sessions: {} });
});

function waitForSchedulerPriority(priority: number): Promise<void> {
  return new Promise((resolve) => {
    scheduleTask(priority, () => resolve());
  });
}

/**
 * Waits until all `ImmediatePriority`, `UserBlockingPriority`, and `NormalPriority` scheduler
 * tasks (including React's passive-effect flush and any follow-up commits they schedule) have
 * drained, using explicit scheduler priority barriers rather than an arbitrary macrotask count.
 */
async function flushScheduler(): Promise<void> {
  await waitForSchedulerPriority(LowPriority);
  await waitForSchedulerPriority(IdlePriority);
  await waitForSchedulerPriority(LowPriority);
}

function expectPassiveEffectsAfterTaskEnd(
  events: readonly string[],
  { fromId, toId }: { fromId: string; toId: string },
): void {
  const layoutIdx = events.indexOf(`layout:${toId}`);
  const taskEndIdx = events.indexOf(`task-end:${toId}`);
  const unmountIdx = events.indexOf(`passive-unmount:${fromId}`);
  const mountIdx = events.indexOf(`passive-mount:${toId}`);
  expect(layoutIdx).toBeGreaterThanOrEqual(0);
  expect(taskEndIdx).toBeGreaterThan(layoutIdx);
  expect(unmountIdx).toBeGreaterThan(taskEndIdx);
  expect(mountIdx).toBeGreaterThan(taskEndIdx);
}

/**
 * Schedules a marker at `ImmediatePriority` (higher than React's `NormalPriority` passive-effect
 * flush) after crossing scheduler's 5 ms yield slice so the browser finishes the commit macrotask
 * and drains its microtasks before the next scheduler turn.
 *
 * - Clean split: the commit task yields without flushing passive effects, microtasks find no
 *   `SyncLane` work, and this `ImmediatePriority` task runs BEFORE `NormalPriority` passive effects.
 * - Sync layout leak: React's post-commit microtask (`processRootScheduleInMicrotask`) sees the
 *   `SyncLane` update and flushes passive effects synchronously before the next scheduler turn,
 *   so passive effects run BEFORE this marker.
 */
function markCommitTaskEnd(events: string[], label: string): void {
  const yieldDeadline = performance.now() + 6;
  while (performance.now() < yieldDeadline) {
    // Exceed scheduler's 5 ms host-yield interval (matching a real destination commit).
  }
  scheduleTask(ImmediatePriority, () => {
    events.push(label);
  });
}

function layoutEvent(width: number): LayoutChangeEvent {
  return {
    nativeEvent: {
      layout: { width, height: 48, x: 0, y: 0 },
    },
  } as LayoutChangeEvent;
}

const WS_A = workspaceRef("srv", "ws-a");
const WS_A_CLONE: WorkspaceRef = { ...WS_A };
const WS_B = workspaceRef("srv", "ws-b");
const WS_C = workspaceRef("srv", "ws-c");

function createOptimisticRouteStore(initialPathname: string) {
  let pendingWorkspace: WorkspaceRef | null = null;
  const baseStore = createMemoryRouteLocationStore(initialPathname);
  const store: RouteLocationStore = {
    getSnapshot: () => baseStore.getSnapshot(),
    getCurrentLocation: () => baseStore.getCurrentLocation(),
    getCommittedActiveWorkspace: () => baseStore.getCommittedActiveWorkspace(),
    getPendingSameHostWorkspace: () => pendingWorkspace,
    subscribe: (listener) => baseStore.subscribe(listener),
    subscribeCommitted: (listener) => baseStore.subscribeCommitted(listener),
  };
  return {
    store,
    setPending: (next: WorkspaceRef | null) => {
      pendingWorkspace = next;
    },
    setPathname: (pathname: string) => baseStore.setPathname(pathname),
  };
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

  useLayoutEffect(() => {
    events.push(`layout:${workspace.workspaceId}`);
    markCommitTaskEnd(events, `task-end:${workspace.workspaceId}`);
    if (forceSyncLeak && workspace.workspaceId === "ws-b" && leakedFor !== workspace.workspaceId) {
      setLeakedFor(workspace.workspaceId);
    }
  }, [events, forceSyncLeak, leakedFor, workspace.workspaceId]);

  useEffect(() => {
    events.push(`passive-mount:${workspace.workspaceId}`);
    return () => {
      events.push(`passive-unmount:${workspace.workspaceId}`);
    };
  }, [events, workspace.workspaceId]);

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

  useLayoutEffect(() => {
    events.push(`layout:${workspace.workspaceId}`);
    markCommitTaskEnd(events, `task-end:${workspace.workspaceId}`);
  }, [events, workspace.workspaceId]);

  useEffect(() => {
    events.push(`passive-mount:${workspace.workspaceId}`);
    return () => {
      events.push(`passive-unmount:${workspace.workspaceId}`);
    };
  }, [events, workspace.workspaceId]);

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
      root.render(<Harness routeWorkspace={WS_A} forceSyncLeak={false} />);
    });
    await flushScheduler();
    events.length = 0;

    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_B} forceSyncLeak={false} />);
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
      root.render(<Harness routeWorkspace={WS_A} forceSyncLeak={false} />);
    });
    await flushScheduler();
    events.length = 0;

    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_B} forceSyncLeak={true} />);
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
      root.render(<Harness routeWorkspace={WS_A} />);
    });
    // Simulate cold-boot onLayout reporting an unchanged threshold bucket before first switch.
    latestContainerLayout?.(layoutEvent(412));
    await flushScheduler();
    events.length = 0;

    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_B} />);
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

      useLayoutEffect(() => {
        events.push(`layout:${workspace.workspaceId}`);
        markCommitTaskEnd(events, `task-end:${workspace.workspaceId}`);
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

      useEffect(() => {
        events.push(`passive-mount:${workspace.workspaceId}`);
        return () => {
          events.push(`passive-unmount:${workspace.workspaceId}`);
        };
      }, [workspace.workspaceId]);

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
      root.render(<Harness routeWorkspace={WS_A} />);
    });
    await flushScheduler();
    events.length = 0;

    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_B} />);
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

      useLayoutEffect(() => {
        events.push(`layout:${workspace.workspaceId}`);
        markCommitTaskEnd(events, `task-end:${workspace.workspaceId}`);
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

      useEffect(() => {
        events.push(`passive-mount:${workspace.workspaceId}`);
        return () => {
          events.push(`passive-unmount:${workspace.workspaceId}`);
        };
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
      root.render(<Harness routeWorkspace={WS_A} />);
    });
    await flushScheduler();
    events.length = 0;
    firstCommitObservations.length = 0;

    // 2. Switch WS_A -> WS_B (long model + "Extra high" -> thinking must be hidden on first commit!)
    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_B} />);
    });
    await flushScheduler();

    expect(firstCommitObservations.at(-1)?.ws).toBe("ws-b");
    expect(firstCommitObservations.at(-1)?.thinkingShown).toBe(false);
    expectPassiveEffectsAfterTaskEnd(events, { fromId: "ws-a", toId: "ws-b" });

    // 3. Switch back WS_B -> WS_A ("Fits" + "Extra high" -> thinking must be shown on first commit!)
    events.length = 0;
    firstCommitObservations.length = 0;
    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_A} />);
    });
    await flushScheduler();

    expect(firstCommitObservations.at(-1)?.ws).toBe("ws-a");
    expect(firstCommitObservations.at(-1)?.thinkingShown).toBe(true);
    expectPassiveEffectsAfterTaskEnd(events, { fromId: "ws-b", toId: "ws-a" });

    // 4. Revisit WS_A -> WS_B: TailEllipsisText must already be word-truncated on first commit!
    events.length = 0;
    firstCommitObservations.length = 0;
    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_B} />);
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

      useLayoutEffect(() => {
        events.push(`layout:${workspace.workspaceId}`);
        markCommitTaskEnd(events, `task-end:${workspace.workspaceId}`);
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

      useEffect(() => {
        events.push(`passive-mount:${workspace.workspaceId}`);
        return () => {
          events.push(`passive-unmount:${workspace.workspaceId}`);
        };
      }, [workspace.workspaceId]);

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
        root.render(<Harness routeWorkspace={WS_A} />);
      });
      await flushScheduler();
      events.length = 0;

      // 2. Switch terminal (WS_A) -> chat (WS_B): CompactModelSheet mounts fresh and must fold
      // thinking label on the very first commit using the cold phone frame estimate (no cache).
      flushSync(() => {
        root.render(<Harness routeWorkspace={WS_B} />);
      });
      await flushScheduler();

      expect(firstCommitObservations.at(-1)?.ws).toBe("ws-b");
      expect(firstCommitObservations.at(-1)?.thinkingShown).toBe(false);
      expectPassiveEffectsAfterTaskEnd(events, { fromId: "ws-a", toId: "ws-b" });

      // 3. Switch back to terminal (unmounts CompactModelSheet), then return to WS_B:
      // fresh mount must reuse remembered frame width and word-boundary ellipsis on Frame 1.
      flushSync(() => {
        root.render(<Harness routeWorkspace={WS_A} />);
      });
      await flushScheduler();
      events.length = 0;
      firstCommitObservations.length = 0;

      flushSync(() => {
        root.render(<Harness routeWorkspace={WS_B} />);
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
      root.render(<Harness routeWorkspace={WS_A} />);
    });
    await flushScheduler();
    renderedDeckIds.length = 0;

    // Rapid double-tap: WS_A -> WS_B, then WS_B -> WS_C before WS_B's task runs.
    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_B} />);
    });
    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_C} />);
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
      root.render(<Harness routeWorkspace={WS_A} />);
    });
    await flushScheduler();
    renderedDeckIds.length = 0;

    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_B} />);
    });
    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_A} />);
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
      root.render(<Harness routeWorkspace={WS_A} />);
    });
    await flushScheduler();
    renderedDeckIds.length = 0;

    // Leave route immediately (no stale WS_A after route commit).
    flushSync(() => {
      root.render(<Harness routeWorkspace={null} />);
    });
    expect(renderedDeckIds.at(-1)).toBeNull();

    // Return to route immediately (no empty deck frame on return).
    renderedDeckIds.length = 0;
    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_B} />);
    });
    expect(renderedDeckIds.at(-1)).toBe("ws-b");

    // Start switching WS_B -> WS_C, then leave the route before WS_C's split task fires.
    renderedDeckIds.length = 0;
    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_C} />);
    });
    flushSync(() => {
      root.render(<Harness routeWorkspace={null} />);
    });
    await flushScheduler();

    expect(renderedDeckIds).not.toContain("ws-c");
    expect(renderedDeckIds.at(-1)).toBeNull();
  });

  it("updates immediately when given a fresh WorkspaceRef object for the same workspace", async () => {
    const observedRefs: (WorkspaceRef | null)[] = [];

    function Harness({ routeWorkspace }: { routeWorkspace: WorkspaceRef | null }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      observedRefs.push(deckWorkspace);
      return null;
    }

    expect(WS_A_CLONE).not.toBe(WS_A);

    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_A} />);
    });
    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_A_CLONE} />);
    });

    expect(observedRefs.at(-1)).toBe(WS_A_CLONE);
  });

  it("holds an optimistic same-host switch without flipping back when routeWorkspace prop stays stale before deferred REPLACE_PARAMS commits", async () => {
    const renderedDeckIds: (string | null)[] = [];
    const optimistic = createOptimisticRouteStore("/h/srv/workspace/ws-a");

    function Harness({ routeWorkspace }: { routeWorkspace: WorkspaceRef | null }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      renderedDeckIds.push(deckWorkspace?.workspaceId ?? null);
      return null;
    }

    flushSync(() => {
      root.render(
        <RouteLocationProvider store={optimistic.store}>
          <Harness routeWorkspace={WS_A} />
        </RouteLocationProvider>,
      );
    });
    expect(renderedDeckIds).toEqual(["ws-a"]);

    // Case-1 optimistic switch advances routeStore to ws-b while the prop passed to
    // useDeckWorkspace remains ws-a until deferred REPLACE_PARAMS commits (including when
    // React Compiler memoizes useHostWorkspaceRoute on unchanged params).
    optimistic.setPending(WS_B);
    optimistic.setPathname("/h/srv/workspace/ws-b");

    await flushScheduler();
    await flushScheduler();

    // Must land on ws-b once and never bounce back to ws-a.
    expect(renderedDeckIds).toEqual(["ws-a", "ws-b"]);

    // When deferred REPLACE_PARAMS commits and clears the pending override, passing the
    // matching ws-b ref keeps the deck stable with no revert.
    optimistic.setPending(null);
    flushSync(() => {
      root.render(
        <RouteLocationProvider store={optimistic.store}>
          <Harness routeWorkspace={optimistic.store.getSnapshot().activeWorkspaceRef} />
        </RouteLocationProvider>,
      );
    });
    await flushScheduler();

    expect(renderedDeckIds.at(-1)).toBe("ws-b");
    expect(renderedDeckIds.filter((id) => id === "ws-a")).toHaveLength(1);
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
      expect(core.actions.dispatch("paseo/workspace.archive")).toBe(true);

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
});

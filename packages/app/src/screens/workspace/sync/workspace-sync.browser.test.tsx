import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, useLayoutEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToastProvider } from "@/contexts/toast-context";
import { createMemoryRouteLocationStore, RouteLocationProvider } from "@/navigation/route-location";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import {
  PresentedWorkspaceProvider,
  useDeckWorkspace,
} from "@/screens/workspace/presented-workspace";
import { WorkspaceSync, type WorkspaceSyncProps } from "@/screens/workspace/sync";
import type { WorkspaceTerminals } from "@/screens/workspace/terminals/use-workspace-terminals";
import { deriveWorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import {
  useWorkspaceAgentVisibility,
  useWorkspaceLayoutTabs,
} from "@/screens/workspace/workspace-selectors";
import { useSessionStore } from "@/stores/session-store";
import {
  collectAllTabs,
  FOCUSED_PANE_PLACEMENT,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { createTestIdleAgent } from "@/test/agent";
import {
  expectPassiveEffectsAfterTaskEnd,
  flushScheduler,
  useWorkspaceCommitEvents,
} from "@/test/scheduler-split";
import type { ViewedTimelineOwner } from "@/timeline/viewed-timeline-sync";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { LayoutCommitDeferralProvider } from "@/utils/layout-commit-deferral";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef, type WorkspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const WORKSPACE = workspaceRef("srv-sync", "ws-sync");
const AGENT_ID = "agent-1";
const NO_TERMINALS: WorkspaceTerminals = {
  canCreateNow: false,
  hasSettled: false,
  isListed: false,
  listedAt: 0,
  liveTerminalIds: [],
  standaloneTerminalIds: [],
};

const queryClient = new QueryClient();
let root: Root | null = null;
let container: HTMLDivElement | null = null;
/** What timeline sync was last told is on screen, per workspace key. */
let visibleTimelines: Record<string, string[]> = {};
let cancelledPathOpens = 0;
const markdownPathOpener = {
  cancel: () => {
    cancelledPathOpens += 1;
  },
};

/** Records what sync reports as on screen. The other members belong to the timeline views. */
const timelineOwner: ViewedTimelineOwner = {
  replaceVisibleAgentIds: (key, agentIds) => {
    visibleTimelines[key] = agentIds;
  },
  subscribe: () => () => {},
  getAgentTimelineStatus: () => "ready",
  getAgentTimelineError: () => null,
  retryVisibleAgentTimeline: () => {},
  replaceOpenTabAgentIds: () => {},
  setActive: () => {},
  setConnected: () => {},
  recoverGap: () => {},
  dispose: () => {},
  applyTimelineResponse: () => "applied",
  applyStreamEvent: () => {},
  flushStreamAgent: () => {},
};

type Scenario = Pick<
  WorkspaceSyncProps,
  "isFocused" | "isPaneFocused" | "isContentMounted" | "visibleAgentIds"
>;

const FOCUSED: Scenario = {
  isFocused: true,
  isPaneFocused: true,
  isContentMounted: true,
  visibleAgentIds: [AGENT_ID],
};

function Harness(scenario: Scenario) {
  const layoutTabs = useWorkspaceLayoutTabs(WORKSPACE.key);
  const { workspaceLayout, uiTabs } = layoutTabs;
  const agentVisibility = useWorkspaceAgentVisibility(WORKSPACE);
  return (
    <WorkspaceSync
      {...scenario}
      layoutTabs={layoutTabs}
      focusedPane={deriveWorkspacePaneState({
        layout: workspaceLayout,
        tabs: uiTabs,
        paneId: workspaceLayout?.focusedPaneId ?? null,
      })}
      terminals={NO_TERMINALS}
      agentVisibility={agentVisibility}
      agentsHydrated={false}
      branchName={null}
      markdownPathOpener={markdownPathOpener}
    />
  );
}

function mount() {
  const model = createTestWorkspaceScreenModel(WORKSPACE);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const render = (scenario: Scenario) =>
    act(() =>
      root?.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <WorkspaceProvider workspace={WORKSPACE}>
              <WorkspaceScreenModelProvider model={model}>
                <Harness {...scenario} />
              </WorkspaceScreenModelProvider>
            </WorkspaceProvider>
          </ToastProvider>
        </QueryClientProvider>,
      ),
    );
  return { render };
}

function focusedAgentId() {
  return useSessionStore.getState().sessions[WORKSPACE.serverId]?.focusedAgentId ?? null;
}

beforeEach(() => {
  ensurePanelsRegistered();
  visibleTimelines = {};
  cancelledPathOpens = 0;
  document.title = "Another screen";
  const sessions = useSessionStore.getState();
  sessions.initializeSession(WORKSPACE.serverId, null);
  sessions.setViewedTimelineSync(WORKSPACE.serverId, timelineOwner);
  useWorkspaceLayoutStore.setState({ layoutByWorkspace: {} });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  useSessionStore.getState().clearSession(WORKSPACE.serverId);
});

function openAgentTab() {
  useWorkspaceLayoutStore.getState().openTab({
    workspaceKey: WORKSPACE.key,
    target: { kind: "agent", agentId: AGENT_ID },
    intent: "new",
    placement: FOCUSED_PANE_PLACEMENT,
  });
}

describe("WorkspaceSync", () => {
  it("publishes the viewed agent only while the panes are focused", () => {
    openAgentTab();
    const view = mount();
    view.render(FOCUSED);
    expect(focusedAgentId()).toBe(AGENT_ID);
    expect(visibleTimelines[WORKSPACE.key]).toEqual([AGENT_ID]);

    view.render({ ...FOCUSED, isFocused: false, isPaneFocused: false, visibleAgentIds: [] });
    expect(focusedAgentId()).toBeNull();
    expect(visibleTimelines[WORKSPACE.key]).toEqual([]);
  });

  it("waits for a focused workspace's panes to be on screen before publishing its agent", () => {
    openAgentTab();
    const view = mount();
    // A post-unarchive handoff: the route is focused, the panes are mounted hidden.
    view.render({ ...FOCUSED, isPaneFocused: false, visibleAgentIds: [] });
    expect(focusedAgentId()).toBeNull();

    view.render(FOCUSED);
    expect(focusedAgentId()).toBe(AGENT_ID);
  });

  it("titles the window only while focused, and cancels a pending path open on the way out", () => {
    const view = mount();
    view.render({ ...FOCUSED, isFocused: false, isPaneFocused: false });
    expect(document.title).toBe("Another screen");

    view.render(FOCUSED);
    expect(document.title).toBe("Workspace");

    const cancelledWhileFocused = cancelledPathOpens;
    view.render({ ...FOCUSED, isFocused: false, isPaneFocused: false });
    expect(cancelledPathOpens).toBeGreaterThan(cancelledWhileFocused);
  });

  it("releases the viewed timelines when the workspace unmounts", () => {
    openAgentTab();
    const view = mount();
    view.render(FOCUSED);

    act(() => root?.unmount());
    root = null;
    expect(visibleTimelines[WORKSPACE.key]).toEqual([]);
    expect(focusedAgentId()).toBeNull();
  });

  it("defers tab reconciliation during a workspace switch without leaking passive effects while keeping non-switch updates synchronous", async () => {
    const wsA = workspaceRef(WORKSPACE.serverId, "ws-a");
    const wsB = workspaceRef(WORKSPACE.serverId, "ws-b");
    const agentA = createTestIdleAgent({
      serverId: WORKSPACE.serverId,
      id: "agent-a",
      workspaceId: wsA.workspaceId,
      title: "Agent A",
    });
    const agentB = createTestIdleAgent({
      serverId: WORKSPACE.serverId,
      id: "agent-b",
      workspaceId: wsB.workspaceId,
      title: "Agent B",
    });
    useSessionStore.getState().setAgents(
      WORKSPACE.serverId,
      new Map([
        [agentA.id, agentA],
        [agentB.id, agentB],
      ]),
    );
    // Ensure layout store is hydrated and ws-b has no persisted layout yet (first-visit switch).
    await useWorkspaceLayoutStore.persist.rehydrate();
    useWorkspaceLayoutStore.setState({ layoutByWorkspace: {} });

    const models = {
      "ws-a": createTestWorkspaceScreenModel(wsA),
      "ws-b": createTestWorkspaceScreenModel(wsB),
    };
    const events: string[] = [];
    let reconciledSynchronouslyInSwitchLayout: boolean | null = null;

    function LayoutSubscriber({ workspaceKey }: { workspaceKey: string }) {
      const layoutTabs = useWorkspaceLayoutTabs(workspaceKey);
      return <span>{layoutTabs.uiTabs.length}</span>;
    }

    function WorkspaceSyncProbe({ workspace }: { workspace: WorkspaceRef }) {
      const layoutTabs = useWorkspaceLayoutTabs(workspace.key);
      const { workspaceLayout, uiTabs } = layoutTabs;
      const agentVisibility = useWorkspaceAgentVisibility(workspace);

      useWorkspaceCommitEvents(events, workspace.workspaceId);
      useLayoutEffect(() => {
        if (workspace.workspaceId === "ws-b" && reconciledSynchronouslyInSwitchLayout === null) {
          reconciledSynchronouslyInSwitchLayout =
            useWorkspaceLayoutStore.getState().layoutByWorkspace[wsB.key] !== undefined;
        }
      }, [workspace.workspaceId]);

      return (
        <WorkspaceProvider workspace={workspace}>
          <WorkspaceScreenModelProvider model={models[workspace.workspaceId as "ws-a" | "ws-b"]}>
            <WorkspaceSync
              key={workspace.key}
              isFocused
              isPaneFocused
              isContentMounted
              visibleAgentIds={[]}
              layoutTabs={layoutTabs}
              focusedPane={deriveWorkspacePaneState({
                layout: workspaceLayout,
                tabs: uiTabs,
                paneId: workspaceLayout?.focusedPaneId ?? null,
              })}
              terminals={NO_TERMINALS}
              agentVisibility={agentVisibility}
              agentsHydrated
              branchName={null}
              markdownPathOpener={markdownPathOpener}
            />
          </WorkspaceScreenModelProvider>
        </WorkspaceProvider>
      );
    }

    function SplitHarness({ routeWorkspace }: { routeWorkspace: WorkspaceRef }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      return (
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            {/* Matches root shell subscribers (e.g. useActiveWorkspaceExplorerIntent) that follow routeWorkspace ahead of the deferred deck commit. */}
            <LayoutSubscriber workspaceKey={routeWorkspace.key} />
            <LayoutCommitDeferralProvider value={deckWorkspace?.key ?? null}>
              {deckWorkspace ? <WorkspaceSyncProbe workspace={deckWorkspace} /> : null}
            </LayoutCommitDeferralProvider>
          </ToastProvider>
        </QueryClientProvider>
      );
    }

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const routeStore = createMemoryRouteLocationStore("/");
    const renderRoute = (workspace: WorkspaceRef) => {
      flushSync(() => {
        routeStore.setPathname(buildHostWorkspaceRoute(workspace.serverId, workspace.workspaceId));
        root?.render(
          <RouteLocationProvider store={routeStore}>
            <PresentedWorkspaceProvider>
              <SplitHarness routeWorkspace={workspace} />
            </PresentedWorkspaceProvider>
          </RouteLocationProvider>,
        );
      });
    };

    // 1. Mount ws-a and let initial reconciliation settle.
    renderRoute(wsA);
    await flushScheduler();
    events.length = 0;

    // 2. Switch to unreconciled first-visit ws-b: reconciliation must be deferred past Commit 1's
    // layout pass so passive effects do not flush before task-end.
    renderRoute(wsB);
    await flushScheduler();

    expectPassiveEffectsAfterTaskEnd(events, { fromId: "ws-a", toId: "ws-b" });
    expect(reconciledSynchronouslyInSwitchLayout).toBe(false);

    const layoutB = useWorkspaceLayoutStore.getState().layoutByWorkspace[wsB.key];
    expect(layoutB).toBeDefined();
    expect(
      collectAllTabs(layoutB!.root).some(
        (tab) => tab.target.kind === "agent" && tab.target.agentId === "agent-b",
      ),
    ).toBe(true);

    // 3. Non-switch update while staying on ws-b still reconciles synchronously inside useLayoutEffect.
    const agentB2 = createTestIdleAgent({
      serverId: WORKSPACE.serverId,
      id: "agent-b2",
      workspaceId: wsB.workspaceId,
      title: "Agent B2",
    });
    flushSync(() => {
      useSessionStore.getState().setAgents(
        WORKSPACE.serverId,
        new Map([
          [agentA.id, agentA],
          [agentB.id, agentB],
          [agentB2.id, agentB2],
        ]),
      );
    });
    const updatedLayoutB = useWorkspaceLayoutStore.getState().layoutByWorkspace[wsB.key];
    expect(
      collectAllTabs(updatedLayoutB!.root).some(
        (tab) => tab.target.kind === "agent" && tab.target.agentId === "agent-b2",
      ),
    ).toBe(true);
  });

  it("clears stale focused target, viewed timelines, and pending path opens when rebound in place to another workspace", () => {
    const SECOND_WORKSPACE = workspaceRef(WORKSPACE.serverId, "ws-sync-second");
    const SECOND_AGENT_ID = "agent-2";
    openAgentTab();
    useWorkspaceLayoutStore.getState().openTab({
      workspaceKey: SECOND_WORKSPACE.key,
      target: { kind: "agent", agentId: SECOND_AGENT_ID },
      intent: "new",
      placement: FOCUSED_PANE_PLACEMENT,
    });
    const modelA = createTestWorkspaceScreenModel(WORKSPACE);
    const modelB = createTestWorkspaceScreenModel(SECOND_WORKSPACE);

    function DynamicHarness({
      workspace,
      scenario,
    }: {
      workspace: typeof WORKSPACE;
      scenario: Scenario;
    }) {
      const layoutTabs = useWorkspaceLayoutTabs(workspace.key);
      const { workspaceLayout, uiTabs } = layoutTabs;
      const agentVisibility = useWorkspaceAgentVisibility(workspace);
      return (
        <WorkspaceSync
          {...scenario}
          layoutTabs={layoutTabs}
          focusedPane={deriveWorkspacePaneState({
            layout: workspaceLayout,
            tabs: uiTabs,
            paneId: workspaceLayout?.focusedPaneId ?? null,
          })}
          terminals={NO_TERMINALS}
          agentVisibility={agentVisibility}
          agentsHydrated={false}
          branchName={null}
          markdownPathOpener={markdownPathOpener}
        />
      );
    }

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    const renderFor = (workspace: typeof WORKSPACE, model: typeof modelA, scenario: Scenario) =>
      act(() =>
        root?.render(
          <QueryClientProvider client={queryClient}>
            <ToastProvider>
              <WorkspaceProvider workspace={workspace}>
                <WorkspaceScreenModelProvider model={model}>
                  <DynamicHarness workspace={workspace} scenario={scenario} />
                </WorkspaceScreenModelProvider>
              </WorkspaceProvider>
            </ToastProvider>
          </QueryClientProvider>,
        ),
      );

    renderFor(WORKSPACE, modelA, FOCUSED);
    expect(focusedAgentId()).toBe(AGENT_ID);
    expect(visibleTimelines[WORKSPACE.key]).toEqual([AGENT_ID]);

    const cancelsBeforeSwitch = cancelledPathOpens;
    // Switch in place (no key remount) to a gated/unfocused-pane workspace on the same host.
    renderFor(SECOND_WORKSPACE, modelB, {
      isFocused: true,
      isPaneFocused: false,
      isContentMounted: false,
      visibleAgentIds: [],
    });
    expect(visibleTimelines[WORKSPACE.key]).toEqual([]);
    expect(focusedAgentId()).toBeNull();
    expect(cancelledPathOpens).toBeGreaterThan(cancelsBeforeSwitch);

    // Once the destination workspace's panes become active, it publishes its own target.
    renderFor(SECOND_WORKSPACE, modelB, {
      isFocused: true,
      isPaneFocused: true,
      isContentMounted: true,
      visibleAgentIds: [SECOND_AGENT_ID],
    });
    expect(visibleTimelines[SECOND_WORKSPACE.key]).toEqual([SECOND_AGENT_ID]);
    expect(focusedAgentId()).toBe(SECOND_AGENT_ID);
  });
});

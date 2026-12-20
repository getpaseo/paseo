import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToastProvider } from "@/contexts/toast-context";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import { WorkspaceSync, type WorkspaceSyncProps } from "@/screens/workspace/sync";
import type { WorkspaceTerminals } from "@/screens/workspace/terminals/use-workspace-terminals";
import { deriveWorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import {
  useWorkspaceAgentVisibility,
  useWorkspaceLayoutTabs,
} from "@/screens/workspace/workspace-selectors";
import { useSessionStore } from "@/stores/session-store";
import { FOCUSED_PANE_PLACEMENT, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import type { ViewedTimelineOwner } from "@/timeline/viewed-timeline-sync";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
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
  knownTerminalIds: [],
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
      isTerminalCreateActive={false}
      agentVisibility={agentVisibility}
      agentsHydrated={false}
      branchName={null}
      lastMainPaneId={null}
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
});

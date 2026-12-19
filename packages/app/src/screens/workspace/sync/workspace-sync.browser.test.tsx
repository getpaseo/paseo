import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToastProvider } from "@/contexts/toast-context";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import { WorkspaceSync, type WorkspaceSyncProps } from "@/screens/workspace/sync";
import { useWorkspaceTerminals } from "@/screens/workspace/terminals/use-workspace-terminals";
import { deriveWorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import { useSessionStore } from "@/stores/session-store";
import {
  collectAllTabs,
  FOCUSED_PANE_PLACEMENT,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const WORKSPACE = workspaceRef("srv-sync", "ws-sync");
const AGENT_ID = "agent-1";
const NO_SCRIPTS: never[] = [];
const NO_TERMINAL_IDS = new Set<string>();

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

function readFocusedPane() {
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE.key] ?? null;
  return deriveWorkspacePaneState({
    layout,
    tabs: layout ? collectAllTabs(layout.root) : [],
    paneId: layout?.focusedPaneId ?? null,
  });
}

function Harness(scenario: Scenario) {
  const terminals = useWorkspaceTerminals({
    client: null,
    isConnected: false,
    isRouteFocused: scenario.isFocused,
    normalizedServerId: WORKSPACE.serverId,
    normalizedWorkspaceId: WORKSPACE.workspaceId,
    workspaceDirectory: null,
    workspaceScripts: NO_SCRIPTS,
    pendingScriptTerminalIds: NO_TERMINAL_IDS,
  });
  return (
    <WorkspaceSync
      {...scenario}
      focusedPane={readFocusedPane()}
      terminals={terminals}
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
  sessions.setViewedTimelineSync(WORKSPACE.serverId, {
    replaceVisibleAgentIds: (key: string, agentIds: string[]) => {
      visibleTimelines[key] = agentIds;
    },
  } as never);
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

import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { CommandCenterProvider } from "@/command-center/provider";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreActionsProvider } from "@/core-actions";
import { i18n } from "@/i18n/i18next";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { AgentPanelContent, type ConversationSurface } from "@/panels/agent-panel";
import { PaneFocusProvider, PaneProvider } from "@/panels/pane-context";
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import { SheetPaneHostProvider } from "@/screens/workspace/sheet-pane/host";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { connectHostRuntime, createConnectedHostClient } from "@/test/connected-host";
import { testPane } from "@/test/pane";
import { TURN_LIVENESS_IDLE } from "@/timeline/turn-liveness";
import type { ViewedTimelineOwner } from "@/timeline/viewed-timeline-sync";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SERVER_ID = "srv-overlay-scope";
const AGENT_ID = "agent-overlay-scope";
const WORKSPACE = workspaceRef(SERVER_ID, "ws-overlay-scope");
const NOOP = () => {};
const SHEET_PANE_HOST = { isWorkspaceFocused: true };
const AGENT_TARGET = { kind: "agent" as const, agentId: AGENT_ID };
const SURFACE: ConversationSurface = {
  kind: "pane",
  id: "tab-agent-1",
  host: "main",
};
const PANE_FOCUS_VALUE = {
  isWorkspaceFocused: true,
  isPaneFocused: true,
  isInteractive: true,
  focusPane: NOOP,
};

const PENDING_TIMELINE: ViewedTimelineOwner = {
  getAgentTimelineStatus: () => "pending",
  getAgentTimelineError: () => null,
  subscribe: () => NOOP,
  replaceVisibleAgentIds: NOOP,
  replaceOpenTabAgentIds: NOOP,
  retryVisibleAgentTimeline: NOOP,
  setActive: NOOP,
  setConnected: NOOP,
  recoverGap: NOOP,
  dispose: NOOP,
  applyTimelineResponse: () => "discarded",
  applyStreamEvent: NOOP,
  flushStreamAgent: NOOP,
};

function makeAgent(): Agent {
  const now = new Date();
  return {
    serverId: SERVER_ID,
    id: AGENT_ID,
    provider: "claude",
    status: "idle",
    cwd: "/repo/paseo",
    workspaceId: WORKSPACE.workspaceId,
    title: "Cold History Agent",
    turn: TURN_LIVENESS_IDLE,
    model: "claude-opus-4-6",
    runtimeInfo: {
      provider: "claude",
      sessionId: null,
      model: "claude-opus-4-6",
    },
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: null,
    lastActivityAt: now,
    persistence: null,
    parentAgentId: null,
    labels: {},
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
    },
    currentModeId: "default",
    availableModes: [],
    pendingPermissions: [],
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let runtimeStore: HostRuntimeStore | null = null;
let workspaceModel: ReturnType<typeof createTestWorkspaceScreenModel> | null = null;

beforeEach(async () => {
  await page.viewport(1280, 800);
  const client = createConnectedHostClient({
    serverId: SERVER_ID,
    features: { providersSnapshot: true },
    answers: {
      getProvidersSnapshot: () => new Promise(() => {}),
    },
  });
  runtimeStore = await connectHostRuntime({ serverId: SERVER_ID, client });
  workspaceModel = createTestWorkspaceScreenModel(WORKSPACE);

  const store = useSessionStore.getState();
  store.initializeSession(SERVER_ID, client, 1);
  const agent = makeAgent();
  store.setAgents(SERVER_ID, new Map([[agent.id, agent]]));
  store.updateSessionServerInfo(SERVER_ID, {
    serverId: SERVER_ID,
    hostname: "devbox",
    version: "0.22.3",
    features: { providersSnapshot: true },
  });
  store.setViewedTimelineSync(SERVER_ID, PENDING_TIMELINE);
  useSessionStore.setState((state) => ({
    sessions: {
      ...state.sessions,
      [SERVER_ID]: {
        ...state.sessions[SERVER_ID],
        agentHistorySyncGeneration: new Map([[AGENT_ID, 0]]),
      },
    },
  }));

  container = document.createElement("div");
  container.style.width = "800px";
  container.style.height = "600px";
  container.style.display = "flex";
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
  }
  workspaceModel?.dispose();
  workspaceModel = null;
  container?.remove();
  root = null;
  container = null;
  runtimeStore?.syncHosts([]);
  runtimeStore = null;
  useSessionStore.getState().clearSession(SERVER_ID);
});

function AppTestProviders({
  queryClient,
  hostRuntime,
  children,
}: {
  queryClient: QueryClient;
  hostRuntime: HostRuntimeStore;
  children: React.ReactNode;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <HostRuntimeStoreProvider store={hostRuntime}>
        <I18nextProvider i18n={i18n}>
          <CoreActionsProvider>
            <ToastProvider>
              <PortalProvider>{children}</PortalProvider>
            </ToastProvider>
          </CoreActionsProvider>
        </I18nextProvider>
      </HostRuntimeStoreProvider>
    </QueryClientProvider>
  );
}

function WorkspacePaneTestProviders({
  model,
  children,
}: {
  model: ReturnType<typeof createTestWorkspaceScreenModel>;
  children: React.ReactNode;
}) {
  return (
    <KeyboardShiftProvider>
      <ViewportProvider>
        <CommandCenterProvider>
          <WorkspaceProvider workspace={WORKSPACE}>
            <WorkspaceScreenModelProvider model={model}>
              <SheetPaneHostProvider value={SHEET_PANE_HOST}>{children}</SheetPaneHostProvider>
            </WorkspaceScreenModelProvider>
          </WorkspaceProvider>
        </CommandCenterProvider>
      </ViewportProvider>
    </KeyboardShiftProvider>
  );
}

describe("AgentPanel ChatHistoryLoadingOverlay scoping", () => {
  it("keeps the composer uncovered, interactive, and showing the known model while history and provider snapshots are pending", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root?.render(
        <AppTestProviders queryClient={queryClient} hostRuntime={runtimeStore!}>
          <WorkspacePaneTestProviders model={workspaceModel!}>
            <PaneFocusProvider value={PANE_FOCUS_VALUE}>
              <PaneProvider
                {...testPane({
                  workspace: WORKSPACE,
                  tabId: "tab-agent-1",
                  target: AGENT_TARGET,
                })}
              >
                <AgentPanelContent
                  serverId={SERVER_ID}
                  workspace={WORKSPACE}
                  target={AGENT_TARGET}
                  surface={SURFACE}
                  isPaneFocused
                />
              </PaneProvider>
            </PaneFocusProvider>
          </WorkspacePaneTestProviders>
        </AppTestProviders>,
      );
    });

    const overlay = page.getByTestId("agent-history-overlay");
    const composerRoot = page.getByTestId("message-input-root");
    const modelTrigger = page.getByTestId("combined-model-selector");

    await expect.element(overlay).toBeVisible();
    await expect.element(composerRoot).toBeVisible();
    await expect.element(modelTrigger).toHaveTextContent("claude-opus-4-6");

    // The overlay must sit strictly above the composer rather than covering it.
    const overlayRect = overlay.element().getBoundingClientRect();
    const composerRect = composerRoot.element().getBoundingClientRect();
    expect(overlayRect.height).toBeGreaterThan(0);
    expect(composerRect.height).toBeGreaterThan(0);
    expect(overlayRect.bottom).toBeLessThanOrEqual(composerRect.top + 1);

    // Clicking and typing into the composer succeeds while the history overlay is still mounted.
    const textbox = composerRoot.getByRole("textbox");
    await userEvent.click(textbox);
    await userEvent.type(textbox, "Follow-up prompt");
    await expect.element(textbox).toHaveValue("Follow-up prompt");
    await expect.element(overlay).toBeVisible();
  });
});

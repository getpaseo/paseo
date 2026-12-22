/**
 * @vitest-environment jsdom
 */
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommandCenterProvider } from "@/command-center/provider";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreActionsProvider } from "@/core-actions";
import { i18n } from "@/i18n/i18next";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { AgentPanelContent, type ConversationSurface } from "@/panels/agent-panel";
import { PaneFocusProvider, PaneProvider } from "@/panels/pane-context";
import { SheetPaneHostProvider } from "@/screens/workspace/sheet-pane/host";
import { testPane } from "@/test/pane";
import {
  HostRuntimeStoreProvider,
  type HostRuntimeSnapshot,
  type HostRuntimeStore,
} from "@/runtime/host-runtime";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore, type Agent, type SessionState } from "@/stores/session-store";
import { TURN_LIVENESS_IDLE } from "@/timeline/turn-liveness";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (typeof globalThis.ResizeObserver === "undefined") {
  class StubResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.assign(globalThis, { ResizeObserver: StubResizeObserver });
}
if (typeof globalThis.CSS === "undefined") {
  Object.assign(globalThis, { CSS: { highlights: new Map() } });
}

const SERVER_ID = "srv-overlay-scope";
const AGENT_ID = "agent-overlay-scope";
const WORKSPACE = workspaceRef(SERVER_ID, "ws-overlay-scope");
const NOOP_UNSUBSCRIBE = () => {};
const SURFACE: ConversationSurface = {
  kind: "embed",
  id: "embed-agent-1",
  composer: { inputMode: "chat", placeholder: undefined },
  isActive: true,
  claimFocus: NOOP_UNSUBSCRIBE,
};
const PANE_FOCUS_VALUE = {
  isWorkspaceFocused: true,
  isPaneFocused: true,
  isInteractive: true,
  focusPane: NOOP_UNSUBSCRIBE,
};

function createFakeHostRuntimeStore(client: DaemonClient): HostRuntimeStore {
  const snapshot: HostRuntimeSnapshot = {
    serverId: SERVER_ID,
    connectionStatus: "online",
    isConnected: true,
    client,
    lastError: null,
    helloRejection: null,
    activeConnectionId: "conn-1",
    connectionEpoch: 1,
    hasConnectedOnce: true,
  } as unknown as HostRuntimeSnapshot;
  const hosts = [
    {
      serverId: SERVER_ID,
      hostname: "devbox",
      label: "devbox",
      connections: [],
    },
  ];
  return {
    subscribe: () => NOOP_UNSUBSCRIBE,
    subscribeHosts: () => NOOP_UNSUBSCRIBE,
    subscribeConnectionStatus: () => NOOP_UNSUBSCRIBE,
    on: () => NOOP_UNSUBSCRIBE,
    getSnapshot: (id: string) => (id === SERVER_ID ? snapshot : null),
    getHosts: () => hosts,
    getConnectionStatus: (id: string) => (id === SERVER_ID ? "online" : "offline"),
    getConnectionStatusSince: () => 0,
    getLastError: () => null,
    getHelloRejection: () => null,
  } as unknown as HostRuntimeStore;
}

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
let fakeRuntimeStore: HostRuntimeStore | null = null;

beforeEach(() => {
  const fakeClient = {
    getProvidersSnapshot: () => new Promise(() => {}),
    fetchAgentTimeline: () => new Promise(() => {}),
    subscribeAgent: () => NOOP_UNSUBSCRIBE,
    subscribeRawMessages: () => NOOP_UNSUBSCRIBE,
    subscribeConnectionStatus: () => NOOP_UNSUBSCRIBE,
    on: () => NOOP_UNSUBSCRIBE,
  } as unknown as DaemonClient;
  fakeRuntimeStore = createFakeHostRuntimeStore(fakeClient);

  const store = useSessionStore.getState();
  store.initializeSession(SERVER_ID, fakeClient, 1);
  const agent = makeAgent();
  store.setAgents(SERVER_ID, new Map([[agent.id, agent]]));
  useSessionStore.setState((state) => ({
    sessions: {
      ...state.sessions,
      [SERVER_ID]: {
        ...state.sessions[SERVER_ID],
        agentHistorySyncGeneration: new Map([[AGENT_ID, 0]]),
        viewedTimelineSync: {
          replaceVisibleAgentIds: () => {},
          subscribe: () => NOOP_UNSUBSCRIBE,
          getAgentTimelineStatus: () => "pending",
          getAgentTimelineError: () => null,
          retryVisibleAgentTimeline: () => {},
        } as unknown as SessionState["viewedTimelineSync"],
        serverInfo: {
          serverId: SERVER_ID,
          hostname: "devbox",
          version: "0.22.3",
          capabilities: {
            supportedProviders: ["claude"],
          },
          features: {
            providersSnapshot: true,
          },
        },
      },
    },
  }));

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
  }
  container?.remove();
  root = null;
  container = null;
  fakeRuntimeStore = null;
  useSessionStore.setState((state) => {
    const next = { ...state.sessions };
    delete next[SERVER_ID];
    return { sessions: next };
  });
});

const SHEET_PANE_HOST = { isWorkspaceFocused: true };
const AGENT_TARGET = { kind: "agent" as const, agentId: AGENT_ID };

function AppTestProviders({
  queryClient,
  runtimeStore,
  children,
}: {
  queryClient: QueryClient;
  runtimeStore: HostRuntimeStore;
  children: React.ReactNode;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <HostRuntimeStoreProvider store={runtimeStore}>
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
  it("scopes the history loading overlay to the chat stream container and does not cover composerSection", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const model = createTestWorkspaceScreenModel(WORKSPACE);

    await act(async () => {
      root?.render(
        <AppTestProviders queryClient={queryClient} runtimeStore={fakeRuntimeStore!}>
          <WorkspacePaneTestProviders model={model}>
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

    const overlayInner = container?.querySelector(
      '[data-testid="agent-history-overlay"], [data-testid="agent-initial-fill"]',
    );
    expect(overlayInner).not.toBeNull();

    // ChatHistoryLoadingOverlay renders <View style={styles.historySyncOverlay}><LoadingState testID="..." /></View>.
    // Its positioning container is the parent of the absolute overlay wrapper.
    const overlayWrapper = overlayInner?.parentElement;
    const overlayPositioningContainer = overlayWrapper?.parentElement;
    expect(overlayPositioningContainer).not.toBeNull();

    const composerToolbar = container?.querySelector('[data-testid="agent-controls-toolbar"]');
    expect(composerToolbar).not.toBeNull();

    // The overlay's positioning container must cover only the chat stream container (dockContent),
    // NOT an ancestor that also contains composerSection.
    expect(overlayPositioningContainer?.contains(composerToolbar ?? null)).toBe(false);
    model.dispose();
  });
});

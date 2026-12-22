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
import { AgentControls } from "@/composer/agent-controls";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreActionsProvider } from "@/core-actions";
import { i18n } from "@/i18n/i18next";
import {
  HostRuntimeStoreProvider,
  type HostRuntimeSnapshot,
  type HostRuntimeStore,
} from "@/runtime/host-runtime";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { TURN_LIVENESS_IDLE } from "@/timeline/turn-liveness";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SERVER_ID = "srv-model-pill-loading";
const AGENT_ID = "agent-known-model";
const NOOP_UNSUBSCRIBE = () => {};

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
    getSnapshot: (id: string) => (id === SERVER_ID ? snapshot : null),
    getHosts: () => hosts,
    getConnectionStatus: (id: string) => (id === SERVER_ID ? "online" : "offline"),
    getConnectionStatusSince: () => 0,
    getLastError: () => null,
    getHelloRejection: () => null,
  } as unknown as HostRuntimeStore;
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  const now = new Date();
  return {
    serverId: SERVER_ID,
    id: AGENT_ID,
    provider: "claude",
    status: "idle",
    cwd: "/repo/security-lead",
    workspaceId: "ws-sec",
    title: "Security Lead",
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
    ...overrides,
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let fakeRuntimeStore: HostRuntimeStore | null = null;

beforeEach(() => {
  const pendingSnapshotClient = {
    getProvidersSnapshot: () => new Promise(() => {}),
  } as unknown as DaemonClient;
  fakeRuntimeStore = createFakeHostRuntimeStore(pendingSnapshotClient);

  const store = useSessionStore.getState();
  store.initializeSession(SERVER_ID, pendingSnapshotClient, 1);
  const agent = makeAgent();
  store.setAgents(SERVER_ID, new Map([[agent.id, agent]]));
  useSessionStore.setState((state) => ({
    sessions: {
      ...state.sessions,
      [SERVER_ID]: {
        ...state.sessions[SERVER_ID],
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

function AgentControlsTestProviders({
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

describe("AgentControls model pill", () => {
  it("shows the known agent model instead of Loading... while useProvidersSnapshot is loading on mount", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root?.render(
        <AgentControlsTestProviders queryClient={queryClient} runtimeStore={fakeRuntimeStore!}>
          <ViewportProvider>
            <CommandCenterProvider>
              <AgentControls showToolbar serverId={SERVER_ID} agentId={AGENT_ID} />
            </CommandCenterProvider>
          </ViewportProvider>
        </AgentControlsTestProviders>,
      );
    });

    const trigger = container?.querySelector('[data-testid="combined-model-selector"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain("claude-opus-4-6");
    expect(trigger?.textContent).not.toContain("Loading");
  });
});

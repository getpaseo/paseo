/**
 * @vitest-environment jsdom
 */
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommandCenterProvider } from "@/command-center/provider";
import { AgentControls } from "@/composer/agent-controls";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreActionsProvider } from "@/core-actions";
import { i18n } from "@/i18n/i18next";
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { connectHostRuntime, createConnectedHostClient } from "@/test/connected-host";
import { TURN_LIVENESS_IDLE } from "@/timeline/turn-liveness";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SERVER_ID = "srv-model-pill-loading";
const AGENT_ID = "agent-known-model";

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
let runtimeStore: HostRuntimeStore | null = null;

beforeEach(async () => {
  const pendingSnapshotClient = createConnectedHostClient({
    serverId: SERVER_ID,
    features: { providersSnapshot: true },
    answers: {
      getProvidersSnapshot: () => new Promise(() => {}),
    },
  });
  runtimeStore = await connectHostRuntime({
    serverId: SERVER_ID,
    client: pendingSnapshotClient,
  });

  const store = useSessionStore.getState();
  store.initializeSession(SERVER_ID, pendingSnapshotClient, 1);
  const agent = makeAgent();
  store.setAgents(SERVER_ID, new Map([[agent.id, agent]]));
  store.updateSessionServerInfo(SERVER_ID, {
    serverId: SERVER_ID,
    hostname: "devbox",
    version: "0.22.3",
    features: { providersSnapshot: true },
  });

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
  runtimeStore?.syncHosts([]);
  runtimeStore = null;
  useSessionStore.getState().clearSession(SERVER_ID);
});

function AgentControlsTestProviders({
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

describe("AgentControls model pill", () => {
  it("shows the known agent model instead of Loading... while useProvidersSnapshot is loading on mount", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root?.render(
        <AgentControlsTestProviders queryClient={queryClient} hostRuntime={runtimeStore!}>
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

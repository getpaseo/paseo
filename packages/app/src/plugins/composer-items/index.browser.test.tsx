import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentComposer } from "@/composer/agent-composer";
import { ComposerModelProvider } from "@/composer/model";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { getHostRuntimeStore, type HostRuntimeController } from "@/runtime/host-runtime";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { seedSessionHosts } from "@/test/seed-session";
import { pluginExecutionApprovals } from "../execution-approval";
import { pluginRegistry } from "../registry";
import { PluginComposerItems } from "./index";
import { catalogFixture } from "@/plugins/catalog-fixture";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => vi.stubGlobal("React", React));

const SERVER_ID = "composer-identity-server";
const PLUGIN_ID = "composer-identity-plugin";
const AGENT_ID = "agent-1";
const noop = () => {};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function fakeClient() {
  const client = new DaemonClient({
    url: "ws://127.0.0.1:1",
    clientId: "composer-identity-test",
    reconnect: { enabled: false },
  });
  Object.assign(client, {
    observeEvents: () => ({
      ready: Promise.resolve({ subscriptionId: "events" }),
      subscribe: () => noop,
      release: async () => undefined,
    }),
  });
  return client;
}

function runningAgent(): Agent {
  return {
    serverId: SERVER_ID,
    id: AGENT_ID,
    provider: "claude",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: new Date(),
    updatedAt: new Date(),
    lastUserMessageAt: null,
    lastActivityAt: new Date(),
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: "default",
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: null,
    cwd: "/repo",
    workspaceId: "workspace-1",
    model: null,
    parentAgentId: null,
    labels: {},
    archivedAt: null,
  };
}

/** What the plugin's composer item saw: its own composer and the one `useComposers` names. */
interface Seen {
  own: unknown;
  byReference: unknown;
}
const seen: Seen[] = [];
Object.assign(globalThis, { __composerIdentitySeen: seen });

function installComposerItemPlugin() {
  const client = fakeClient();
  const controllers = (
    getHostRuntimeStore() as unknown as { controllers: Map<string, HostRuntimeController> }
  ).controllers;
  (
    controllers.get(SERVER_ID) as unknown as {
      updateSnapshot: (patch: { client: unknown }) => void;
    }
  ).updateSnapshot({ client });
  pluginExecutionApprovals.setDecision(SERVER_ID, PLUGIN_ID, "approved");
  pluginRegistry.installCatalog(
    SERVER_ID,
    [
      catalogFixture({
        id: PLUGIN_ID,
        requirements: { paseo: ">=0.8.0" },
        clientBundle: `(function(require) {
          const React = require("react");
          const { useComposer, useComposers } = require("@getpaseo/plugin/client");
          function Item() {
            const own = useComposer();
            const [byReference] = useComposers({ agentId: "${AGENT_ID}" });
            globalThis.__composerIdentitySeen.push({ own, byReference });
            return null;
          }
          return { default: function(client) {
            client.addComposerItem({ id: "item", Component: Item });
            return function() {};
          }};
        })`,
      }),
    ],
    { client, audio: { play: async () => 0 } },
  );
}

describe("a plugin composer item reading its composer two ways", () => {
  beforeEach(async () => {
    seen.length = 0;
    useSessionStore.setState((state) => ({ ...state, sessions: {} }));
    seedSessionHosts([SERVER_ID]);
    await vi.waitFor(() =>
      expect(useSessionStore.getState().sessions[SERVER_ID]?.hasRestoredCachedDirectory).toBe(true),
    );
    useSessionStore.getState().setAgents(SERVER_ID, new Map([[AGENT_ID, runningAgent()]]));
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    pluginRegistry.removeHost(SERVER_ID);
    pluginExecutionApprovals.clearHost(SERVER_ID);
    seedSessionHosts([]);
  });

  it("gets the same PluginComposer from useComposer() and useComposers({ agentId })", async () => {
    installComposerItemPlugin();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <CoreRegistriesProvider>
          <ToastProvider>
            <ComposerModelProvider value={agentComposer(SERVER_ID, AGENT_ID)}>
              <PluginComposerItems serverId={SERVER_ID} surface="toolbar" />
            </ComposerModelProvider>
          </ToastProvider>
        </CoreRegistriesProvider>,
      ),
    );

    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0));
    const latest = seen[seen.length - 1]!;
    expect(latest.byReference).toBeDefined();
    expect(latest.byReference).toBe(latest.own);
  });
});

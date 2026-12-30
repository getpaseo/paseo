/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { McpServerStatus } from "@getpaseo/protocol/messages";
import { afterEach, describe, expect, it } from "vitest";
import { defaultHostAppearance } from "@/hosts/appearance";
import type { HostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import {
  connectHostRuntime,
  createConnectedHostClient,
  createHostConnection,
} from "@/test/connected-host";
import { releasable } from "@/test/releasable";
import { mcpServerModelFor } from "./host";
import { fakeCredential, fakeStatus } from "./test-fixtures";

const SERVER_ID = "srv-mcp-host";
const stores: HostRuntimeStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  useSessionStore.getState().clearSession(SERVER_ID);
});

function mcpClient(input: {
  connection?: ReturnType<typeof createHostConnection>;
  status?: McpServerStatus;
  accountId?: string;
}): DaemonClient {
  const status = input.status ?? fakeStatus();
  const connection = input.connection ?? createHostConnection();
  return createConnectedHostClient({
    serverId: SERVER_ID,
    connection,
    features: { mcpServer: true, mcpServerOAuth: true },
    answers: {
      getLastServerInfoMessage: () =>
        connection.getState().status === "connected"
          ? {
              status: "server_info",
              serverId: SERVER_ID,
              hostname: "host",
              version: "0.23.0",
              features: { mcpServer: true, mcpServerOAuth: true },
              ...(input.accountId
                ? {
                    currentAccount: {
                      id: input.accountId,
                      label: input.accountId,
                      avatarRevision: null,
                    },
                  }
                : {}),
            }
          : null,
      observeMcpServerStatus: () => ({
        subscriptionId: "mcp-status",
        ready: Promise.resolve({ subscriptionId: "mcp-status", status }),
        subscribe(observer) {
          observer.snapshot({ subscriptionId: "mcp-status", status });
          return () => {};
        },
        ...releasable(),
      }),
      observeMcpServerAccess: () => ({
        subscriptionId: "mcp-access",
        ready: Promise.resolve({
          subscriptionId: "mcp-access",
          credentials: [fakeCredential({ label: input.accountId ?? "Default" })],
          approvals: [],
        }),
        subscribe(observer) {
          observer.snapshot({
            subscriptionId: "mcp-access",
            credentials: [fakeCredential({ label: input.accountId ?? "Default" })],
            approvals: [],
          });
          return () => {};
        },
        ...releasable(),
      }),
    },
  });
}

describe("mcpServerModelFor host-runtime lifetime", () => {
  it("retains the same model across transient disconnect and evicts it on host removal and re-add", async () => {
    const connection = createHostConnection();
    const client = mcpClient({ connection, accountId: "acc-1" });
    const store = await connectHostRuntime({ serverId: SERVER_ID, client });
    stores.push(store);

    const firstModel = mcpServerModelFor(SERVER_ID, store);
    const stopFirst = firstModel.subscribe(() => {});
    expect(firstModel.getSnapshot()).toMatchObject({
      host: "online",
      status: { kind: "ready", value: fakeStatus() },
    });

    // Transient disconnect keeps the same model and retains cached state.
    connection.disconnect();
    expect(mcpServerModelFor(SERVER_ID, store)).toBe(firstModel);
    expect(firstModel.getSnapshot()).toMatchObject({
      host: "offline",
      retained: { status: { kind: "ready", value: fakeStatus() } },
    });

    // Removing the host clears the model and evicts it from the runtime cache.
    store.syncHosts([]);
    expect(firstModel.getSnapshot()).toEqual({ host: "offline" });
    stopFirst();

    // Re-adding the same serverId allocates a fresh model with no stale data.
    store.syncHosts([
      {
        serverId: SERVER_ID,
        label: "Re-added",
        appearance: defaultHostAppearance(),
        lifecycle: {},
        connections: [
          { id: "conn-direct", type: "directTcp", endpoint: "127.0.0.1:1", useTls: false },
        ],
        preferredConnectionId: "conn-direct",
        createdAt: "2026-11-01T00:00:00.000Z",
        updatedAt: "2026-11-01T00:00:00.000Z",
      },
    ]);
    const secondModel = mcpServerModelFor(SERVER_ID, store);
    expect(secondModel).not.toBe(firstModel);
    expect(secondModel.getSnapshot()).toEqual({ host: "offline" });
  });

  it("isolates models between separate HostRuntimeStore instances", async () => {
    const storeA = await connectHostRuntime({
      serverId: SERVER_ID,
      client: mcpClient({ accountId: "acc-a" }),
    });
    const storeB = await connectHostRuntime({
      serverId: SERVER_ID,
      client: mcpClient({ accountId: "acc-b" }),
    });
    stores.push(storeA, storeB);

    expect(mcpServerModelFor(SERVER_ID, storeA)).not.toBe(mcpServerModelFor(SERVER_ID, storeB));
  });

  it("does not cache or attach a permanent runtime listener for absent hosts", async () => {
    const store = await connectHostRuntime({
      serverId: SERVER_ID,
      client: mcpClient({ accountId: "acc-a" }),
    });
    stores.push(store);

    let subscribeCalls = 0;
    const originalSubscribe = store.subscribe.bind(store);
    store.subscribe = (id, listener) => {
      subscribeCalls += 1;
      return originalSubscribe(id, listener);
    };

    const firstAbsent = mcpServerModelFor("srv-never-added", store);
    const secondAbsent = mcpServerModelFor("srv-never-added", store);
    expect(firstAbsent).not.toBe(secondAbsent);
    expect(subscribeCalls).toBe(0);
  });
});

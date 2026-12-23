import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { safeRandomId } from "../daemon-client-transport-utils.js";
import { DaemonClient } from "../daemon-client.js";
import type { OwnedSubscription } from "../connection/index.js";
import type { PaseoApi, createPaseoApi } from "../index.js";
import type { HostAdd, HostUpdate, HostSummary, HostDirectory } from "@getpaseo/protocol/hosts";

import { createHostChannelTransport } from "./channel.js";
export { createHostChannelTransport };

export interface PaseoHostActions {
  list(): Promise<HostDirectory>;
  observe(): OwnedSubscription<HostDirectory>;
  add(input: HostAdd): Promise<HostSummary>;
  update(registrationId: string, patch: HostUpdate): Promise<HostSummary>;
  remove(registrationId: string): Promise<void>;
  client(serverId: string): Promise<PaseoApi>;
}

export function createHostActions(
  origin: DaemonClient,
  owner: {
    own<T extends { release(): Promise<void> }>(create: () => T): T;
    assertActive(): void;
    signal: AbortSignal;
    api: typeof createPaseoApi;
  },
): PaseoHostActions {
  const { assertActive } = owner;
  return {
    list: () => {
      assertActive();
      return origin.listHosts();
    },
    observe: () => owner.own(() => origin.observeHosts()),
    add: (input) => {
      assertActive();
      return origin.addHost(input);
    },
    update: (id, patch) => {
      assertActive();
      return origin.updateHost(id, patch);
    },
    remove: (id) => {
      assertActive();
      return origin.removeHost(id);
    },
    async client(serverId) {
      assertActive();
      origin.requireConnectedHosts();
      if (origin.getLastServerInfoMessage()?.serverId === serverId) {
        const api = owner.api(origin, { signal: owner.signal });
        const scope = owner.own(() => ({ release: () => api.dispose() }));
        return { ...api, dispose: () => scope.release() };
      }
      const scopeId = safeRandomId();
      const cancel = () => origin.cancelHostRoute(scopeId);
      owner.signal.addEventListener("abort", cancel, { once: true });
      let routeId: string;
      try {
        routeId = await origin.openHostRoute(serverId, scopeId);
      } catch (error) {
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
          serverId,
        });
      } finally {
        owner.signal.removeEventListener("abort", cancel);
      }
      if (owner.signal.aborted) {
        origin.closeHostRoute(routeId);
        assertActive();
      }
      const frameCodecs = origin.getFrameCodecs();
      const client = new DaemonClient({
        url: "ws://routed-host/ws",
        clientId: scopeId,
        closedMessage: origin.getClosedMessage(),
        // The routed API's archive returns warnings and takes `force`, like the origin SDK.
        capabilities: { [CLIENT_CAPS.workspaceArchiveWarnings]: true },
        ...(frameCodecs.length > 0 ? { frameCodecs } : {}),
        transportFactory: createHostChannelTransport(origin, serverId, scopeId, routeId),
        // Initial acquisition has a deadline; established scopes restore demand on loss.
        reconnect: { enabled: false },
      });
      const api = owner.api(client, { signal: owner.signal });
      const scope = owner.own(() => ({
        release: async () => {
          try {
            await api.dispose();
          } finally {
            await client.close();
          }
        },
      }));
      try {
        await client.connect();
        client.setReconnectEnabled(true);
        assertActive();
        return { ...api, dispose: () => scope.release() };
      } catch (error) {
        const failure = Object.assign(
          error instanceof Error ? error : new Error("Host handshake failed"),
          {
            code: error instanceof Error && "code" in error ? error.code : "host_offline",
            serverId,
          },
        );
        await scope.release();
        throw failure;
      }
    },
  };
}

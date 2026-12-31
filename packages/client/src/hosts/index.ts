import { safeRandomId } from "../daemon-client-transport-utils.js";
import { DaemonClient, SDK_CLIENT_CAPABILITIES } from "../daemon-client.js";
import {
  closable,
  observationResource,
  type Own,
  type OwnedSubscription,
} from "../connection/index.js";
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
    own: Own;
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
    observe: () => owner.own(() => observationResource(origin.observeHosts())),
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
        return { ...api, dispose: owner.own(() => closable(() => api.dispose())) };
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
        // The routed API behaves like the origin SDK's.
        capabilities: SDK_CLIENT_CAPABILITIES,
        ...(frameCodecs.length > 0 ? { frameCodecs } : {}),
        transportFactory: createHostChannelTransport(origin, serverId, scopeId, routeId),
        // Initial acquisition has a deadline; established scopes restore demand on loss.
        reconnect: { enabled: false },
      });
      const api = owner.api(client, { signal: owner.signal });
      const dispose = owner.own(() =>
        closable(async () => {
          try {
            await api.dispose();
          } finally {
            await client.close();
          }
        }),
      );
      try {
        await client.connect();
        client.setReconnectEnabled(true);
        assertActive();
        return { ...api, dispose };
      } catch (error) {
        const failure = Object.assign(
          error instanceof Error ? error : new Error("Host handshake failed"),
          {
            code: error instanceof Error && "code" in error ? error.code : "host_offline",
            serverId,
          },
        );
        await dispose();
        throw failure;
      }
    },
  };
}

import { startLocalRelayBridge } from "../../../../server/src/server/test-utils/local-relay";
import { startIsolatedHostDaemon, type IsolatedHostDaemon } from "./isolated-host-daemon";

export interface RelayedHost {
  daemon: IsolatedHostDaemon;
  close(): Promise<void>;
}

/** A second daemon reachable through its own local relay, so its links work like shared ones. */
export async function startRelayedHost(
  serverId: string,
  options: { password?: string } = {},
): Promise<RelayedHost> {
  const relay = await startLocalRelayBridge();
  const daemon = await startIsolatedHostDaemon(serverId, {
    mutableRelay: { enabled: true, endpoint: `127.0.0.1:${relay.port}` },
    environment: options.password
      ? { ...process.env, PASEO_PASSWORD: options.password }
      : undefined,
  }).catch(async (error: unknown) => {
    await relay.close();
    throw error;
  });
  return {
    daemon,
    async close() {
      try {
        await daemon.close();
      } finally {
        await relay.close();
      }
    },
  };
}

/** Two relayed hosts for one test. A failed start or close never leaves the other running. */
export async function startRelayedHostPair(
  serverIds: readonly [string, string],
): Promise<{ first: RelayedHost; second: RelayedHost; close(): Promise<void> }> {
  const first = await startRelayedHost(serverIds[0]);
  const second = await startRelayedHost(serverIds[1]).catch(async (error: unknown) => {
    await first.close();
    throw error;
  });
  return {
    first,
    second,
    async close() {
      try {
        await second.close();
      } finally {
        await first.close();
      }
    },
  };
}

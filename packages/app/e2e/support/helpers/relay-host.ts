import { startLocalRelayBridge } from "../../../../server/src/server/test-utils/local-relay";
import { onAppUnderTest } from "./host-confirmation";
import {
  runBuiltCli,
  startIsolatedHostDaemon,
  type IsolatedHostDaemon,
} from "./isolated-host-daemon";

/**
 * A daemon with a relay of its own: a loopback address cannot be shared as a link. With a
 * password, only that password or an invite gets a client in.
 */
export async function startRelayHost(serverId: string, options: { password?: string } = {}) {
  let relay = await startLocalRelayBridge();
  const port = relay.port;
  const daemon = await startIsolatedHostDaemon(serverId, {
    environment: options.password ? { PASEO_PASSWORD: options.password } : undefined,
    mutableRelay: { enabled: true, endpoint: `127.0.0.1:${port}` },
  }).catch(async (error: unknown) => {
    await relay.close();
    throw error;
  });
  return {
    daemon,
    relayEndpoint: `127.0.0.1:${port}`,
    /** The daemon keeps running, but nobody can reach it through its links. */
    takeRelayDown: () => relay.close(),
    async bringRelayBack(): Promise<void> {
      relay = await startLocalRelayBridge(port);
      await relay.waitForServerControl();
    },
    async close(): Promise<void> {
      try {
        await daemon.close();
      } finally {
        await relay.close();
      }
    },
  };
}

/** A daemon with Relay off and on Paseo's relay, beside two relays of its own to move it to. */
export async function startHostWithSpareRelays(serverId: string) {
  const relayA = await startLocalRelayBridge();
  const relayB = await startLocalRelayBridge().catch(async (error: unknown) => {
    await relayA.close();
    throw error;
  });
  const closeRelays = async () => {
    try {
      await relayA.close();
    } finally {
      await relayB.close();
    }
  };
  const daemon = await startIsolatedHostDaemon(serverId, {
    mutableRelay: { enabled: false, endpoint: null },
  }).catch(async (error: unknown) => {
    await closeRelays();
    throw error;
  });
  return {
    daemon,
    relayA: `127.0.0.1:${relayA.port}`,
    relayB: `127.0.0.1:${relayB.port}`,
    async close(): Promise<void> {
      try {
        await daemon.close();
      } finally {
        await closeRelays();
      }
    },
  };
}

/** The daemon's pairing link, which carries no invite or password, as the app receives it. */
export async function pairingLinkFor(daemon: IsolatedHostDaemon): Promise<string> {
  const stdout = await runBuiltCli(["daemon", "pair", "--home", daemon.paseoHome, "--json"]);
  return onAppUnderTest((JSON.parse(stdout) as { url: string }).url);
}

/** A collaborator invite made on the host, as the app link the app receives. */
export async function inviteLinkFor(daemon: IsolatedHostDaemon, account: string): Promise<string> {
  const stdout = await runBuiltCli([
    "access",
    "invite",
    "--account",
    account,
    "--home",
    daemon.paseoHome,
    "--json",
  ]);
  const { links } = JSON.parse(stdout) as { links: { app?: string } };
  if (!links.app) throw new Error(`${daemon.serverId} has no relay invite link`);
  return onAppUnderTest(links.app);
}

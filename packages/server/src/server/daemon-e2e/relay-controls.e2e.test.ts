import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import { buildRelayWebSocketUrl } from "@getpaseo/protocol/daemon-endpoints";
import { DEFAULT_RELAY_ENDPOINT } from "@getpaseo/protocol/relay-endpoints";
import { parseConnectionOfferFromUrl } from "@getpaseo/protocol/connection-offer";
import type {
  DaemonRelaySetRequest,
  DaemonRelaySetResponse,
  DaemonRelayStatus,
} from "@getpaseo/protocol/messages";
import { WSTunnelHandshakeResponseSchema } from "../messages.js";
import { loadPersistedConfig } from "../persisted-config.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { startLocalRelayBridge, type LocalRelayBridge } from "../test-utils/local-relay.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const TEST_TIMEOUT_MS = 30_000;
const cleanup: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});

async function startRelay(port?: number): Promise<LocalRelayBridge> {
  const relay = await startLocalRelayBridge(port);
  cleanup.push(() => relay.close());
  return relay;
}

async function startHost(
  options: Parameters<typeof createTestPaseoDaemon>[0],
): Promise<TestPaseoDaemon> {
  const host = await createTestPaseoDaemon(options);
  cleanup.push(() => host.close());
  return host;
}

function hostOn(relay: LocalRelayBridge): Promise<TestPaseoDaemon> {
  return startHost({ relayEnabled: true, relayEndpoint: `127.0.0.1:${relay.port}` });
}

async function connect(config: ConstructorParameters<typeof DaemonClient>[0]) {
  const client = new DaemonClient({ reconnect: { enabled: false }, ...config });
  cleanup.push(() => client.close());
  await client.connect();
  return client;
}

function connectDirectly(host: TestPaseoDaemon) {
  return connect({ url: `ws://127.0.0.1:${host.port}/ws` });
}

async function readOffer(client: DaemonClient) {
  const { url } = await client.getDaemonPairingOffer();
  return parseConnectionOfferFromUrl(url!)!;
}

/** Connects the way a paired phone does, from the pairing offer alone. */
function connectWithOffer(
  offer: Awaited<ReturnType<typeof readOffer>>,
  config: Partial<ConstructorParameters<typeof DaemonClient>[0]> = {},
) {
  return connect({
    clientType: "mobile",
    url: buildRelayWebSocketUrl({
      endpoint: offer.relay.endpoint,
      useTls: offer.relay.useTls ?? false,
      serverId: offer.serverId,
      role: "client",
    }),
    e2ee: { enabled: true, daemonPublicKeyB64: offer.daemonPublicKeyB64 },
    ...config,
  });
}

function setRelay(
  client: DaemonClient,
  change: Omit<DaemonRelaySetRequest, "type" | "requestId">,
): Promise<DaemonRelaySetResponse["payload"]> {
  return client["sendCorrelatedSessionRequest"]({
    message: { type: "daemon.relay.set.request", ...change },
    responseType: "daemon.relay.set.response",
  });
}

async function relayStatus(client: DaemonClient): Promise<DaemonRelayStatus> {
  return (await client.getDaemonStatus()).relay!;
}

function expectRelayState(client: DaemonClient, state: DaemonRelayStatus["state"]) {
  return expect
    .poll(async () => (await relayStatus(client)).state, { timeout: 15_000 })
    .toBe(state);
}

async function socketCounts(client: DaemonClient): Promise<number[]> {
  const { sessions } = await client.listConnectedClients();
  return sessions.map(({ socketCount }) => socketCount);
}

/** Resolves with the reason the connection ended. */
function disconnected(client: DaemonClient): Promise<string | undefined> {
  return new Promise((resolve) => {
    const unsubscribe = client.subscribeConnectionStatus((state) => {
      if (state.status !== "disconnected") return;
      unsubscribe();
      resolve(state.reason);
    });
  });
}

async function openTunnel(host: TestPaseoDaemon, ticket: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${host.port}/ws`);
  cleanup.push(async () => socket.terminate());
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const answered = new Promise<string>((resolve) => {
    socket.once("message", (data) => resolve(String(data)));
  });
  socket.send(JSON.stringify({ type: "tunnel_hello", ticket }));
  const handshake = WSTunnelHandshakeResponseSchema.parse(JSON.parse(await answered));
  return { handshake, closed };
}

describe("relay controls", () => {
  test(
    "reports the live relay state from off to connected, through an outage, and back",
    async () => {
      const relay = await startRelay();
      const host = await startHost({
        relayEnabled: false,
        relayEndpoint: `127.0.0.1:${relay.port}`,
      });
      const direct = await connectDirectly(host);
      expect(direct.getLastServerInfoMessage()?.features?.relayControls).toBe(true);
      expect(await relayStatus(direct)).toMatchObject({
        enabled: false,
        state: "off",
        lastError: null,
        isDefaultEndpoint: false,
        connectedClientCount: 0,
        disconnectsCurrentConnection: false,
      });

      const turnedOn = await setRelay(direct, { enabled: true });
      expect(turnedOn).toMatchObject({
        confirmationRequired: false,
        disconnectedSessionCount: 0,
        relay: { enabled: true, state: "connecting" },
      });
      await expectRelayState(direct, "connected");

      await relay.close();
      // "reconnecting" lasts only until the next attempt, which finds nothing listening. The
      // transport test covers it with a fake clock.
      await expectRelayState(direct, "error");
      expect((await relayStatus(direct)).lastError).toContain("ECONNREFUSED");

      await startRelay(relay.port);
      await expectRelayState(direct, "connected");
      expect((await relayStatus(direct)).lastError).toBeNull();
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "turns off at once when nobody is connected through the relay",
    async () => {
      const host = await hostOn(await startRelay());
      const direct = await connectDirectly(host);
      await expectRelayState(direct, "connected");
      const watcher = await connectDirectly(host);
      const events = watcher.observeEvents(["status.daemon_config_changed"]);
      const broadcast = new Promise<unknown>((resolve) => {
        events.subscribe({
          snapshot: () => {},
          update: (message) => {
            if (message.type === "status") resolve(message.payload);
          },
        });
      });
      await events.ready;

      expect(await setRelay(direct, { enabled: false })).toMatchObject({
        confirmationRequired: false,
        disconnectedSessionCount: 0,
        relay: { enabled: false, state: "off" },
      });

      expect(await broadcast).toMatchObject({ config: { relay: { enabled: false } } });
      expect(loadPersistedConfig(host.paseoHome).daemon?.relay?.enabled).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "asks before disconnecting a phone, then ends its session and tunnels at once",
    async () => {
      const host = await hostOn(await startRelay());
      const direct = await connectDirectly(host);
      const phone = await connectWithOffer(await readOffer(direct));
      const { ticket: openTicket } = await phone.createNetworkTunnelTicket();
      const { ticket: unusedTicket } = await phone.createNetworkTunnelTicket();
      const tunnel = await openTunnel(host, openTicket);
      expect(tunnel.handshake.type).toBe("tunnel_ready");

      expect(await setRelay(direct, { enabled: false })).toMatchObject({
        confirmationRequired: true,
        disconnectedSessionCount: 0,
        relay: { enabled: true, state: "connected", connectedClientCount: 1 },
      });
      expect((await direct.listConnectedClients()).sessions).toHaveLength(2);
      expect(loadPersistedConfig(host.paseoHome).daemon?.relay?.enabled).toBe(true);

      const phoneLeft = disconnected(phone);
      expect(await setRelay(direct, { enabled: false, confirmed: true })).toMatchObject({
        confirmationRequired: false,
        disconnectedSessionCount: 1,
        relay: { enabled: false, state: "off", connectedClientCount: 0 },
      });

      const { sessions } = await direct.listConnectedClients();
      expect(sessions).toEqual([expect.objectContaining({ isCurrentSession: true })]);
      await phoneLeft;
      await tunnel.closed;
      expect((await openTunnel(host, unusedTicket)).handshake.type).toBe("tunnel_error");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "forgets a phone that already dropped off and was still allowed to resume",
    async () => {
      const host = await hostOn(await startRelay());
      const direct = await connectDirectly(host);
      const phone = await connectWithOffer(await readOffer(direct));
      expect((await direct.listConnectedClients()).sessions).toHaveLength(2);
      await phone.close();
      await expect.poll(() => socketCounts(direct), { timeout: 10_000 }).toEqual([1, 0]);

      expect(await setRelay(direct, { enabled: false })).toMatchObject({
        confirmationRequired: false,
        disconnectedSessionCount: 0,
      });

      expect((await direct.listConnectedClients()).sessions).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "answers a client on the relay before disconnecting it, and lets it back in later",
    async () => {
      const host = await hostOn(await startRelay());
      const direct = await connectDirectly(host);
      const offer = await readOffer(direct);
      const phone = await connectWithOffer(offer, {
        reconnect: { baseDelayMs: 50, maxDelayMs: 50 },
      });
      expect(await relayStatus(phone)).toMatchObject({
        disconnectsCurrentConnection: true,
        connectedClientCount: 1,
      });
      expect((await relayStatus(direct)).disconnectsCurrentConnection).toBe(false);

      const phoneLeft = disconnected(phone);
      expect(await setRelay(phone, { enabled: false, confirmed: true })).toMatchObject({
        confirmationRequired: false,
        disconnectedSessionCount: 1,
        relay: { enabled: false, state: "off" },
      });
      await phoneLeft;

      await setRelay(direct, { enabled: true });
      await phone.connect();

      // The same pairing still works: the host kept its identity.
      expect(await readOffer(direct)).toEqual(offer);
      expect(await relayStatus(phone)).toMatchObject({ state: "connected" });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a config patch sent over the relay is answered before the relay disconnects",
    async () => {
      const host = await hostOn(await startRelay());
      const direct = await connectDirectly(host);
      const phone = await connectWithOffer(await readOffer(direct));

      const phoneLeft = disconnected(phone);
      const { config } = await phone.patchDaemonConfig({ relay: { enabled: false } });

      expect(config.relay?.enabled).toBe(false);
      await phoneLeft;
      expect((await direct.listConnectedClients()).sessions).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "moves to another relay and pairs new devices there",
    async () => {
      const relayA = await startRelay();
      const relayB = await startRelay();
      const host = await hostOn(relayA);
      const direct = await connectDirectly(host);
      const offerA = await readOffer(direct);
      const phone = await connectWithOffer(offerA);
      const endpoint = `ws://127.0.0.1:${relayB.port}/ws`;

      expect(await setRelay(direct, { endpoint })).toMatchObject({
        confirmationRequired: true,
        relay: { endpoint: `127.0.0.1:${relayA.port}`, state: "connected" },
      });
      expect(await relayStatus(phone)).toMatchObject({ connectedClientCount: 1 });

      const phoneLeft = disconnected(phone);
      expect(await setRelay(direct, { endpoint, confirmed: true })).toMatchObject({
        confirmationRequired: false,
        disconnectedSessionCount: 1,
        relay: { endpoint: `127.0.0.1:${relayB.port}`, useTls: false, state: "connecting" },
      });
      await phoneLeft;
      await expectRelayState(direct, "connected");

      const offerB = await readOffer(direct);
      expect(offerB).toEqual({
        ...offerA,
        relay: { endpoint: `127.0.0.1:${relayB.port}`, useTls: false },
      });
      const repaired = await connectWithOffer(offerB);
      expect((await relayStatus(repaired)).connectedClientCount).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "resets to the hosted relay and drops the public address with it",
    async () => {
      const host = await startHost({ relayEnabled: false, relayEndpoint: "127.0.0.1:9" });
      const direct = await connectDirectly(host);
      await setRelay(direct, { publicEndpoint: "wss://relay.example.test" });

      const { relay } = await setRelay(direct, { endpoint: null });

      expect(relay).toMatchObject({
        endpoint: DEFAULT_RELAY_ENDPOINT,
        publicEndpoint: DEFAULT_RELAY_ENDPOINT,
        useTls: true,
        publicUseTls: true,
        isDefaultEndpoint: true,
      });
      expect(loadPersistedConfig(host.paseoHome).daemon?.relay).toEqual({ enabled: false });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a new public address changes the pairing offer without disconnecting anyone",
    async () => {
      const host = await hostOn(await startRelay());
      const direct = await connectDirectly(host);
      const phone = await connectWithOffer(await readOffer(direct));

      expect(
        await setRelay(direct, { publicEndpoint: "https://relay.example.test" }),
      ).toMatchObject({ confirmationRequired: false, disconnectedSessionCount: 0 });

      expect((await readOffer(phone)).relay).toEqual({
        endpoint: "relay.example.test:443",
        useTls: true,
      });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "refuses an unusable address and changes nothing",
    async () => {
      const relay = await startRelay();
      const host = await hostOn(relay);
      const direct = await connectDirectly(host);

      await expect(
        setRelay(direct, { endpoint: "relay.example.test:99999", confirmed: true }),
      ).rejects.toMatchObject({
        code: "invalid_input",
        message: expect.stringContaining("Port must be between 1 and 65535"),
      });

      expect((await relayStatus(direct)).endpoint).toBe(`127.0.0.1:${relay.port}`);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "names the launch settings that lock the relay and refuses to change them",
    async () => {
      const relay = await startRelay();
      const endpoint = `127.0.0.1:${relay.port}`;
      const host = await startHost({
        relayEnv: { PASEO_RELAY_ENABLED: "true", PASEO_RELAY_ENDPOINT: endpoint },
      });
      const direct = await connectDirectly(host);

      const status = await relayStatus(direct);
      expect(status).toMatchObject({
        enabled: true,
        endpoint,
        lockedBy: "launch",
        lockedBySource: "PASEO_RELAY_ENABLED",
        endpointLockedBy: "launch",
        endpointLockedBySource: "PASEO_RELAY_ENDPOINT",
      });
      expect(status).not.toHaveProperty("publicEndpointLockedBy");

      await expect(setRelay(direct, { enabled: false, confirmed: true })).rejects.toMatchObject({
        code: "config_locked_by_launch",
        message: expect.stringContaining("Relay is set by PASEO_RELAY_ENABLED"),
      });
      await expect(setRelay(direct, { endpoint: null, confirmed: true })).rejects.toMatchObject({
        code: "config_locked_by_launch",
        message: expect.stringContaining("The relay address is set by PASEO_RELAY_ENDPOINT"),
      });
      await expectRelayState(direct, "connected");

      const { relay: changed } = await setRelay(direct, { publicEndpoint: "relay.example.test" });
      expect(changed.publicEndpoint).toBe("relay.example.test:443");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "offers a new public address with the TLS setting the daemon was launched with",
    async () => {
      const relay = await startRelay();
      const host = await startHost({
        relayEndpoint: `127.0.0.1:${relay.port}`,
        relayEnv: { PASEO_RELAY_ENABLED: "true", PASEO_RELAY_USE_TLS: "true" },
      });
      const direct = await connectDirectly(host);

      await setRelay(direct, { publicEndpoint: "relay.example.test:8443" });

      expect((await readOffer(direct)).relay).toEqual({
        endpoint: "relay.example.test:8443",
        useTls: true,
      });
    },
    TEST_TIMEOUT_MS,
  );
});

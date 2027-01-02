import { generateDeviceKeypair, parseHostTarget } from "@getpaseo/client/node";
import type { HostSummary } from "@getpaseo/protocol/hosts";
import path from "node:path";
import pino from "pino";
import type { RawData } from "ws";
import { afterAll, afterEach, expect, test } from "vitest";
import { openDaemonDatabase } from "../database/index.js";
import { createAdmissionHosts, type RunningHost } from "../test-utils/admission-host.js";
import { startDaemonBridge, type BridgedFrames } from "../test-utils/daemon-bridge.js";
import {
  createPairingToken,
  readSigningKeypair,
  withHostPairings,
} from "../test-utils/host-pairings.js";
import { connectedHostsSchema } from "./index.js";

/** One daemon that dials another with its signing key, over real sockets. */

const hosts = createAdmissionHosts();
const bridges: { close(): Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.close()));
  await hosts.stopAll();
});
afterAll(() => hosts.dispose());

interface Pair {
  dialer: RunningHost;
  listener: RunningHost;
  token: string;
  listenerSigningKeyB64: string;
}

async function startPair(): Promise<Pair> {
  const [dialer, listener] = await Promise.all([hosts.startEmpty({}), hosts.startEmpty({})]);
  return {
    dialer,
    listener,
    token: await createPairingToken(listener, []),
    listenerSigningKeyB64: (await readSigningKeypair(listener.paseoHome)).publicKeyB64,
  };
}

function pairingQuery({ token, listenerSigningKeyB64 }: Pair): string {
  return new URLSearchParams({ pair: token, signingKey: listenerSigningKeyB64 }).toString();
}

/** Puts a proxy in front of the listener that can rewrite what it says, and records the dialer. */
async function bridgeTo(listener: RunningHost, rewrite: (frame: Frame) => Frame = (f) => f) {
  const sent: Frame[] = [];
  const helloTexts: string[] = [];
  const bridge = await startDaemonBridge(
    listener.port,
    (): BridgedFrames => ({
      toDaemon: (text) => {
        const frame = JSON.parse(text) as Frame;
        sent.push(frame);
        if (frame.type === "hello") helloTexts.push(text);
        return text;
      },
      fromDaemon: (data: RawData, isBinary, send) => {
        if (isBinary) return send(data);
        send(JSON.stringify(rewrite(JSON.parse(data.toString()) as Frame)));
      },
    }),
  );
  bridges.push(bridge);
  return {
    endpoint: bridge.endpoint,
    /** Cuts the open connection, as a network drop does. */
    disconnect: bridge.disconnect,
    /** Each hello as it went over the wire. */
    helloTexts,
    hellos: () => sent.filter((frame) => frame.type === "hello"),
    proofs: () => sent.filter((frame) => frame.type === "hello.proof"),
  };
}

type Frame = Record<string, unknown>;

async function onlyHost(host: RunningHost): Promise<HostSummary | undefined> {
  return (await (await host.operator()).listHosts()).hosts[0];
}

async function waitForHost(host: RunningHost, expected: Partial<HostSummary>): Promise<void> {
  await expect.poll(() => onlyHost(host), { timeout: 15_000 }).toMatchObject(expected);
}

async function addHost(host: RunningHost, connection: string): Promise<void> {
  await (await host.operator()).addHost({ connection });
}

/** The link the stopped daemon left in its database. */
function savedLink({ paseoHome }: RunningHost): string {
  const database = openDaemonDatabase({
    path: path.join(paseoHome, "paseo.db"),
    modules: [connectedHostsSchema],
    logger: pino({ level: "silent" }),
  });
  try {
    const row = database.read((sql) =>
      sql.get<{ record_json: string }>("SELECT record_json FROM connected_hosts"),
    );
    return (JSON.parse(row!.record_json) as { connection: string }).connection;
  } finally {
    database.close();
  }
}

const failedWith = (code: string) => ({
  error: expect.objectContaining({ code }) as HostSummary["error"],
});

test("pairs over a direct link, keeps its token off the hello, and returns after a restart", async () => {
  const pair = await startPair();
  const bridge = await bridgeTo(pair.listener);
  await addHost(pair.dialer, `tcp://${bridge.endpoint}?${pairingQuery(pair)}`);
  await waitForHost(pair.dialer, { status: "online", serverId: pair.listener.serverId });

  const [hello] = bridge.hellos();
  expect(bridge.helloTexts[0]).not.toContain(pair.token);
  expect(hello).not.toHaveProperty("auth");
  expect(bridge.proofs()[0]?.hostPairing).toMatchObject({
    token: pair.token,
    serverId: pair.dialer.serverId,
  });
  expect((await onlyHost(pair.dialer))?.targetDescription).not.toContain(pair.token);

  pair.dialer = await hosts.restart(pair.dialer, "none");
  await waitForHost(pair.dialer, { status: "online" });
});

test.each([
  ["a link that pins the listener's key", pairingQuery],
  ["a link with only a token", ({ token }: Pair) => `pair=${token}`],
])("signs in with its key alone after pairing through %s", async (_name, queryOf) => {
  const pair = await startPair();
  const bridge = await bridgeTo(pair.listener);
  await addHost(pair.dialer, `tcp://${bridge.endpoint}?${queryOf(pair)}`);
  await waitForHost(pair.dialer, { status: "online" });

  bridge.disconnect();
  await expect.poll(() => bridge.proofs().length, { timeout: 15_000 }).toBe(2);
  await waitForHost(pair.dialer, { status: "online" });

  await pair.dialer.stop();
  expect(parseHostTarget(savedLink(pair.dialer))).toMatchObject({
    signingKeyB64: pair.listenerSigningKeyB64,
  });
  expect(savedLink(pair.dialer)).not.toContain(pair.token);
  pair.dialer = await hosts.restart(pair.dialer, "none");
  await waitForHost(pair.dialer, { status: "online" });

  const [first, ...later] = bridge.proofs();
  expect(first).toHaveProperty("hostPairing");
  expect(later).toHaveLength(2);
  for (const proof of later) expect(proof).not.toHaveProperty("hostPairing");
});

test("keeps the key proved while pairing after a restart, though the link named none", async () => {
  const pair = await startPair();
  const impostorKey = generateDeviceKeypair().publicKeyB64;
  let impostor = false;
  const bridge = await bridgeTo(pair.listener, (frame) => {
    if (!impostor || frame.type !== "hello.challenge") return frame;
    return { ...frame, hostAuth: { ...(frame.hostAuth as Frame), publicKeyB64: impostorKey } };
  });
  await addHost(pair.dialer, `tcp://${bridge.endpoint}?pair=${pair.token}`);
  await waitForHost(pair.dialer, { status: "online" });

  impostor = true;
  pair.dialer = await hosts.restart(pair.dialer, "none");

  await waitForHost(pair.dialer, {
    status: "error",
    nextRetryAt: null,
    ...failedWith("host_key_changed"),
  });
  expect(bridge.proofs()).toHaveLength(1);
});

test("pairs over the relay, reports being removed by the host it dials, and can pair again", async () => {
  const pair = await startPair();
  const { relay, serverId } = pair.listener;
  const link = `relay://127.0.0.1:${relay.port}/${serverId}?key=${encodeURIComponent(relay.daemonPublicKeyB64)}&${pairingQuery(pair)}`;
  await addHost(pair.dialer, link);
  await waitForHost(pair.dialer, { status: "online", serverId });

  const accountId = await withHostPairings(
    pair.listener,
    (pairings) => pairings.byServerId(pair.dialer.serverId)!.accountId,
  );
  await (await pair.listener.operator()).revokeAccessAccount(accountId);

  const removed = { status: "error" as const, nextRetryAt: null, ...failedWith("removed_by_peer") };
  await waitForHost(pair.dialer, removed);

  const token = await createPairingToken(pair.listener, []);
  const operator = await pair.dialer.operator();
  const { registrationId } = (await onlyHost(pair.dialer))!;
  await operator.updateHost(registrationId, {
    connection: link.replace(pair.token, token),
  });
  await waitForHost(pair.dialer, { status: "online", error: null });
});

test("never signs for a listener with another key, and stops dialing it", async () => {
  const pair = await startPair();
  const bridge = await bridgeTo(pair.listener);
  const impostorPair = { ...pair, listenerSigningKeyB64: generateDeviceKeypair().publicKeyB64 };
  await addHost(pair.dialer, `tcp://${bridge.endpoint}?${pairingQuery(impostorPair)}`);

  await waitForHost(pair.dialer, {
    status: "error",
    nextRetryAt: null,
    ...failedWith("host_key_changed"),
  });
  expect(bridge.proofs()).toEqual([]);
  expect(bridge.helloTexts.join("\n")).not.toContain(pair.token);
});

test("keeps trying a listener that cannot prove its key, and pairs once it can", async () => {
  const pair = await startPair();
  let updated = false;
  // A daemon from before v0.24.0 answers the hello with a challenge that has no `hostAuth`.
  const bridge = await bridgeTo(pair.listener, (frame) => {
    if (frame.type !== "hello.challenge" || updated) return frame;
    const { hostAuth: _hostAuth, ...older } = frame;
    return older;
  });
  await addHost(pair.dialer, `tcp://${bridge.endpoint}?${pairingQuery(pair)}`);

  await waitForHost(pair.dialer, {
    status: "offline",
    nextRetryAt: expect.any(String) as string,
    ...failedWith("host_auth_unsupported"),
  });
  expect(bridge.proofs()).toEqual([]);

  updated = true;
  await waitForHost(pair.dialer, { status: "online" });
});

test("signs in with its key to a host it is paired with, whatever the saved link says", async () => {
  const pair = await startPair();
  const bridge = await bridgeTo(pair.listener);
  const dialerKey = (await readSigningKeypair(pair.dialer.paseoHome)).publicKeyB64;
  await addHost(pair.dialer, `tcp://${bridge.endpoint}?password=not-needed`);
  await waitForHost(pair.dialer, { status: "online", serverId: pair.listener.serverId });
  expect(bridge.hellos().at(-1)).not.toHaveProperty("hostAuth");

  await Promise.all([
    withHostPairings(pair.listener, (pairings) =>
      pairings.enrollPeer({
        serverId: pair.dialer.serverId,
        signingKeyB64: dialerKey,
        permissions: [],
      }),
    ),
    withHostPairings(pair.dialer, (pairings) =>
      pairings.enrollPeer({
        serverId: pair.listener.serverId,
        signingKeyB64: pair.listenerSigningKeyB64,
        permissions: [],
      }),
    ),
  ]);
  pair.dialer = await hosts.restart(pair.dialer, "none");

  await waitForHost(pair.dialer, { status: "online" });
  expect(bridge.hellos().at(-1)).toHaveProperty("hostAuth");
  expect(bridge.helloTexts.at(-1)).not.toContain("not-needed");
});

test("keeps a new token from the host it is paired with when the token is for another key", async () => {
  const pair = await startPair();
  const bridge = await bridgeTo(pair.listener);
  await addHost(pair.dialer, `tcp://${bridge.endpoint}?${pairingQuery(pair)}`);
  await waitForHost(pair.dialer, { status: "online", serverId: pair.listener.serverId });
  await withHostPairings(pair.dialer, (pairings) =>
    pairings.enrollPeer({
      serverId: pair.listener.serverId,
      signingKeyB64: pair.listenerSigningKeyB64,
      permissions: [],
    }),
  );
  const proofs = bridge.proofs().length;

  const other = { token: "paseo_pair_other", key: generateDeviceKeypair().publicKeyB64 };
  const query = new URLSearchParams({ pair: other.token, signingKey: other.key });
  const operator = await pair.dialer.operator();
  const { registrationId } = (await onlyHost(pair.dialer))!;
  await operator.updateHost(registrationId, {
    connection: `tcp://${bridge.endpoint}?${query}`,
  });

  await waitForHost(pair.dialer, {
    status: "error",
    nextRetryAt: null,
    ...failedWith("host_key_changed"),
  });
  expect(bridge.proofs()).toHaveLength(proofs);
});

test("keeps a new host's token from it when the two are paired under another key", async () => {
  const pair = await startPair();
  const bridge = await bridgeTo(pair.listener);
  await withHostPairings(pair.dialer, (pairings) =>
    pairings.enrollPeer({
      serverId: pair.listener.serverId,
      signingKeyB64: generateDeviceKeypair().publicKeyB64,
      permissions: [],
    }),
  );

  await addHost(pair.dialer, `tcp://${bridge.endpoint}?${pairingQuery(pair)}`);

  await waitForHost(pair.dialer, {
    status: "error",
    nextRetryAt: null,
    ...failedWith("host_key_changed"),
  });
  expect(bridge.proofs()).toEqual([]);
});

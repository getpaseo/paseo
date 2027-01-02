import { mkdir } from "node:fs/promises";
import { createTempDir, removeTempDir } from "../test-utils/temp-dir.js";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { ed25519 } from "@noble/curves/ed25519.js";
import { afterEach, describe, expect, test } from "vitest";
import { join } from "node:path";
import pino from "pino";
import { WebSocket } from "ws";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import {
  ACCESS_PERMISSION_PRESETS,
  type AccessAccountEntry,
  type DaemonSessionSummary,
  type ServerInfoStatusPayload,
} from "@getpaseo/protocol/messages";
import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import { createMemoryDeviceKeyStore, generateDeviceKeypair } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { buildDeviceAuthTranscript } from "./access/index.js";
import { resolveDaemonVersion } from "./daemon-version.js";
import {
  makeOwnerIpcClient,
  makeTestDaemonClient,
  writeTestPlugin,
} from "./plugins/test-fixtures/access-e2e-harness.js";
import { createPushNotifications } from "./push/index.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "./test-utils/paseo-daemon.js";
import { hashDaemonPassword } from "./auth.js";

const DAEMON_PROTOCOL_VERSION = 1;
const WS_CLOSE_INCOMPATIBLE_PROTOCOL = 4003;
const WS_CLOSE_INVALID_HELLO = 4002;

const PNG_1X1_B64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00,
]).toString("base64");

function makeDeviceKeyPair() {
  const { secretKey, publicKey } = ed25519.keygen();
  return {
    secretKey,
    publicKeyB64: Buffer.from(publicKey).toString("base64"),
  };
}

interface SessionMessageFrame {
  type: string;
  payload: Record<string, unknown>;
}

interface RawWsSession {
  ws: WebSocket;
  serverInfo: ServerInfoStatusPayload;
  rpc: (message: Record<string, unknown>) => Promise<SessionMessageFrame>;
  nextEvent: (
    predicate: (msg: SessionMessageFrame) => boolean,
    timeoutMs?: number,
  ) => Promise<SessionMessageFrame>;
  waitForClose: () => Promise<{ code: number; reason: string }>;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function createSessionRpc(options: {
  prefix: string;
  send: (message: Record<string, unknown>) => void;
  awaitReply: (predicate: (env: SessionMessageFrame) => boolean) => Promise<SessionMessageFrame>;
}): RawWsSession["rpc"] {
  let reqCounter = 0;
  return async (message) => {
    reqCounter += 1;
    const requestId = `${options.prefix}_${reqCounter}`;
    const replyPromise = options.awaitReply(
      (env) => env.payload.requestId === requestId && env.type !== "access.accounts.changed",
    );
    options.send({ ...message, requestId });
    return replyPromise;
  };
}

function asSessionEnvelope(frame: Record<string, unknown>): SessionMessageFrame | null {
  if (frame.type !== "session") return null;
  const msg = asObject(frame.message);
  if (!msg || typeof msg.type !== "string") return null;
  return {
    type: msg.type,
    payload: asObject(msg.payload) ?? {},
  };
}

async function openRawWsSession(options: {
  url: string;
  createConnection?: () => ReturnType<typeof connect>;
  hello: Record<string, unknown>;
  secretKey?: Uint8Array;
  expectedServerId?: string;
}): Promise<RawWsSession> {
  const ws = new WebSocket(
    options.url,
    options.createConnection ? { createConnection: options.createConnection } : undefined,
  );

  const inbox: Record<string, unknown>[] = [];
  const waiters: Array<(msg: Record<string, unknown>) => boolean> = [];
  let closedInfo: { code: number; reason: string } | null = null;
  const closeWaiters: Array<(info: { code: number; reason: string }) => void> = [];

  ws.on("message", (raw) => {
    const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
    for (let idx = 0; idx < waiters.length; idx += 1) {
      if (waiters[idx]!(parsed)) {
        waiters.splice(idx, 1);
        return;
      }
    }
    inbox.push(parsed);
  });

  ws.once("close", (code, reason) => {
    closedInfo = { code, reason: reason.toString() };
    while (closeWaiters.length > 0) {
      closeWaiters.shift()!(closedInfo);
    }
  });

  const nextFrame = (
    label: string,
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs = 5_000,
  ): Promise<Record<string, unknown>> => {
    const existingIndex = inbox.findIndex(predicate);
    if (existingIndex >= 0) {
      return Promise.resolve(inbox.splice(existingIndex, 1)[0]!);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.indexOf(check);
        if (i >= 0) waiters.splice(i, 1);
        reject(
          new Error(
            `Timed out waiting for [${label}] after ${timeoutMs}ms (closed=${JSON.stringify(closedInfo)}, inbox=${JSON.stringify(inbox)})`,
          ),
        );
      }, timeoutMs);
      const check = (msg: Record<string, unknown>) => {
        if (!predicate(msg)) return false;
        clearTimeout(timer);
        resolve(msg);
        return true;
      };
      waiters.push(check);
    });
  };

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  ws.send(JSON.stringify(options.hello));

  if (options.secretKey) {
    const challenge = await nextFrame("hello.challenge", (msg) => msg.type === "hello.challenge");
    const serverId = options.expectedServerId;
    if (!serverId) {
      throw new Error("expectedServerId is required when signing hello.challenge");
    }
    const transcript = buildDeviceAuthTranscript({
      serverId,
      daemonPublicKeyB64: String(challenge.daemonPublicKeyB64 ?? ""),
      nonce: String(challenge.nonce ?? ""),
    });
    const signatureB64 = Buffer.from(ed25519.sign(transcript, options.secretKey)).toString(
      "base64",
    );
    ws.send(JSON.stringify({ type: "hello.proof", alg: "ed25519", signatureB64 }));
  }

  const serverInfoEnvelope = await nextFrame("server_info", (msg) => {
    const env = asSessionEnvelope(msg);
    return env?.type === "status" && env.payload.status === "server_info";
  });
  const serverInfoSession = asSessionEnvelope(serverInfoEnvelope)!;

  const rpc = createSessionRpc({
    prefix: "req",
    send: (message) => ws.send(JSON.stringify({ type: "session", message })),
    awaitReply: async (predicate) => {
      const frame = await nextFrame("rpc", (msg) => {
        const env = asSessionEnvelope(msg);
        return env !== null && predicate(env);
      });
      return asSessionEnvelope(frame)!;
    },
  });

  return {
    ws,
    serverInfo: serverInfoSession.payload as ServerInfoStatusPayload,
    rpc,
    nextEvent: async (predicate, timeoutMs) => {
      const frame = await nextFrame(
        "event",
        (msg) => {
          const env = asSessionEnvelope(msg);
          return env !== null && predicate(env);
        },
        timeoutMs,
      );
      return asSessionEnvelope(frame)!;
    },
    waitForClose: () =>
      closedInfo
        ? Promise.resolve(closedInfo)
        : new Promise((resolve) => closeWaiters.push(resolve)),
  };
}

/** Opens a client connection that is carried by `linkSession`, like the ones between hosts. */
async function openRoutedChannel(
  linkSession: RawWsSession,
  channelId: string,
  clientId: string,
  sessionPermissions?: string[],
) {
  const linkOpen = await linkSession.rpc({
    type: "hosts.link.open.request",
    channelId,
  });
  expect(linkOpen.type).toBe("hosts.link.open.response");
  const routeId = String(linkOpen.payload.routeId);

  const sendRouted = (payload: Record<string, unknown>) =>
    linkSession.ws.send(
      JSON.stringify({
        type: "session",
        message: {
          type: "hosts.route.frame.request",
          routeId,
          binary: false,
          data: JSON.stringify(payload),
        },
      }),
    );

  const awaitRoutedSessionMessage = async (
    predicate: (env: SessionMessageFrame) => boolean,
  ): Promise<SessionMessageFrame> => {
    let matched: SessionMessageFrame | null = null;
    await linkSession.nextEvent((msg) => {
      if (msg.type !== "hosts.route.frame" || msg.payload.subscriptionId !== routeId) {
        return false;
      }
      const inner = asSessionEnvelope(JSON.parse(String(msg.payload.data)));
      if (!inner || !predicate(inner)) {
        return false;
      }
      matched = inner;
      return true;
    });
    if (!matched) {
      throw new Error(`Expected routed session message on route ${routeId}`);
    }
    return matched;
  };

  const serverInfoFrame = awaitRoutedSessionMessage(
    (env) => env.type === "status" && env.payload.status === "server_info",
  );
  sendRouted({
    type: "hello",
    protocolVersion: DAEMON_PROTOCOL_VERSION,
    clientId,
    clientType: "browser",
    ...(sessionPermissions ? { sessionPermissions } : {}),
  });
  await serverInfoFrame;

  const send = (message: Record<string, unknown>) => sendRouted({ type: "session", message });
  const rpc = createSessionRpc({
    prefix: `routed_${clientId}`,
    send,
    awaitReply: awaitRoutedSessionMessage,
  });
  return { routeId, rpc, send };
}

async function ipcFetch(socketPath: string, path: string, method = "GET"): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath, path, method }, (res) => {
      res.resume();
      res.once("end", () => resolve(res.statusCode ?? 0));
    });
    req.once("error", reject);
    req.end();
  });
}

async function expectHelloRejected(options: {
  url: string;
  hello: Record<string, unknown>;
  secretKey?: Uint8Array;
  expectedServerId?: string;
}): Promise<{ frames: Record<string, unknown>[]; close: { code: number; reason: string } }> {
  const ws = new WebSocket(options.url);
  const frames: Record<string, unknown>[] = [];
  const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  ws.on("message", (raw) => {
    const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
    frames.push(parsed);
    if (parsed.type === "hello.challenge" && options.secretKey && options.expectedServerId) {
      const transcript = buildDeviceAuthTranscript({
        serverId: options.expectedServerId,
        daemonPublicKeyB64: String(parsed.daemonPublicKeyB64 ?? ""),
        nonce: String(parsed.nonce ?? ""),
      });
      const signatureB64 = Buffer.from(ed25519.sign(transcript, options.secretKey)).toString(
        "base64",
      );
      ws.send(JSON.stringify({ type: "hello.proof", alg: "ed25519", signatureB64 }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  ws.send(JSON.stringify(options.hello));
  const close = await closePromise;
  return { frames, close };
}

/** The accounts, and the devices on them, that this session is allowed to see. */
async function directoryOf(session: Pick<RawWsSession, "rpc">): Promise<AccessAccountEntry[]> {
  const list = await session.rpc({ type: "access.accounts.list.request" });
  return list.payload.accounts as AccessAccountEntry[];
}

function deviceLabelsOf(accounts: AccessAccountEntry[], accountId: string): string[] {
  const credentials = accounts.find((entry) => entry.id === accountId)?.credentials ?? [];
  return credentials.map((credential) => credential.label);
}

/** Finds a device's credential id, failing loudly when the fixture lacks that device. */
function credentialIdOf(accounts: AccessAccountEntry[], accountId: string, label: string): string {
  const credentials = accounts.find((entry) => entry.id === accountId)?.credentials ?? [];
  const credential = credentials.find((candidate) => candidate.label === label);
  if (!credential) {
    throw new Error(`Fixture has no device "${label}" on account ${accountId}`);
  }
  return credential.id;
}

async function expectRevokeDenied(session: Pick<RawWsSession, "rpc">, credentialId: string) {
  const denied = await session.rpc({ type: "access.credential.revoke.request", credentialId });
  expect(denied.type).toBe("rpc_error");
  expect(denied.payload.code).toBe("permission_denied");
}

/** Connects a browser device, proving its device key during the handshake. */
function connectBrowserDevice(options: {
  wsUrl: string;
  serverId: string;
  clientId: string;
  label?: string;
  device: ReturnType<typeof makeDeviceKeyPair>;
}) {
  return openRawWsSession({
    url: options.wsUrl,
    hello: {
      type: "hello",
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      clientId: options.clientId,
      clientType: "browser",
      capabilities: {
        [CLIENT_CAPS.deviceAuth]: true,
        [CLIENT_CAPS.evolvableHelloRejection]: true,
      },
      device: {
        alg: "ed25519",
        publicKeyB64: options.device.publicKeyB64,
        label: options.label ?? "Owner Laptop",
      },
    },
    secretKey: options.device.secretKey,
    expectedServerId: options.serverId,
  });
}

/** Redeems an invitation from a mobile device that proves its key during the handshake. */
function connectInvitedDevice(options: {
  wsUrl: string;
  serverId: string;
  clientId: string;
  token: string;
  label: string;
  device?: ReturnType<typeof makeDeviceKeyPair>;
}) {
  const device = options.device ?? makeDeviceKeyPair();
  return openRawWsSession({
    url: options.wsUrl,
    hello: {
      type: "hello",
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      clientId: options.clientId,
      clientType: "mobile",
      capabilities: {
        [CLIENT_CAPS.deviceAuth]: true,
        [CLIENT_CAPS.evolvableHelloRejection]: true,
      },
      invite: options.token,
      device: { alg: "ed25519", publicKeyB64: device.publicKeyB64, label: options.label },
    },
    secretKey: device.secretKey,
    expectedServerId: options.serverId,
  });
}

/** Creates an invitation and returns the token a device redeems, failing on an RPC error. */
async function createInvitationToken(
  owner: RawWsSession,
  request: Record<string, unknown>,
): Promise<string> {
  const created = await owner.rpc({ type: "access.invitation.create.request", ...request });
  const token = created.payload.token;
  if (created.type !== "access.invitation.create.response" || typeof token !== "string") {
    throw new Error(`Invitation was not created: ${JSON.stringify(created.payload)}`);
  }
  return token;
}

/** Invites a new collaborator account and returns the token its first device redeems. */
function inviteNewAccount(owner: RawWsSession, label: string): Promise<string> {
  return createInvitationToken(owner, {
    targetKind: "new_account",
    targetLabel: label,
    targetPermissions: ACCESS_PERMISSION_PRESETS.collaborator,
  });
}

/** Connects to `/ws` with a `tunnel_hello` ticket and asserts the daemon rejects it with 4401. */
async function expectTunnelRejected(wsUrl: string, ticket: string): Promise<void> {
  const tunnelWs = new WebSocket(wsUrl);
  const tunnelReject = new Promise<{ code: number }>((resolve) => {
    tunnelWs.once("close", (code) => resolve({ code }));
  });
  await new Promise<void>((resolve, reject) => {
    tunnelWs.once("open", () => resolve());
    tunnelWs.once("error", reject);
  });
  tunnelWs.send(JSON.stringify({ type: "tunnel_hello", ticket }));
  expect((await tunnelReject).code).toBe(4401);
}

/** Invites another device onto an existing account and returns the token it redeems. */
function inviteExistingAccount(owner: RawWsSession, accountId: string): Promise<string> {
  return createInvitationToken(owner, {
    targetKind: "existing_account",
    targetAccountId: accountId,
  });
}

describe("daemon accounts & admission integration", () => {
  const daemons: TestPaseoDaemon[] = [];

  afterEach(async () => {
    while (daemons.length > 0) {
      await daemons.pop()?.close();
    }
  });

  async function bootDaemon(options?: Parameters<typeof createTestPaseoDaemon>[0]) {
    const handle = await createTestPaseoDaemon(options);
    daemons.push(handle);
    return handle;
  }

  test("enforces open-mode challenge/proof without silent persistence, enrolls caller on protection, evicts unauthenticated sessions, and unifies HTTP/WS/MCP admission", async () => {
    const daemon = await bootDaemon({ mcpEnabled: true });
    const serverId = daemon.daemon.getServerId();
    const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;
    const ownerDevice = makeDeviceKeyPair();

    // 1. Connect owner remote device with device_auth in open mode -> verifies challenge/proof,
    // keeps credentials empty before protected mode is enabled.
    const ownerRemote = await connectBrowserDevice({
      wsUrl,
      serverId,
      clientId: "cid_owner_laptop",
      device: ownerDevice,
    });
    expect(ownerRemote.serverInfo.features?.daemonAccounts).toBe(true);
    expect(ownerRemote.serverInfo.currentAccount).toEqual({
      id: "owner",
      label: "Owner",
      avatarRevision: null,
    });

    const initialAccounts = await ownerRemote.rpc({ type: "access.accounts.list.request" });
    expect((initialAccounts.payload.accounts as AccessAccountEntry[])[0]?.credentials).toEqual([]);

    // 2. Connect an unauthenticated remote client AND a local owner IPC client
    const anonRemote = await openRawWsSession({
      url: wsUrl,
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_anon_web",
        clientType: "browser",
        capabilities: { [CLIENT_CAPS.evolvableHelloRejection]: true },
      },
    });
    const anonClosed = anonRemote.waitForClose();

    const ipcOwner = await openRawWsSession({
      url: "ws://localhost/ws",
      createConnection: () => connect(daemon.ownerEndpoint!),
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_ipc_desktop",
        clientType: "browser",
      },
    });
    expect(ipcOwner.serverInfo.localCredentialAuth).toBe(true);

    // 3. Turn access control on from ownerRemote -> enrolls calling device, evicts anonRemote, keeps IPC
    const policyRes = await ownerRemote.rpc({
      type: "access.policy.set.request",
      mode: "protected",
    });
    expect(policyRes.type).toBe("access.policy.set.response");
    expect(policyRes.payload.policy.mode).toBe("protected");
    expect(policyRes.payload.enrolledCredentialId).toMatch(/^cred_/);
    expect(policyRes.payload.disconnectedSessionCount).toBe(1);
    expect(await anonClosed).toMatchObject({ code: 4401 });

    // Local IPC stayed connected!
    const ipcStatus = await ipcOwner.rpc({ type: "access.status.get.request" });
    expect(ipcStatus.type).toBe("access.status.get.response");

    // 4. Unified admission across HTTP, WS bearer header, /_internal/mcp/agents, and IPC
    expect((await fetch(`http://127.0.0.1:${daemon.port}/api/health`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${daemon.port}/api/status`)).status).toBe(401);
    expect(
      (
        await fetch(`http://127.0.0.1:${daemon.port}/_internal/mcp/agents`, {
          method: "POST",
        })
      ).status,
    ).toBe(401);
    expect(await ipcFetch(daemon.ownerEndpoint!, "/api/status")).toBe(200);
    expect(await ipcFetch(daemon.ownerEndpoint!, "/_internal/mcp/agents", "POST")).not.toBe(401);

    // Remote WS bearer fails with 4401 on protected passwordless daemon
    const bearerWs = new WebSocket(wsUrl, ["paseo.bearer.not-valid"]);
    bearerWs.once("open", () =>
      bearerWs.send(
        JSON.stringify({
          type: "hello",
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          clientId: "cid_bearer",
          clientType: "browser",
          capabilities: { [CLIENT_CAPS.evolvableHelloRejection]: true },
        }),
      ),
    );
    const bearerClose = await new Promise<{ code: number }>((resolve) => {
      bearerWs.once("close", (code) => resolve({ code }));
    });
    expect(bearerClose.code).toBe(4401);

    // 5. 4-way skew:
    // Old hello_rejection-only client without device_auth hitting protected passwordless daemon -> incompatible_protocol + 4003
    const legacySkew = await expectHelloRejected({
      url: wsUrl,
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_legacy",
        clientType: "browser",
        capabilities: { [CLIENT_CAPS.helloRejection]: true },
      },
    });
    expect(legacySkew.frames).toEqual([
      { type: "hello.rejected", reason: "incompatible_protocol", accepts: [] },
    ]);
    expect(legacySkew.close.code).toBe(WS_CLOSE_INCOMPATIBLE_PROTOCOL);

    // Evolvable client without device_auth -> auth_required + 4401
    const evolvableSkew = await expectHelloRejected({
      url: wsUrl,
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_evolvable",
        clientType: "browser",
        capabilities: { [CLIENT_CAPS.evolvableHelloRejection]: true },
      },
    });
    expect(evolvableSkew.frames[0]).toMatchObject({
      type: "hello.rejected",
      reason: "auth_required",
    });
    expect(evolvableSkew.close.code).toBe(4401);

    ownerRemote.ws.close();
    ipcOwner.ws.close();
  });

  test("turning on relay authentication from a device-authenticated client enrolls its device key", async () => {
    const daemon = await bootDaemon();
    const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;
    const serverId = daemon.daemon.getServerId();
    const device = makeDeviceKeyPair();

    const owner = await connectBrowserDevice({
      wsUrl,
      serverId,
      clientId: "cid_relay_owner",
      device,
    });
    const enabled = await owner.rpc({
      type: "access.policy.set.request",
      relayRequiresAuth: true,
    });
    expect(enabled.type).toBe("access.policy.set.response");
    expect(enabled.payload.policy).toMatchObject({ mode: "open", relayRequiresAuth: true });
    expect(enabled.payload.enrolledCredentialId).toMatch(/^cred_/);

    const accounts = await owner.rpc({ type: "access.accounts.list.request" });
    expect(
      (accounts.payload.accounts as AccessAccountEntry[])[0]?.credentials?.map(
        (credential) => credential.publicKeyB64,
      ),
    ).toEqual([device.publicKeyB64]);
    owner.ws.close();
  });

  test("handles invite redemption, account redaction, live avatars/labels, and immediate multi-surface revocation", async () => {
    const daemon = await bootDaemon();
    const serverId = daemon.daemon.getServerId();
    const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;

    const ownerIpc = await openRawWsSession({
      url: "ws://localhost/ws",
      createConnection: () => connect(daemon.ownerEndpoint!),
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_owner_ipc",
        clientType: "browser",
      },
    });

    await ownerIpc.rpc({ type: "access.policy.set.request", mode: "protected" });
    const inviteRes = await ownerIpc.rpc({
      type: "access.invitation.create.request",
      targetKind: "new_account",
      targetLabel: "Alice",
      targetPermissions: ACCESS_PERMISSION_PRESETS.collaborator,
    });
    expect(inviteRes.type).toBe("access.invitation.create.response");
    const inviteToken = inviteRes.payload.token as string;

    const aliceKey = makeDeviceKeyPair();
    const alice = await openRawWsSession({
      url: wsUrl,
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_alice_phone",
        clientType: "mobile",
        capabilities: {
          [CLIENT_CAPS.deviceAuth]: true,
          [CLIENT_CAPS.evolvableHelloRejection]: true,
        },
        invite: inviteToken,
        device: { alg: "ed25519", publicKeyB64: aliceKey.publicKeyB64, label: "Alice iPhone" },
      },
      secretKey: aliceKey.secretKey,
      expectedServerId: serverId,
    });
    const aliceId = alice.serverInfo.currentAccount!.id;
    expect(alice.serverInfo.currentAccount).toEqual({
      id: expect.stringMatching(/^acc_/),
      label: "Alice",
      avatarRevision: null,
    });

    // Collaborator subscribes to directory -> sees its own devices, but no other account's devices
    // or permissions, and no invitations
    const aliceSub = await alice.rpc({ type: "access.accounts.list.request", observe: true });
    expect(aliceSub.payload.invitations).toBeUndefined();
    const aliceDirectory = aliceSub.payload.accounts as AccessAccountEntry[];
    expect(aliceDirectory.find((entry) => entry.id === aliceId)?.credentials).toEqual([
      expect.objectContaining({ accountId: aliceId, label: "Alice iPhone" }),
    ]);
    const otherAccounts = aliceDirectory.filter((entry) => entry.id !== aliceId);
    expect(otherAccounts.map((entry) => entry.id)).toContain("owner");
    expect(otherAccounts.every((entry) => entry.credentials === undefined)).toBe(true);
    expect(aliceDirectory.every((entry) => entry.permissions === undefined)).toBe(true);

    // Collaborator updates own label & avatar, receives redacted access.accounts.changed + server_info
    const labelRes = await alice.rpc({
      type: "access.account.update.request",
      label: "Alice Dev",
    });
    expect((labelRes.payload.account as AccessAccountEntry).label).toBe("Alice Dev");
    const changedEvent = await alice.nextEvent((msg) => msg.type === "access.accounts.changed");
    expect(changedEvent.payload.invitations).toBeUndefined();
    expect(
      (changedEvent.payload.accounts as AccessAccountEntry[]).find((a) => a.id === aliceId),
    ).toMatchObject({
      id: aliceId,
      label: "Alice Dev",
      credentials: [expect.objectContaining({ accountId: aliceId })],
    });
    expect(
      (changedEvent.payload.accounts as AccessAccountEntry[]).find((a) => a.id === "owner"),
    ).toEqual(expect.not.objectContaining({ credentials: expect.anything() }));
    expect(
      (changedEvent.payload.accounts as AccessAccountEntry[]).map((entry) => entry.id),
    ).toContain("owner");

    const avatarSet = await alice.rpc({
      type: "access.account.avatar.set.request",
      source: { type: "upload", data: PNG_1X1_B64 },
    });
    expect(avatarSet.payload.avatarRevision).toMatch(/^custom:/);
    const avatarGet = await ownerIpc.rpc({
      type: "access.account.avatar.get.request",
      accountId: aliceId,
    });
    expect(avatarGet.payload.avatar).toEqual({ data: PNG_1X1_B64, mimeType: "image/png" });

    // Collaborator cannot revoke owner or escalate permissions
    const forbiddenUpdate = await alice.rpc({
      type: "access.account.update.request",
      accountId: "owner",
      label: "Hacked",
    });
    expect(forbiddenUpdate.type).toBe("rpc_error");
    expect(forbiddenUpdate.payload.code).toBe("permission_denied");

    // Owner sees accountId, accountLabel, credentialId in daemon.clients.list
    const clients = await ownerIpc.rpc({ type: "daemon.clients.list.request" });
    const aliceSessionSummary = (clients.payload.sessions as DaemonSessionSummary[]).find(
      (s) => s.accountId === aliceId,
    );
    expect(aliceSessionSummary).toMatchObject({
      principalId: aliceId,
      accountId: aliceId,
      accountLabel: "Alice Dev",
    });
    expect(aliceSessionSummary?.credentialId).toMatch(/^cred_/);

    // Collaborator opens a hosts link AND creates a network tunnel ticket before revocation
    const hostLinkOpen = await alice.rpc({
      type: "hosts.link.open.request",
      channelId: "ch-alice",
    });
    expect(hostLinkOpen.type).toBe("hosts.link.open.response");

    const tunnelTicketRes = await alice.rpc({
      type: "network.tunnel.create_ticket.request",
    });
    expect(tunnelTicketRes.type).toBe("network.tunnel.create_ticket.response");
    const tunnelTicket = tunnelTicketRes.payload.ticket as string;

    // Also add a second device for Alice, connect it briefly, then disconnect it so it enters the 90s grace window
    const inviteDevice2 = await ownerIpc.rpc({
      type: "access.invitation.create.request",
      targetKind: "existing_account",
      targetAccountId: aliceId,
    });
    const aliceKey2 = makeDeviceKeyPair();
    const alice2 = await openRawWsSession({
      url: wsUrl,
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_alice_ipad",
        clientType: "mobile",
        capabilities: {
          [CLIENT_CAPS.deviceAuth]: true,
          [CLIENT_CAPS.evolvableHelloRejection]: true,
        },
        invite: inviteDevice2.payload.token,
        device: { alg: "ed25519", publicKeyB64: aliceKey2.publicKeyB64, label: "Alice iPad" },
      },
      secretKey: aliceKey2.secretKey,
      expectedServerId: serverId,
    });
    alice2.ws.close();
    await alice2.waitForClose();

    // The client closing is not the daemon noticing. Wait for the daemon to hold alice2's 90s grace
    // session with no sockets before revoking, so the revocation has to purge it.
    const aliceHasIdleSession = async () => {
      const connected = await ownerIpc.rpc({ type: "daemon.clients.list.request" });
      const sessions = connected.payload.sessions as DaemonSessionSummary[];
      return sessions.some((s) => s.accountId === aliceId && s.socketCount === 0);
    };
    await expect.poll(aliceHasIdleSession, { timeout: 10_000 }).toBe(true);

    // Owner revokes Alice's account -> immediately closes alice socket (4401), purges 90s grace session,
    // and invalidates Alice's tunnel ticket!
    const aliceClosed = alice.waitForClose();
    const revokeRes = await ownerIpc.rpc({
      type: "access.account.revoke.request",
      accountId: aliceId,
    });
    expect(revokeRes.payload.revoked).toBe(true);
    expect((await aliceClosed).code).toBe(4401);

    const afterRevokeClients = await ownerIpc.rpc({ type: "daemon.clients.list.request" });
    expect(
      (afterRevokeClients.payload.sessions as DaemonSessionSummary[]).some(
        (s) => s.accountId === aliceId,
      ),
    ).toBe(false);

    // Redeeming the revoked collaborator's tunnel ticket fails
    await expectTunnelRejected(wsUrl, tunnelTicket);

    // Connecting again, the device is one with no saved sign-in, on a host that requires an invite.
    const reconnectDenied = await expectHelloRejected({
      url: wsUrl,
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_alice_phone",
        clientType: "mobile",
        capabilities: {
          [CLIENT_CAPS.deviceAuth]: true,
          [CLIENT_CAPS.evolvableHelloRejection]: true,
        },
        device: { alg: "ed25519", publicKeyB64: aliceKey.publicKeyB64, label: "Alice iPhone" },
      },
      secretKey: aliceKey.secretKey,
      expectedServerId: serverId,
    });
    expect(reconnectDenied.frames[0]?.type).toBe("hello.challenge");
    expect(reconnectDenied.frames[1]).toMatchObject({
      type: "hello.rejected",
      reason: "auth_required",
    });
    expect(reconnectDenied.close.code).toBe(4401);

    ownerIpc.ws.close();
  });

  test("password fallback enrolls a device_auth client and admits later connects by device key", async () => {
    const daemon = await bootDaemon({
      auth: { password: hashDaemonPassword("correct-password") },
    });
    const serverId = daemon.daemon.getServerId();
    const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;
    const phoneKey = makeDeviceKeyPair();

    const first = await openRawWsSession({
      url: wsUrl,
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_owner_phone",
        clientType: "mobile",
        capabilities: {
          [CLIENT_CAPS.deviceAuth]: true,
          [CLIENT_CAPS.evolvableHelloRejection]: true,
        },
        auth: { kind: "password", password: "correct-password" },
        device: { alg: "ed25519", publicKeyB64: phoneKey.publicKeyB64, label: "Owner Phone" },
      },
      secretKey: phoneKey.secretKey,
      expectedServerId: serverId,
    });
    first.ws.close();
    await first.waitForClose();

    // Second connection without password uses the newly enrolled device credential directly
    const second = await openRawWsSession({
      url: wsUrl,
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_owner_phone",
        clientType: "mobile",
        capabilities: {
          [CLIENT_CAPS.deviceAuth]: true,
          [CLIENT_CAPS.evolvableHelloRejection]: true,
        },
        device: { alg: "ed25519", publicKeyB64: phoneKey.publicKeyB64, label: "Owner Phone" },
      },
      secretKey: phoneKey.secretKey,
      expectedServerId: serverId,
    });
    expect(second.serverInfo.currentAccount?.id).toBe("owner");
    second.ws.close();
  });

  test("a device that revokes its own credential is answered before it is disconnected", async () => {
    const daemon = await bootDaemon();
    const ownerIpc = await openRawWsSession({
      url: "ws://localhost/ws",
      createConnection: () => connect(daemon.ownerEndpoint!),
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_owner_ipc_self_revoke",
        clientType: "browser",
      },
    });
    const session = await connectInvitedDevice({
      wsUrl: `ws://127.0.0.1:${daemon.port}/ws`,
      serverId: daemon.daemon.getServerId(),
      clientId: "cid_guest_self_revoke",
      token: await inviteNewAccount(ownerIpc, "Guest"),
      label: "Guest phone",
    });
    const credentialId = session.serverInfo.currentCredentialId;
    expect(credentialId).toMatch(/^cred_/);

    const closed = session.waitForClose();
    const revoke = await session.rpc({
      type: "access.credential.revoke.request",
      credentialId,
    });
    expect(revoke.payload).toMatchObject({ credentialId, revoked: true });
    expect((await closed).code).toBe(4401);

    ownerIpc.ws.close();
  });

  test("a connection that outlives its sign-in cannot renew it by changing the policy", async () => {
    const version = resolveDaemonVersion(import.meta.url);
    const daemon = await bootDaemon({ daemonVersion: version });
    const owner = makeOwnerIpcClient(daemon.ownerEndpoint!, version, "owner");
    let device: DaemonClient | undefined;
    const database = new DatabaseSync(join(daemon.paseoHome, "paseo.db"), { timeout: 5_000 });
    try {
      await owner.connect();
      await owner.setAccessPolicy({ mode: "protected" });
      const { token } = await owner.createAccessInvitation({
        targetKind: "existing_account",
        targetAccountId: "owner",
      });
      device = makeTestDaemonClient(`ws://127.0.0.1:${daemon.port}/ws`, version, "laptop", {
        deviceKeyStore: createMemoryDeviceKeyStore(generateDeviceKeypair()),
        invite: token,
      });
      await device.connect();
      const expired = "2000-01-01T00:00:00.000Z";
      // Nothing writes an expiry yet, so the test plants one under the open connection.
      database.prepare("UPDATE device_credentials SET expires_at = ?").run(expired);

      await device.setAccessPolicy({ mode: "protected" });

      expect(database.prepare("SELECT expires_at FROM device_credentials").all()).toEqual([
        { expires_at: expired },
      ]);
    } finally {
      database.close();
      await device?.close();
      await owner.close();
    }
  });

  test("revoking one credential disconnects only that device, which then needs an invite", async () => {
    const daemon = await bootDaemon();
    const serverId = daemon.daemon.getServerId();
    const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;
    const deviceA = makeDeviceKeyPair();
    const deviceB = makeDeviceKeyPair();

    const ownerIpc = await openRawWsSession({
      url: "ws://localhost/ws",
      createConnection: () => connect(daemon.ownerEndpoint!),
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_owner_ipc_cred",
        clientType: "browser",
      },
    });
    await ownerIpc.rpc({ type: "access.policy.set.request", mode: "protected" });

    const inv1 = await ownerIpc.rpc({
      type: "access.invitation.create.request",
      targetKind: "existing_account",
      targetAccountId: "owner",
    });
    const inv2 = await ownerIpc.rpc({
      type: "access.invitation.create.request",
      targetKind: "existing_account",
      targetAccountId: "owner",
    });

    const sessionA = await openRawWsSession({
      url: wsUrl,
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_owner_dev_a",
        clientType: "mobile",
        capabilities: {
          [CLIENT_CAPS.deviceAuth]: true,
          [CLIENT_CAPS.evolvableHelloRejection]: true,
        },
        invite: inv1.payload.token,
        device: { alg: "ed25519", publicKeyB64: deviceA.publicKeyB64, label: "Device A" },
      },
      secretKey: deviceA.secretKey,
      expectedServerId: serverId,
    });
    const sessionB = await openRawWsSession({
      url: wsUrl,
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_owner_dev_b",
        clientType: "mobile",
        capabilities: {
          [CLIENT_CAPS.deviceAuth]: true,
          [CLIENT_CAPS.evolvableHelloRejection]: true,
        },
        invite: inv2.payload.token,
        device: { alg: "ed25519", publicKeyB64: deviceB.publicKeyB64, label: "Device B" },
      },
      secretKey: deviceB.secretKey,
      expectedServerId: serverId,
    });

    const clients = await ownerIpc.rpc({ type: "daemon.clients.list.request" });
    const credA = (clients.payload.sessions as DaemonSessionSummary[]).find((s) =>
      s.deviceKey?.endsWith("cid_owner_dev_a"),
    )?.credentialId as string;
    expect(credA).toMatch(/^cred_/);

    const closedA = sessionA.waitForClose();
    const revokeCred = await ownerIpc.rpc({
      type: "access.credential.revoke.request",
      credentialId: credA,
    });
    expect(revokeCred.payload.revoked).toBe(true);
    expect((await closedA).code).toBe(4401);

    // Device B remains active!
    expect((await sessionB.rpc({ type: "access.status.get.request" })).type).toBe(
      "access.status.get.response",
    );

    const deniedA = await expectHelloRejected({
      url: wsUrl,
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_owner_dev_a",
        clientType: "mobile",
        capabilities: {
          [CLIENT_CAPS.deviceAuth]: true,
          [CLIENT_CAPS.evolvableHelloRejection]: true,
        },
        device: { alg: "ed25519", publicKeyB64: deviceA.publicKeyB64, label: "Device A" },
      },
      secretKey: deviceA.secretKey,
      expectedServerId: serverId,
    });
    expect(deniedA.frames[0]?.type).toBe("hello.challenge");
    expect(deniedA.frames[1]).toMatchObject({
      type: "hello.rejected",
      reason: "auth_required",
    });
    expect(deniedA.close.code).toBe(4401);

    sessionB.ws.close();
    ownerIpc.ws.close();
  });

  test("two devices of one account that send the same clientId are revoked independently", async () => {
    const daemon = await bootDaemon();
    const serverId = daemon.daemon.getServerId();
    const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;
    const deviceA = makeDeviceKeyPair();
    const deviceB = makeDeviceKeyPair();
    const ownerIpc = await openRawWsSession({
      url: "ws://localhost/ws",
      createConnection: () => connect(daemon.ownerEndpoint!),
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_shared_ipc",
        clientType: "browser",
      },
    });
    await ownerIpc.rpc({ type: "access.policy.set.request", mode: "protected" });
    const connectDevice = async (device: ReturnType<typeof makeDeviceKeyPair>, label: string) => {
      return connectInvitedDevice({
        wsUrl,
        serverId,
        clientId: "cid_shared_between_devices",
        token: await inviteExistingAccount(ownerIpc, "owner"),
        label,
        device,
      });
    };
    const sessionA = await connectDevice(deviceA, "Device A");
    const sessionB = await connectDevice(deviceB, "Device B");

    const directory = await directoryOf(ownerIpc);

    const closedA = sessionA.waitForClose();
    await ownerIpc.rpc({
      type: "access.credential.revoke.request",
      credentialId: credentialIdOf(directory, "owner", "Device A"),
    });
    expect((await closedA).code).toBe(4401);
    expect((await sessionB.rpc({ type: "access.status.get.request" })).type).toBe(
      "access.status.get.response",
    );

    const closedB = sessionB.waitForClose();
    await ownerIpc.rpc({
      type: "access.credential.revoke.request",
      credentialId: credentialIdOf(directory, "owner", "Device B"),
    });
    expect((await closedB).code).toBe(4401);

    ownerIpc.ws.close();
  });

  test("a collaborator lists a host's plugins and reads its registry, and is refused every change to them", async () => {
    const version = resolveDaemonVersion(import.meta.url);
    const pluginDir = await writeTestPlugin(
      "shared",
      version,
      "export default function contribute() {\n  return () => {};\n}\n",
    );
    const listing = {
      id: "acme/notes",
      name: "Notes",
      description: "Test notes plugin",
      categories: [],
      author: { github: "acme" },
      repository: { url: "https://github.com/acme/notes" },
      artifact: {
        kind: "git",
        remote: "https://github.com/acme/notes.git",
        commit: "a".repeat(40),
      },
      media: [],
      submittedAt: "2026-10-01T00:00:00.000Z",
      reviewedAt: "2026-10-02T00:00:00.000Z",
      updatedAt: "2026-10-02T00:00:00.000Z",
      publishedAt: "2026-10-02T00:00:00.000Z",
    };
    const registryDocuments: Record<string, unknown> = {
      "/index.json": {
        schemaVersion: 1,
        generatedAt: "2026-10-02T00:00:00.000Z",
        registry: { name: "Test", url: "http://registry.test" },
        categories: [],
        plugins: [listing],
        featured: [],
      },
      "/plugins/acme/notes.json": { ...listing, readme: "# Notes" },
    };
    const registryServer = createServer((req, res) => {
      const doc = req.url ? registryDocuments[req.url] : undefined;
      if (!doc) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(doc));
    });
    const closeRegistryServer = () =>
      registryServer.listening
        ? new Promise<void>((resolve) => registryServer.close(() => resolve()))
        : Promise.resolve();
    const clients: DaemonClient[] = [];
    const connected = async (client: DaemonClient) => {
      clients.push(client);
      await client.connect();
      return client;
    };
    try {
      await new Promise<void>((resolve, reject) => {
        registryServer.once("error", reject);
        registryServer.listen(0, "127.0.0.1", () => {
          registryServer.off("error", reject);
          resolve();
        });
      });
      const registryAddress = registryServer.address();
      if (!registryAddress || typeof registryAddress === "string") {
        throw new Error("Missing registry server address");
      }
      const daemon = await bootDaemon({
        daemonVersion: version,
        pluginsEnabled: true,
        pluginRegistryUrl: `http://127.0.0.1:${registryAddress.port}/`,
      });
      const owner = await connected(makeOwnerIpcClient(daemon.ownerEndpoint!, version, "owner"));
      await owner.installDirectoryPlugin(pluginDir);
      const signIn = async (label: string, permissions: readonly DaemonPermission[]) => {
        const { token } = await owner.createAccessInvitation({
          targetKind: "new_account",
          targetLabel: label,
          targetPermissions: [...permissions],
        });
        return connected(
          makeTestDaemonClient(`ws://127.0.0.1:${daemon.port}/ws`, version, label, {
            deviceKeyStore: createMemoryDeviceKeyStore(generateDeviceKeypair()),
            invite: token,
          }),
        );
      };

      const collaborator = await signIn("Collaborator", ACCESS_PERMISSION_PRESETS.collaborator);
      const installed = await owner.listPlugins();
      const registryIndex = await owner.listPluginRegistry();
      const registryDetail = await owner.getRegistryPlugin("acme/notes");
      expect(await collaborator.listPlugins()).toEqual(installed);
      expect(await collaborator.listPluginRegistry()).toEqual(registryIndex);
      expect(await collaborator.getRegistryPlugin("acme/notes")).toEqual(registryDetail);
      // Either permission alone is enough to list plugins and read the registry.
      const reader = await signIn("Reader", ["daemon.read"]);
      expect(await reader.listPlugins()).toEqual(installed);
      expect(await reader.listPluginRegistry()).toEqual(registryIndex);
      expect(await reader.getRegistryPlugin("acme/notes")).toEqual(registryDetail);
      const manager = await signIn("Manager", ["daemon.manage"]);
      expect(await manager.listPlugins()).toEqual(installed);
      expect(await manager.listPluginRegistry()).toEqual(registryIndex);
      expect(await manager.getRegistryPlugin("acme/notes")).toEqual(registryDetail);

      const changes: Record<string, () => Promise<unknown>> = {
        installDirectory: () => collaborator.installDirectoryPlugin(pluginDir),
        inspectDirectory: () => collaborator.inspectDirectoryPlugin(pluginDir),
        installSource: () => collaborator.installPluginSource({ source: pluginDir }),
        sourceStatus: () => collaborator.getPluginSourceStatus(),
        updatePreview: () => collaborator.previewPluginUpdates(),
        updateApply: () =>
          collaborator.applyPluginUpdates([
            {
              id: "shared",
              expected: {
                identity: { kind: "directory", path: pluginDir },
                installationRoot: pluginDir,
                revision: "0",
              },
              target: { kind: "git", commit: "0".repeat(40) },
            },
          ]),
        updateSources: () => collaborator.updatePluginSources(),
        logs: () => collaborator.getPluginLogs("shared"),
        reload: () => collaborator.reloadPlugin("shared"),
        disable: () => collaborator.disablePlugin("shared"),
        enable: () => collaborator.enablePlugin("shared"),
        setRequired: () => collaborator.setPluginRequired("shared", true),
        remove: () => collaborator.removePlugin("shared"),
      };
      for (const [name, change] of Object.entries(changes)) {
        await expect(change(), name).rejects.toMatchObject({ code: "access_denied" });
      }
      expect(await owner.listPlugins()).toMatchObject([{ id: "shared", enabled: true }]);

      const outsider = await signIn("Outsider", ["workspace.read"]);
      await expect(outsider.getPluginCatalog()).rejects.toMatchObject({ code: "access_denied" });
      await expect(outsider.listPlugins()).rejects.toMatchObject({ code: "access_denied" });
      await expect(outsider.listPluginRegistry()).rejects.toMatchObject({ code: "access_denied" });
      await expect(outsider.getRegistryPlugin("acme/notes")).rejects.toMatchObject({
        code: "access_denied",
      });
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      await closeRegistryServer();
    }
  });

  test("a collaborator revokes its own device, and nobody else's, over the wire", async () => {
    const daemon = await bootDaemon();
    const serverId = daemon.daemon.getServerId();
    const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;
    const ownerIpc = await openRawWsSession({
      url: "ws://localhost/ws",
      createConnection: () => connect(daemon.ownerEndpoint!),
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_self_revoke_ipc",
        clientType: "browser",
      },
    });
    await ownerIpc.rpc({ type: "access.policy.set.request", mode: "protected" });
    const connectDevice = (token: string, label: string) =>
      connectInvitedDevice({ wsUrl, serverId, clientId: `cid_${label}`, token, label });

    const phone = await connectDevice(await inviteNewAccount(ownerIpc, "Alice"), "Phone");
    const aliceId = phone.serverInfo.currentAccount!.id;
    const tablet = await connectDevice(await inviteExistingAccount(ownerIpc, aliceId), "Tablet");
    const bob = await connectDevice(await inviteNewAccount(ownerIpc, "Bob"), "Bob Phone");
    const bobId = bob.serverInfo.currentAccount!.id;

    const aliceDirectory = await directoryOf(phone);
    expect(deviceLabelsOf(aliceDirectory, aliceId).sort()).toEqual(["Phone", "Tablet"]);
    const tabletCredentialId = credentialIdOf(aliceDirectory, aliceId, "Tablet");
    const bobCredentialId = credentialIdOf(await directoryOf(ownerIpc), bobId, "Bob Phone");

    await expectRevokeDenied(phone, bobCredentialId);
    await expectRevokeDenied(phone, "cred_does_not_exist");
    expect((await bob.rpc({ type: "access.status.get.request" })).type).toBe(
      "access.status.get.response",
    );

    const tabletClosed = tablet.waitForClose();
    const revoked = await phone.rpc({
      type: "access.credential.revoke.request",
      credentialId: tabletCredentialId,
    });
    expect(revoked.type).toBe("access.credential.revoke.response");
    expect(revoked.payload.revoked).toBe(true);
    expect((await tabletClosed).code).toBe(4401);
    expect(deviceLabelsOf(await directoryOf(phone), aliceId)).toEqual(["Phone"]);

    phone.ws.close();
    bob.ws.close();
    ownerIpc.ws.close();
  });

  test("a password connection that reuses a device's clientId is separate from the device's session", async () => {
    const daemon = await bootDaemon({
      auth: { password: hashDaemonPassword("correct-password") },
    });
    const serverId = daemon.daemon.getServerId();
    const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;
    const phoneKey = makeDeviceKeyPair();
    const capabilities = {
      [CLIENT_CAPS.deviceAuth]: true,
      [CLIENT_CAPS.evolvableHelloRejection]: true,
    };
    const device = { alg: "ed25519", publicKeyB64: phoneKey.publicKeyB64, label: "Owner Phone" };
    const hello = (extra: Record<string, unknown>) => ({
      type: "hello",
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      clientId: "cid_resume_phone",
      clientType: "mobile",
      capabilities,
      ...extra,
    });

    const ownerIpc = await openRawWsSession({
      url: "ws://localhost/ws",
      createConnection: () => connect(daemon.ownerEndpoint!),
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_resume_ipc",
        clientType: "browser",
      },
    });
    const connectedPhoneCredentialIds = async () => {
      const clients = await ownerIpc.rpc({ type: "daemon.clients.list.request" });
      return (clients.payload.sessions as DaemonSessionSummary[])
        .filter((session) => session.deviceKey?.endsWith("cid_resume_phone"))
        .filter((session) => session.socketCount > 0)
        .map((session) => session.credentialId ?? null);
    };

    const enrolling = await openRawWsSession({
      url: wsUrl,
      hello: hello({ auth: { kind: "password", password: "correct-password" }, device }),
      secretKey: phoneKey.secretKey,
      expectedServerId: serverId,
    });
    enrolling.ws.close();
    await enrolling.waitForClose();

    const byDeviceKey = await openRawWsSession({
      url: wsUrl,
      hello: hello({ device }),
      secretKey: phoneKey.secretKey,
      expectedServerId: serverId,
    });
    const [enrolledCredentialId] = await connectedPhoneCredentialIds();
    expect(enrolledCredentialId).toMatch(/^cred_/);
    const deviceClosed = byDeviceKey.waitForClose();

    // The password connection proves no device, so it never takes over the device's session.
    const byPassword = await openRawWsSession({
      url: wsUrl,
      hello: hello({ auth: { kind: "password", password: "correct-password" } }),
    });
    expect(await connectedPhoneCredentialIds()).toEqual(
      expect.arrayContaining([enrolledCredentialId, null]),
    );

    // Revoking the device credential evicts the device socket and keeps the password session.
    await ownerIpc.rpc({
      type: "access.credential.revoke.request",
      credentialId: enrolledCredentialId,
    });
    expect((await deviceClosed).code).toBe(4401);
    expect((await byPassword.rpc({ type: "access.status.get.request" })).type).toBe(
      "access.status.get.response",
    );

    byPassword.ws.close();
    ownerIpc.ws.close();
  });

  describe("open-mode sockets that share a clientId", () => {
    const capabilities = {
      [CLIENT_CAPS.deviceAuth]: true,
      [CLIENT_CAPS.evolvableHelloRejection]: true,
    };
    const sharedClientId = "cid_shared_in_open_mode";

    async function connectOpenModeSocket(
      daemon: TestPaseoDaemon,
      device?: ReturnType<typeof makeDeviceKeyPair>,
      deviceLabel = "Open Mode Laptop",
    ) {
      return openRawWsSession({
        url: `ws://127.0.0.1:${daemon.port}/ws`,
        hello: {
          type: "hello",
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          clientId: sharedClientId,
          clientType: "browser",
          capabilities,
          ...(device
            ? {
                device: {
                  alg: "ed25519",
                  publicKeyB64: device.publicKeyB64,
                  label: deviceLabel,
                },
              }
            : {}),
        },
        ...(device
          ? { secretKey: device.secretKey, expectedServerId: daemon.daemon.getServerId() }
          : {}),
      });
    }

    test("enabling protection keeps the socket that proved the key and closes the one that did not", async () => {
      const daemon = await bootDaemon();
      const device = makeDeviceKeyPair();
      const unproven = await connectOpenModeSocket(daemon);
      const unprovenClosed = unproven.waitForClose();
      const proven = await connectOpenModeSocket(daemon, device);

      const policy = await proven.rpc({ type: "access.policy.set.request", mode: "protected" });

      expect(policy.payload.enrolledCredentialId).toMatch(/^cred_/);
      expect(policy.payload.disconnectedSessionCount).toBe(1);
      expect((await unprovenClosed).code).toBe(4401);
      expect((await proven.rpc({ type: "access.status.get.request" })).type).toBe(
        "access.status.get.response",
      );
      proven.ws.close();
    });

    test("a socket that did not prove the key cannot take the key away from the one that did", async () => {
      const daemon = await bootDaemon();
      const device = makeDeviceKeyPair();
      const proven = await connectOpenModeSocket(daemon, device);
      const unproven = await connectOpenModeSocket(daemon);
      const unprovenClosed = unproven.waitForClose();

      const policy = await proven.rpc({ type: "access.policy.set.request", mode: "protected" });

      expect(policy.type).toBe("access.policy.set.response");
      expect(policy.payload.enrolledCredentialId).toMatch(/^cred_/);
      expect((await unprovenClosed).code).toBe(4401);
      proven.ws.close();
    });

    test("a device renamed before protection is enabled is enrolled under its new name", async () => {
      const daemon = await bootDaemon();
      const device = makeDeviceKeyPair();
      const original = await connectOpenModeSocket(daemon, device, "Old Name");
      const renamed = await connectOpenModeSocket(daemon, device, "New Name");

      await renamed.rpc({ type: "access.policy.set.request", mode: "protected" });

      expect(deviceLabelsOf(await directoryOf(renamed), "owner")).toEqual(["New Name"]);
      original.ws.close();
      renamed.ws.close();
    });

    test("revoking the enrolled credential closes every socket that proved the key, including a reconnect", async () => {
      const daemon = await bootDaemon();
      const device = makeDeviceKeyPair();
      const first = await connectOpenModeSocket(daemon, device);
      const policy = await first.rpc({ type: "access.policy.set.request", mode: "protected" });
      const enrolledCredentialId = policy.payload.enrolledCredentialId as string;
      const second = await connectOpenModeSocket(daemon, device);
      const firstClosed = first.waitForClose();
      const secondClosed = second.waitForClose();

      const ownerIpc = await openRawWsSession({
        url: "ws://localhost/ws",
        createConnection: () => connect(daemon.ownerEndpoint!),
        hello: {
          type: "hello",
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          clientId: "cid_open_mode_revoker",
          clientType: "browser",
        },
      });
      await ownerIpc.rpc({
        type: "access.credential.revoke.request",
        credentialId: enrolledCredentialId,
      });

      expect((await firstClosed).code).toBe(4401);
      expect((await secondClosed).code).toBe(4401);
      ownerIpc.ws.close();
    });
  });

  test("a hello with a blank clientId is refused before it can use up an invitation", async () => {
    const daemon = await bootDaemon();
    const serverId = daemon.daemon.getServerId();
    const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;
    const ownerIpc = await openRawWsSession({
      url: "ws://localhost/ws",
      createConnection: () => connect(daemon.ownerEndpoint!),
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_blank_ipc",
        clientType: "browser",
      },
    });
    await ownerIpc.rpc({ type: "access.policy.set.request", mode: "protected" });
    const invitation = await ownerIpc.rpc({
      type: "access.invitation.create.request",
      targetKind: "new_account",
      targetLabel: "Blank",
      targetPermissions: ACCESS_PERMISSION_PRESETS.collaborator,
    });
    const deviceKey = makeDeviceKeyPair();
    const hello = (clientId: string) => ({
      type: "hello",
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      clientId,
      clientType: "mobile",
      capabilities: {
        [CLIENT_CAPS.deviceAuth]: true,
        [CLIENT_CAPS.evolvableHelloRejection]: true,
      },
      invite: invitation.payload.token,
      device: { alg: "ed25519", publicKeyB64: deviceKey.publicKeyB64, label: "Blank phone" },
    });

    const refused = await expectHelloRejected({
      url: wsUrl,
      hello: hello("   "),
      secretKey: deviceKey.secretKey,
      expectedServerId: serverId,
    });
    expect(refused.close.code).toBe(WS_CLOSE_INVALID_HELLO);

    const paired = await openRawWsSession({
      url: wsUrl,
      hello: hello("cid_blank_retry"),
      secretKey: deviceKey.secretKey,
      expectedServerId: serverId,
    });
    expect(paired.serverInfo.currentAccount?.label).toBe("Blank");

    paired.ws.close();
    ownerIpc.ws.close();
  });

  test("one account edit sends each directory observer one update", async () => {
    const daemon = await bootDaemon();
    const ownerIpc = await openRawWsSession({
      url: "ws://localhost/ws",
      createConnection: () => connect(daemon.ownerEndpoint!),
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_observer_ipc",
        clientType: "browser",
      },
    });
    await ownerIpc.rpc({ type: "access.accounts.list.request", observe: true });
    const ownerLabelIn = (frame: SessionMessageFrame) =>
      (frame.payload.accounts as AccessAccountEntry[]).find((entry) => entry.id === "owner")?.label;
    const isDirectoryUpdate = (frame: SessionMessageFrame) =>
      frame.type === "access.accounts.changed";

    await ownerIpc.rpc({ type: "access.account.update.request", label: "First" });
    expect(ownerLabelIn(await ownerIpc.nextEvent(isDirectoryUpdate))).toBe("First");
    // A second update for the same edit would be the next one delivered, still labelled First.
    await ownerIpc.rpc({ type: "access.account.update.request", label: "Second" });
    expect(ownerLabelIn(await ownerIpc.nextEvent(isDirectoryUpdate))).toBe("Second");

    ownerIpc.ws.close();
  });

  test("tells unauthenticated clients to use device_auth, invite, or password", async () => {
    const protectedDaemon = await bootDaemon();
    const ownerIpc = await openRawWsSession({
      url: "ws://localhost/ws",
      createConnection: () => connect(protectedDaemon.ownerEndpoint!),
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_accepts_ipc",
        clientType: "browser",
      },
    });
    await ownerIpc.rpc({ type: "access.policy.set.request", mode: "protected" });

    const rejectedWithoutPassword = await expectHelloRejected({
      url: `ws://127.0.0.1:${protectedDaemon.port}/ws`,
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_accepts_anon",
        clientType: "browser",
        capabilities: { [CLIENT_CAPS.evolvableHelloRejection]: true },
      },
    });
    expect(rejectedWithoutPassword.frames[0]).toMatchObject({
      type: "hello.rejected",
      reason: "auth_required",
      accepts: ["device_auth", "invite"],
    });
    ownerIpc.ws.close();

    const passwordDaemon = await bootDaemon({
      auth: { password: hashDaemonPassword("correct-password") },
    });
    const withPassword = await expectHelloRejected({
      url: `ws://127.0.0.1:${passwordDaemon.port}/ws`,
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_accepts_anon_pw",
        clientType: "browser",
        capabilities: {
          [CLIENT_CAPS.deviceAuth]: true,
          [CLIENT_CAPS.evolvableHelloRejection]: true,
        },
        device: { alg: "ed25519", publicKeyB64: "not-a-key", label: "Bad" },
      },
    });
    expect(withPassword.frames[0]).toMatchObject({
      type: "hello.rejected",
      reason: "invalid_credential",
      accepts: ["password", "device_auth", "invite"],
    });
  });

  test("stamps each person's prompt with the account that sent it, across direct, steered, queued and restart, and never takes an author from the wire", async () => {
    const root = await createTempDir("paseo-attribution-", { cleanup: "manual" });
    const workDir = join(root, "work");
    await mkdir(workDir, { recursive: true });
    let holdTurns = false;
    let releaseTurns = () => {};
    const turnsReleased = new Promise<void>((resolve) => {
      releaseTurns = resolve;
    });
    const turnsReachedCompletion: string[] = [];
    const steeredPrompts: string[] = [];
    const agentClients = createTestAgentClients({
      // A turn that is held keeps running, so later prompts steer or queue behind it.
      beforeTurnComplete: async (prompt) => {
        turnsReachedCompletion.push(String(prompt));
        if (holdTurns) await turnsReleased;
      },
      steerActiveTurn: async (prompt) => {
        steeredPrompts.push(String(prompt));
        return { status: "accepted" };
      },
    });
    const options = { paseoHomeRoot: root, workDir, cleanup: false, agentClients };
    const closeDaemon = async (handle: TestPaseoDaemon) => {
      daemons.splice(daemons.indexOf(handle), 1);
      await handle.close();
    };
    try {
      const daemon = await bootDaemon(options);
      const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;
      const owner = await openRawWsSession({
        url: "ws://localhost/ws",
        createConnection: () => connect(daemon.ownerEndpoint!),
        hello: {
          type: "hello",
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          clientId: "cid_owner_ipc",
          clientType: "browser",
        },
      });
      await owner.rpc({ type: "access.policy.set.request", mode: "protected" });
      const invite = await owner.rpc({
        type: "access.invitation.create.request",
        targetKind: "new_account",
        targetLabel: "Alex",
        targetPermissions: ACCESS_PERMISSION_PRESETS.collaborator,
      });
      const alexKey = makeDeviceKeyPair();
      const alex = await openRawWsSession({
        url: wsUrl,
        hello: {
          type: "hello",
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          clientId: "cid_alex_phone",
          clientType: "mobile",
          capabilities: {
            [CLIENT_CAPS.deviceAuth]: true,
            [CLIENT_CAPS.evolvableHelloRejection]: true,
          },
          invite: invite.payload.token,
          device: { alg: "ed25519", publicKeyB64: alexKey.publicKeyB64, label: "Alex iPhone" },
        },
        secretKey: alexKey.secretKey,
        expectedServerId: daemon.daemon.getServerId(),
      });
      const alexAvatar = await alex.rpc({
        type: "access.account.avatar.set.request",
        source: { type: "upload", data: PNG_1X1_B64 },
      });
      const alexAuthor = {
        accountId: alex.serverInfo.currentAccount!.id,
        label: "Alex",
        avatarRevision: alexAvatar.payload.avatarRevision,
      };
      expect(alexAuthor.avatarRevision).toMatch(/^custom:/);
      const ownerAuthor = { accountId: "owner", label: "Owner", avatarRevision: null };

      const created = await owner.rpc({
        type: "create_agent_request",
        config: { provider: "codex", cwd: workDir },
        initialPrompt: "owner initial",
        clientMessageId: "m-owner-initial",
      });
      const agentId = (created.payload.agent as { id: string }).id;
      const peer = await owner.rpc({
        type: "create_agent_request",
        config: { provider: "claude", cwd: workDir },
      });
      const peerId = (peer.payload.agent as { id: string }).id;

      const statusOf = async (session: RawWsSession) => {
        const fetched = await session.rpc({ type: "fetch_agent_request", agentId });
        return (fetched.payload.agent as { status: string } | null)?.status;
      };
      const promptsOf = async (session: RawWsSession) => {
        const timeline = await session.rpc({
          type: "fetch_agent_timeline_request",
          agentId,
          direction: "tail",
          projection: "projected",
          limit: 0,
        });
        const entries = timeline.payload.entries as Array<{ item: Record<string, unknown> }>;
        return {
          people: Object.fromEntries(
            entries
              .map(({ item }) => item)
              .filter((item) => item.type === "user_message")
              .map((item) => [item.text, item.author]),
          ),
          agents: entries
            .map(({ item }) => item)
            .filter((item) => item.type === "tool_call" && item.agentMessage),
        };
      };
      const send = async (
        session: RawWsSession,
        message: Record<string, unknown>,
      ): Promise<Record<string, unknown>> => {
        const response = await session.rpc({
          type: "send_agent_message_request",
          agentId,
          ...message,
        });
        expect(response.type).toBe("send_agent_message_response");
        expect(response.payload).toMatchObject({ accepted: true, error: null });
        return response.payload;
      };
      const expectedPeople = {
        "owner initial": ownerAuthor,
        "alex direct": alexAuthor,
        "owner steer": ownerAuthor,
        "alex queued": alexAuthor,
        "owner queued": ownerAuthor,
        "alex unnamed": alexAuthor,
      };

      // The initial turn is over before any turn is held, so the held turn is the direct one.
      const reachedCompletion = (text: string) =>
        turnsReachedCompletion.some((prompt) => prompt.includes(text));
      await expect.poll(() => reachedCompletion("owner initial"), { timeout: 10_000 }).toBe(true);
      await expect.poll(() => statusOf(owner), { timeout: 10_000 }).toBe("idle");
      holdTurns = true;

      await send(alex, { text: "alex direct", messageId: "m-alex-direct" });
      await expect.poll(() => reachedCompletion("alex direct"), { timeout: 10_000 }).toBe(true);
      expect(await statusOf(owner)).toBe("running");

      await send(owner, {
        text: "owner steer",
        messageId: "m-owner-steer",
        activeTurnBehavior: "steer",
      });
      expect(steeredPrompts).toHaveLength(1);
      expect(steeredPrompts[0]).toContain("owner steer");
      // The steer joined the held turn instead of starting its own.
      expect(reachedCompletion("owner steer")).toBe(false);

      const queuedByAlex = await send(alex, {
        text: "alex queued",
        messageId: "m-alex-queued",
        activeTurnBehavior: "queue",
        // A client names no author: the daemon takes it from the connection that sent the message.
        author: { accountId: "owner", label: "Owner", avatarRevision: null },
      });
      expect(queuedByAlex.deliveryStatus).toBe("queued");
      const queuedByOwner = await send(owner, {
        text: "owner queued",
        messageId: "m-owner-queued",
        activeTurnBehavior: "queue",
      });
      expect(queuedByOwner.deliveryStatus).toBe("queued");
      // An empty id reads as no id, so the message is still attributed to its sender.
      const queuedUnnamed = await send(alex, {
        text: "alex unnamed",
        messageId: "",
        activeTurnBehavior: "queue",
      });
      expect(queuedUnnamed.deliveryStatus).toBe("queued");
      await send(owner, {
        text: "from a peer",
        messageId: "m-peer",
        sourceAgentId: peerId,
        activeTurnBehavior: "steer",
      });

      holdTurns = false;
      releaseTurns();
      await expect
        .poll(async () => (await promptsOf(owner)).people, { timeout: 10_000 })
        .toEqual(expectedPeople);
      const live = await promptsOf(alex);
      expect(live.people).toEqual(expectedPeople);
      expect(live.agents).toEqual([
        expect.objectContaining({
          agentMessage: expect.objectContaining({ sender: { id: peerId } }),
        }),
      ]);

      owner.ws.close();
      alex.ws.close();
      await closeDaemon(daemon);

      const restarted = await bootDaemon({ ...options, paseoHomeRoot: root });
      const ownerAgain = await openRawWsSession({
        url: "ws://localhost/ws",
        createConnection: () => connect(restarted.ownerEndpoint!),
        hello: {
          type: "hello",
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          clientId: "cid_owner_ipc_again",
          clientType: "browser",
        },
      });
      expect((await promptsOf(ownerAgain)).people).toEqual(expectedPeople);
      ownerAgain.ws.close();
    } finally {
      // A failed assertion must not leave a turn held or a daemon holding the files it removes.
      releaseTurns();
      while (daemons.length > 0) {
        await closeDaemon(daemons[0]!);
      }
      await removeTempDir(root);
    }
  }, 60_000);

  test("access.session.evict disconnects with 4401, closes routed hostLink channels, revokes tunnels, and cancels reconnect grace", async () => {
    const daemon = await bootDaemon();
    const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;
    const serverId = daemon.daemon.getServerId();

    const ownerDevice = makeDeviceKeyPair();
    const owner = await connectBrowserDevice({
      wsUrl,
      serverId,
      clientId: "cid_owner_evict",
      device: ownerDevice,
    });
    await owner.rpc({ type: "access.policy.set.request", mode: "protected" });

    // Restricted routed session on an owner link cannot list or revoke the owner's credentials
    const restrictedOwnerRoute = await openRoutedChannel(
      owner,
      "ch-owner-restricted",
      "cid_restricted_routed",
      ["workspace.read"],
    );
    const ownerCredId = credentialIdOf(await directoryOf(owner), "owner", "Owner Laptop");
    const restrictedAccounts = await directoryOf(restrictedOwnerRoute);
    const restrictedOwnerEntry = restrictedAccounts.find((entry) => entry.id === "owner");
    expect(restrictedOwnerEntry).toBeDefined();
    expect(restrictedOwnerEntry?.credentials).toBeUndefined();
    await expectRevokeDenied(restrictedOwnerRoute, ownerCredId);

    const extRes = await owner.rpc({
      type: "access.account.upsert_external.request",
      provider: "okta",
      subject: "evict_user",
      label: "Evictee",
      permissions: ["workspace.read", "workspace.write", "tunnel.manage"],
    });
    const extAccountId = (extRes.payload.account as AccessAccountEntry).id;
    const inviteToken = await inviteExistingAccount(owner, extAccountId);
    const extDevice = makeDeviceKeyPair();
    const ext = await connectInvitedDevice({
      wsUrl,
      serverId,
      clientId: "cid_ext_evict",
      device: extDevice,
      token: inviteToken,
      label: "Invited Device",
    });

    // Open a routed channel on ext's hostLink and create a network tunnel ticket
    await openRoutedChannel(ext, "ch-ext-evict", "cid_ext_routed");
    const ticketRes = await ext.rpc({ type: "network.tunnel.create_ticket.request" });
    expect(ticketRes.type).toBe("network.tunnel.create_ticket.response");
    const tunnelTicket = String(ticketRes.payload.ticket);

    const clientsList = await owner.rpc({ type: "daemon.clients.list.request" });
    const sessionsBefore = clientsList.payload.sessions as DaemonSessionSummary[];
    const extSessionSummary = sessionsBefore.find((s) => s.accountId === extAccountId);
    expect(extSessionSummary).toBeDefined();
    expect(extSessionSummary?.servesHostLink).toBe(true);
    const routedSessionBefore = sessionsBefore.find(
      (s) => s.viaSessionId === extSessionSummary!.sessionId,
    );
    expect(routedSessionBefore).toBeDefined();

    // Evict live session -> closes WS with 4401, closes routed channel session, and revokes tunnel
    const closePromise = ext.waitForClose();
    const evictRes = await owner.rpc({
      type: "access.session.evict.request",
      sessionId: extSessionSummary!.sessionId,
    });
    expect(evictRes.type).toBe("access.session.evict.response");
    expect(evictRes.payload.evicted).toBe(1);
    await expect(closePromise).resolves.toMatchObject({ code: 4401 });

    const hasExtOrRoutedSession = async () => {
      const list = await owner.rpc({ type: "daemon.clients.list.request" });
      const sessions = list.payload.sessions as DaemonSessionSummary[];
      return sessions.some(
        (s) =>
          s.sessionId === extSessionSummary!.sessionId ||
          s.sessionId === routedSessionBefore!.sessionId,
      );
    };
    await expect.poll(hasExtOrRoutedSession, { timeout: 10_000 }).toBe(false);

    // Redeeming the evicted session's network tunnel ticket is rejected
    await expectTunnelRejected(wsUrl, tunnelTicket);

    // Reconnect ext, disconnect socket to enter 90s reconnect-grace window, then evict by accountId
    const ext2 = await connectBrowserDevice({
      wsUrl,
      serverId,
      clientId: "cid_ext_evict",
      label: "Invited Device",
      device: extDevice,
    });
    const clientsList2 = await owner.rpc({ type: "daemon.clients.list.request" });
    const oldSessionId = (clientsList2.payload.sessions as DaemonSessionSummary[]).find(
      (s) => s.accountId === extAccountId,
    )!.sessionId;

    const graceClose = ext2.waitForClose();
    ext2.ws.close();
    await graceClose;

    const hasGraceSession = async () => {
      const list = await owner.rpc({ type: "daemon.clients.list.request" });
      const sessions = list.payload.sessions as DaemonSessionSummary[];
      return sessions.some((s) => s.accountId === extAccountId && s.socketCount === 0);
    };
    await expect.poll(hasGraceSession, { timeout: 10_000 }).toBe(true);

    // Session is in reconnect grace; evict({ accountId }) cancels the grace timer and removes it
    const evictGrace = await owner.rpc({
      type: "access.session.evict.request",
      accountId: extAccountId,
    });
    expect(evictGrace.payload.evicted).toBe(1);

    // Reconnecting with the same clientId gets a fresh sessionId (grace session was purged)
    const ext3 = await connectBrowserDevice({
      wsUrl,
      serverId,
      clientId: "cid_ext_evict",
      label: "Invited Device",
      device: extDevice,
    });
    const clientsList3 = await owner.rpc({ type: "daemon.clients.list.request" });
    const newSessionId = (clientsList3.payload.sessions as DaemonSessionSummary[]).find(
      (s) => s.accountId === extAccountId,
    )!.sessionId;
    expect(newSessionId).not.toBe(oldSessionId);

    ext3.ws.close();
    owner.ws.close();
  });

  test("a routed session's own scope limits the phone it registers, also after activity on it", async () => {
    const home = await createTempDir("paseo-routed-phone-");
    const deliveries: string[][] = [];
    const daemon = await bootDaemon({
      pushNotifications: createPushNotifications({
        logger: pino({ level: "silent" }),
        filePath: join(home, "push-tokens.json"),
        deliver: async (tokens) => deliveries.push([...tokens].sort()),
      }),
    });
    const [allowedDir, otherDir] = [join(home, "allowed"), join(home, "other")];
    await Promise.all([mkdir(allowedDir), mkdir(otherDir)]);
    const phone = "ExponentPushToken[routed]";
    const ownerPhone = "ExponentPushToken[owner]";

    const owner = makeOwnerIpcClient(
      daemon.ownerEndpoint!,
      resolveDaemonVersion(import.meta.url),
      "owner",
    );
    await owner.connect();
    owner.registerPushToken(ownerPhone);
    const link = await openRawWsSession({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_link",
        clientType: "browser",
      },
    });
    const routed = await openRoutedChannel(link, "ch-phone", "cid_routed_phone");
    // Requests on one connection are handled in order, so a reply proves the earlier ones were.
    const handled = () => routed.rpc({ type: "daemon.clients.list.request" });
    routed.send({ type: "register_push_token", token: phone });
    await handled();

    const { sessions } = await owner.listConnectedClients({ includeInternal: true });
    const routedSession = sessions.find((session) => session.transport === "via")!;
    await owner.setAccessSessionScope(routedSession.sessionId, { pathPrefixes: [allowedDir] });
    routed.send({
      type: "client_heartbeat",
      deviceType: "mobile",
      focusedAgentId: null,
      lastActivityAt: new Date(0).toISOString(),
      appVisible: false,
    });
    await handled();

    const phonesToldOfFinishIn = async (cwd: string) => {
      const agent = await owner.createAgent({ provider: "claude", model: "haiku", cwd });
      await owner.sendMessage(agent.id, "Say 'hello' and nothing else");
      await expect.poll(() => deliveries.length, { timeout: 15_000 }).toBeGreaterThan(0);
      return deliveries.shift();
    };
    expect(await phonesToldOfFinishIn(otherDir)).toEqual([ownerPhone]);
    expect(await phonesToldOfFinishIn(allowedDir)).toEqual([ownerPhone, phone]);

    await owner.close();
    link.ws.close();
  }, 60_000);
});

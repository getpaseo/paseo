import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { ed25519 } from "@noble/curves/ed25519.js";
import { afterEach, describe, expect, test } from "vitest";
import os from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import {
  ACCESS_PERMISSION_PRESETS,
  type AccessAccountEntry,
  type DaemonSessionSummary,
  type ServerInfoStatusPayload,
} from "@getpaseo/protocol/messages";
import { buildDeviceAuthTranscript } from "./access/index.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "./test-utils/paseo-daemon.js";
import { hashDaemonPassword } from "./auth.js";

const DAEMON_PROTOCOL_VERSION = 1;
const WS_CLOSE_INCOMPATIBLE_PROTOCOL = 4003;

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

  let reqCounter = 0;
  return {
    ws,
    serverInfo: serverInfoSession.payload as ServerInfoStatusPayload,
    rpc: async (message) => {
      reqCounter += 1;
      const requestId = `req_${reqCounter}`;
      ws.send(JSON.stringify({ type: "session", message: { ...message, requestId } }));
      const envelope = await nextFrame(`rpc:${String(message.type)}`, (msg) => {
        const env = asSessionEnvelope(msg);
        return (
          env !== null &&
          env.payload.requestId === requestId &&
          env.type !== "access.accounts.changed"
        );
      });
      return asSessionEnvelope(envelope)!;
    },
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
    const ownerRemote = await openRawWsSession({
      url: wsUrl,
      hello: {
        type: "hello",
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        clientId: "cid_owner_laptop",
        clientType: "browser",
        capabilities: {
          [CLIENT_CAPS.deviceAuth]: true,
          [CLIENT_CAPS.evolvableHelloRejection]: true,
        },
        device: { alg: "ed25519", publicKeyB64: ownerDevice.publicKeyB64, label: "Owner Laptop" },
      },
      secretKey: ownerDevice.secretKey,
      expectedServerId: serverId,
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

    // 3. Turn protection on from ownerRemote -> enrolls calling device, evicts anonRemote, keeps IPC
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
    expect(alice.serverInfo.currentAccount).toBeDefined();
    const aliceId = alice.serverInfo.currentAccount!.id;
    expect(aliceId).toMatch(/^acc_/);
    expect(alice.serverInfo.currentAccount?.label).toBe("Alice");

    // Collaborator subscribes to directory -> sees redacted accounts only (no credentials, no invitations)
    const aliceSub = await alice.rpc({ type: "access.accounts.list.request", observe: true });
    expect(aliceSub.payload.invitations).toBeUndefined();
    expect(
      (aliceSub.payload.accounts as AccessAccountEntry[]).every(
        (entry) => entry.credentials === undefined,
      ),
    ).toBe(true);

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
    });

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

    // Verify 90s grace session for alice2 exists in daemon.clients.list with socketCount: 0
    const beforeRevokeClients = await ownerIpc.rpc({ type: "daemon.clients.list.request" });
    expect(
      (beforeRevokeClients.payload.sessions as DaemonSessionSummary[]).some(
        (s) => s.accountId === aliceId && s.socketCount === 0,
      ),
    ).toBe(true);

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
    const tunnelWs = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      tunnelWs.once("open", () => resolve());
      tunnelWs.once("error", reject);
    });
    const tunnelReject = new Promise<{ code: number }>((resolve) => {
      tunnelWs.once("close", (code) => resolve({ code }));
    });
    tunnelWs.send(JSON.stringify({ type: "tunnel_hello", ticket: tunnelTicket }));
    expect((await tunnelReject).code).toBe(4401);

    // Revoked device cannot reconnect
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
      reason: "account_revoked",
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

  test("revoking one credential disconnects only that device and rejects reconnects with invalid_credential", async () => {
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
      reason: "invalid_credential",
    });
    expect(deniedA.close.code).toBe(4401);

    sessionB.ws.close();
    ownerIpc.ws.close();
  });
  test("a password resume of a device-key session drops the device identity it no longer proves", async () => {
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
    const phoneCredentialId = async () => {
      const clients = await ownerIpc.rpc({ type: "daemon.clients.list.request" });
      return (clients.payload.sessions as DaemonSessionSummary[]).find((session) =>
        session.deviceKey?.endsWith("cid_resume_phone"),
      )?.credentialId;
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
    const enrolledCredentialId = await phoneCredentialId();
    expect(enrolledCredentialId).toMatch(/^cred_/);
    byDeviceKey.ws.close();
    await byDeviceKey.waitForClose();

    const byPassword = await openRawWsSession({
      url: wsUrl,
      hello: hello({ auth: { kind: "password", password: "correct-password" } }),
    });
    expect(await phoneCredentialId()).toBeNull();

    // Revoking the device credential must not evict a session that now authenticates by password.
    await ownerIpc.rpc({
      type: "access.credential.revoke.request",
      credentialId: enrolledCredentialId,
    });
    expect((await byPassword.rpc({ type: "access.status.get.request" })).type).toBe(
      "access.status.get.response",
    );

    byPassword.ws.close();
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
    const root = await mkdtemp(join(os.tmpdir(), "paseo-attribution-"));
    const workDir = join(root, "work");
    await mkdir(workDir, { recursive: true });
    let holdTurns = false;
    let releaseTurns = () => {};
    const turnsReleased = new Promise<void>((resolve) => {
      releaseTurns = resolve;
    });
    const agentClients = createTestAgentClients({
      // A turn that is held keeps running, so later prompts steer or queue behind it.
      beforeTurnComplete: async () => {
        if (holdTurns) await turnsReleased;
      },
      steerActiveTurn: async () => ({ status: "accepted" }),
    });
    const options = { paseoHomeRoot: root, workDir, cleanup: false, agentClients };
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
      const expectedPeople = {
        "owner initial": ownerAuthor,
        "alex direct": alexAuthor,
        "owner steer": ownerAuthor,
        "alex queued": alexAuthor,
        "owner queued": ownerAuthor,
      };
      await expect
        .poll(async () => (await promptsOf(owner)).people)
        .toHaveProperty("owner initial");

      holdTurns = true;
      await alex.rpc({
        type: "send_agent_message_request",
        agentId,
        text: "alex direct",
        messageId: "m-alex-direct",
      });
      await owner.rpc({
        type: "send_agent_message_request",
        agentId,
        text: "owner steer",
        messageId: "m-owner-steer",
        activeTurnBehavior: "steer",
      });
      await alex.rpc({
        type: "send_agent_message_request",
        agentId,
        text: "alex queued",
        messageId: "m-alex-queued",
        activeTurnBehavior: "queue",
        // A client names no author: the daemon takes it from the connection that sent the message.
        author: { accountId: "owner", label: "Owner", avatarRevision: null },
      });
      await owner.rpc({
        type: "send_agent_message_request",
        agentId,
        text: "owner queued",
        messageId: "m-owner-queued",
        activeTurnBehavior: "queue",
      });
      await owner.rpc({
        type: "send_agent_message_request",
        agentId,
        text: "from a peer",
        messageId: "m-peer",
        sourceAgentId: peerId,
        activeTurnBehavior: "steer",
      });

      holdTurns = false;
      releaseTurns();
      await expect.poll(async () => (await promptsOf(owner)).people).toEqual(expectedPeople);
      const live = await promptsOf(alex);
      expect(live.people).toEqual(expectedPeople);
      expect(live.agents).toEqual([
        expect.objectContaining({
          agentMessage: expect.objectContaining({ sender: { id: peerId } }),
        }),
      ]);

      owner.ws.close();
      alex.ws.close();
      daemons.splice(daemons.indexOf(daemon), 1);
      await daemon.close();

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
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});

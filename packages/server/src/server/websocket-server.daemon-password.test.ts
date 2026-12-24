import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import {
  createMemoryDeviceKeyStore,
  DaemonRpcError,
  generateDeviceKeypair,
  type DeviceKeyStore,
} from "@getpaseo/client";
import {
  DaemonClient as SocketDaemonClient,
  type WebSocketLike,
} from "@getpaseo/client/internal/daemon-client";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { createTestPaseoDaemon, DaemonClient, type TestPaseoDaemon } from "./test-utils/index.js";
import { gate } from "./test-utils/gate.js";
import { hashDaemonPassword } from "./auth.js";
import { DaemonPasswordStore } from "./auth/daemon-password-store.js";
import { PasswordAttemptLimiter } from "./auth/password-attempt-limiter.js";
import { readPersistedConfig, savePersistedConfig } from "./persisted-config.js";

function waitForClose(ws: WebSocket, timeoutMs = 5_000): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve({ code: 0, reason: "" });
      return;
    }
    const timer = setTimeout(() => {
      reject(new Error("Timed out waiting for WebSocket close"));
    }, timeoutMs);
    ws.once("close", (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString("utf8") });
    });
  });
}

function openRawWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

async function rawHello(
  ws: WebSocket,
  hello: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for server_info")), 5_000);
    const onMessage = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(raw.toString("utf8")) as {
        type: string;
        message?: { type: string; payload?: Record<string, unknown> };
      };
      if (parsed.type === "session" && parsed.message?.type === "status") {
        clearTimeout(timer);
        ws.off("message", onMessage);
        resolve(parsed.message.payload ?? {});
      }
    };
    ws.on("message", onMessage);
    ws.send(JSON.stringify(hello));
  });
}

/** Upgrades with a wrong password, sends at most one frame, and reports how the daemon answered. */
async function upgradeWithWrongPassword(url: string, frame: Record<string, unknown> | null) {
  const ws = new WebSocket(url, { headers: { Authorization: "Bearer wrong-secret" } });
  const received: string[] = [];
  ws.on("message", (data) => received.push(data.toString()));
  // Longer than the daemon's hello timeout, which is what closes a silent socket.
  const closed = waitForClose(ws, 25_000);
  if (frame) {
    ws.once("open", () => ws.send(JSON.stringify(frame)));
  }
  return { ...(await closed), received };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for condition");
}

/** A device client whose `hello.proof` stays on this side until the test releases it. */
function clientHoldingProof(input: {
  url: string;
  clientId: string;
  deviceKeyStore: DeviceKeyStore;
  password?: string;
  /** A password on the upgrade alone, as a proxy that adds the header sends it. */
  upgradePassword?: string;
}) {
  const { upgradePassword, ...device } = input;
  const proof = gate();
  const client = new SocketDaemonClient({
    ...device,
    reconnect: { enabled: false },
    webSocketFactory: (url) => {
      const ws = new WebSocket(url, {
        headers: upgradePassword ? { Authorization: `Bearer ${upgradePassword}` } : {},
      });
      const forward: WebSocketLike["send"] = ws.send.bind(ws);
      const holdProof: WebSocketLike["send"] = (data) => {
        if (typeof data !== "string" || JSON.parse(data).type !== "hello.proof") {
          forward(data);
          return;
        }
        proof.enter();
        void proof.released.then(() => forward(data));
      };
      const socket = ws as unknown as WebSocketLike;
      socket.send = holdProof;
      return socket;
    },
  });
  return { client, proof };
}

/** Runs `whileHeld` with every client stopped at its proof, and reports how each sign-in ends. */
async function signInWithProofHeld(
  devices: ReturnType<typeof clientHoldingProof>[],
  whileHeld: () => Promise<unknown>,
): Promise<unknown[]> {
  const signIns = devices.map(({ client }) =>
    client.connect().then(
      () => "connected",
      (error: unknown) => error,
    ),
  );
  await Promise.all(devices.map(({ proof }) => proof.entered));
  await whileHeld();
  for (const { proof } of devices) {
    proof.release();
  }
  const outcomes = await Promise.all(signIns);
  await Promise.all(devices.map(({ client }) => client.close()));
  return outcomes;
}

describe("live daemon password management and session eviction", () => {
  const daemons: TestPaseoDaemon[] = [];

  afterEach(async () => {
    while (daemons.length > 0) {
      const daemon = daemons.pop()!;
      await daemon.close();
    }
  });

  test("sets, changes, and removes password live with targeted eviction, tunnel revocation, HTTP/MCP enforcement, and IPC recovery", async () => {
    const testDaemon = await createTestPaseoDaemon({
      relayEnabled: false,
      mcpEnabled: true,
      lazyTerminalWorker: true,
    });
    daemons.push(testDaemon);
    const wsUrl = `ws://127.0.0.1:${testDaemon.port}/ws`;
    const httpBase = `http://127.0.0.1:${testDaemon.port}`;

    // 1. Connect IPC client BEFORE any password exists.
    const localClient = new DaemonClient({
      url: wsUrl,
      clientId: "local-desktop",
      socketPath: testDaemon.ownerEndpoint,
      reconnect: { enabled: false },
    });
    await localClient.connect();
    const localEvents = localClient.observeEvents(["status.server_info"]);
    await localEvents.ready;
    expect(localClient.getLastServerInfoMessage()?.localCredentialAuth).toBe(true);
    expect(localClient.getLastServerInfoMessage()?.passwordConfigured).toBe(false);
    expect(localClient.getLastServerInfoMessage()?.features?.daemonPasswordManagement).toBe(true);

    // 2. Connect remote Client A (caller) and remote Client B (victim) without a password.
    const clientA = new DaemonClient({
      url: wsUrl,
      clientId: "remote-a",
      reconnect: { enabled: false },
    });
    await clientA.connect();
    const clientAEvents = clientA.observeEvents(["status.server_info"]);
    await clientAEvents.ready;
    expect(clientA.getLastServerInfoMessage()?.localCredentialAuth).toBe(false);

    const clientBWs = await openRawWs(wsUrl);
    await rawHello(clientBWs, {
      type: "hello",
      clientId: "remote-b",
      clientType: "browser",
      protocolVersion: 1,
    });
    const clientBClosePromise = waitForClose(clientBWs);

    // Also open a network tunnel from Client B AND one from Client A to verify session-scoped revocation.
    const ticketB = await new Promise<string>((resolve, reject) => {
      const onMsg = (raw: WebSocket.RawData) => {
        const parsed = JSON.parse(raw.toString("utf8")) as {
          type: string;
          message?: { type: string; payload?: { requestId?: string; ticket?: string } };
        };
        if (
          parsed.type === "session" &&
          parsed.message?.type === "network.tunnel.create_ticket.response" &&
          parsed.message.payload?.requestId === "tkt-b"
        ) {
          clientBWs.off("message", onMsg);
          resolve(parsed.message.payload.ticket!);
        }
      };
      clientBWs.on("message", onMsg);
      clientBWs.send(
        JSON.stringify({
          type: "session",
          message: { type: "network.tunnel.create_ticket.request", requestId: "tkt-b" },
        }),
      );
      setTimeout(() => reject(new Error("Timed out creating tunnel ticket for B")), 3_000);
    });

    const tunnelBWs = await openRawWs(wsUrl);
    await new Promise<void>((resolve, reject) => {
      tunnelBWs.once("message", (raw) => {
        const parsed = JSON.parse(raw.toString("utf8")) as { type: string };
        if (parsed.type === "tunnel_ready") resolve();
        else reject(new Error(`Unexpected tunnel frame: ${parsed.type}`));
      });
      tunnelBWs.send(JSON.stringify({ type: "tunnel_hello", ticket: ticketB }));
    });
    const tunnelBClosePromise = waitForClose(tunnelBWs);

    const ticketA = await clientA.createNetworkTunnelTicket();
    const tunnelAWs = await openRawWs(wsUrl);
    await new Promise<void>((resolve, reject) => {
      tunnelAWs.once("message", (raw) => {
        const parsed = JSON.parse(raw.toString("utf8")) as { type: string };
        if (parsed.type === "tunnel_ready") resolve();
        else reject(new Error(`Unexpected tunnel frame: ${parsed.type}`));
      });
      tunnelAWs.send(JSON.stringify({ type: "tunnel_hello", ticket: ticketA.ticket }));
    });

    // 3. Open Client C then drop its socket so it sits in the 90s retained externalSessionsByKey table.
    const clientCWs = await openRawWs(wsUrl);
    await rawHello(clientCWs, {
      type: "hello",
      clientId: "remote-c-retained",
      clientType: "browser",
      protocolVersion: 1,
    });
    clientCWs.close();
    await waitForClose(clientCWs);

    // 4. Client A sets a password live.
    const setResult = await clientA.setDaemonPassword({ password: "initial-password-123" });
    expect(setResult.passwordConfigured).toBe(true);
    // Client B (active) and Client C (retained in 90s grace window) were both evicted; Client A and Local survived.
    expect(setResult.disconnectedSessionCount).toBe(2);

    // Client B and its network tunnel are immediately closed with 4401.
    const [closeB, closeTunnelB] = await Promise.all([clientBClosePromise, tunnelBClosePromise]);
    expect(closeB).toEqual({ code: 4401, reason: "Password required" });
    expect(closeTunnelB.code).toBe(4401);

    // Client A, its tunnel, and localClient all stay alive and receive live server_info updates!
    expect(tunnelAWs.readyState).toBe(WebSocket.OPEN);
    await waitForCondition(
      () =>
        clientA.getLastServerInfoMessage()?.passwordConfigured === true &&
        localClient.getLastServerInfoMessage()?.passwordConfigured === true,
    );

    // Daemon status reports passwordConfigured=true, passwordManagedByEnv=false.
    const statusAfterSet = await localClient.getDaemonStatus({ includeProviders: false });
    expect(statusAfterSet.passwordConfigured).toBe(true);
    expect(statusAfterSet.passwordManagedByEnv).toBe(false);

    // Persisted config.json now contains a bcrypt hash.
    const persistedAfterSet = readPersistedConfig(testDaemon.paseoHome);
    expect(persistedAfterSet.daemon?.auth?.password).toMatch(/^\$2[aby]\$12\$/);

    // HTTP /api/status and /_internal/mcp/agents enforce the new password immediately with zero restart.
    const unauthStatus = await fetch(`${httpBase}/api/status`);
    expect(unauthStatus.status).toBe(401);
    const authStatus = await fetch(`${httpBase}/api/status`, {
      headers: { Authorization: "Bearer initial-password-123" },
    });
    expect(authStatus.status).toBe(200);
    const authStatusJson = (await authStatus.json()) as {
      passwordConfigured?: boolean;
      passwordManagedByEnv?: boolean;
    };
    expect(authStatusJson.passwordConfigured).toBe(true);
    expect(authStatusJson.passwordManagedByEnv).toBe(false);

    const unauthMcp = await fetch(`${httpBase}/_internal/mcp/agents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(unauthMcp.status).toBe(401);

    // Evicted Client B cannot reconnect without the new password.
    const rejectedWs = await openRawWs(wsUrl);
    const rejectedClose = waitForClose(rejectedWs);
    rejectedWs.send(
      JSON.stringify({
        type: "hello",
        clientId: "remote-b",
        clientType: "browser",
        protocolVersion: 1,
      }),
    );
    expect(await rejectedClose).toEqual({ code: 4401, reason: "Password required" });

    // 5. Reconnect Client B with the new password, then change password from Client A.
    const clientB2Ws = await openRawWs(wsUrl);
    await rawHello(clientB2Ws, {
      type: "hello",
      clientId: "remote-b",
      clientType: "browser",
      protocolVersion: 1,
      auth: { kind: "password", password: "initial-password-123" },
    });
    const clientB2Close = waitForClose(clientB2Ws);

    // Remote Client A must supply valid currentPassword.
    await expect(
      clientA.setDaemonPassword({ password: "changed-password-456" }),
    ).rejects.toMatchObject({ code: "current_password_required" });
    await expect(
      clientA.setDaemonPassword({
        password: "changed-password-456",
        currentPassword: "wrong-password",
      }),
    ).rejects.toMatchObject({ code: "incorrect_password" });

    const changeResult = await clientA.setDaemonPassword({
      password: "changed-password-456",
      currentPassword: "initial-password-123",
    });
    expect(changeResult.passwordConfigured).toBe(true);
    expect(changeResult.disconnectedSessionCount).toBe(1);
    expect(await clientB2Close).toEqual({ code: 4401, reason: "Incorrect password" });

    // 6. IPC client can recover (change and remove) without currentPassword!
    const recoverResult = await localClient.setDaemonPassword({
      password: "local-recovered-789",
    });
    expect(recoverResult.passwordConfigured).toBe(true);
    // Client A was remote so local recovery evicted Client A too.
    expect(recoverResult.disconnectedSessionCount).toBe(1);

    const removeResult = await localClient.setDaemonPassword({ password: null });
    expect(removeResult.passwordConfigured).toBe(false);
    expect(removeResult.disconnectedSessionCount).toBe(0);

    await waitForCondition(
      () => localClient.getLastServerInfoMessage()?.passwordConfigured === false,
    );
    expect(readPersistedConfig(testDaemon.paseoHome).daemon?.auth?.password).toBeUndefined();

    // The password was a way to log in under access control, which stays on without it.
    const stillClosedStatus = await fetch(`${httpBase}/api/status`);
    expect(stillClosedStatus.status).toBe(401);
    expect((await localClient.getAccessStatus()).policy).toMatchObject({
      mode: "protected",
      relayRequiresAuth: true,
    });
    const strangerWs = await openRawWs(wsUrl);
    const strangerClose = waitForClose(strangerWs);
    strangerWs.send(
      JSON.stringify({
        type: "hello",
        clientId: "remote-stranger",
        clientType: "browser",
        protocolVersion: 1,
        capabilities: { [CLIENT_CAPS.evolvableHelloRejection]: true },
      }),
    );
    expect((await strangerClose).reason).toBe("Authentication required");

    // Disabling access control is its own step, and then open connections work without restart.
    await localClient.setAccessPolicy({ mode: "open" });
    const openStatus = await fetch(`${httpBase}/api/status`);
    expect(openStatus.status).toBe(200);

    const openWs = await openRawWs(wsUrl);
    const openInfo = await rawHello(openWs, {
      type: "hello",
      clientId: "remote-open-again",
      clientType: "browser",
      protocolVersion: 1,
    });
    expect(openInfo.passwordConfigured).toBe(false);

    openWs.close();
    tunnelAWs.close();
    await clientA.close();
    await localClient.close();
  }, 30_000);

  test("rejects collaborator sessions missing daemon.manage or access.manage", async () => {
    const testDaemon = await createTestPaseoDaemon({
      relayEnabled: false,
      lazyTerminalWorker: true,
    });
    daemons.push(testDaemon);
    const wsUrl = `ws://127.0.0.1:${testDaemon.port}/ws`;

    const restricted = new DaemonClient({
      url: wsUrl,
      clientId: "restricted-client",
      sessionPermissions: ["daemon.manage"], // missing access.manage
      reconnect: { enabled: false },
    });
    await restricted.connect();

    let caught: unknown;
    try {
      await restricted.setDaemonPassword({ password: "should-fail-123" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DaemonRpcError);
    expect((caught as DaemonRpcError).code).toBe("access_denied");

    await restricted.close();
  }, 20_000);

  test("applies disk daemon.auth.password edits live on daemon.config.reload and evicts remote sessions", async () => {
    const testDaemon = await createTestPaseoDaemon({
      relayEnabled: false,
      lazyTerminalWorker: true,
    });
    daemons.push(testDaemon);
    const wsUrl = `ws://127.0.0.1:${testDaemon.port}/ws`;

    const localClient = new DaemonClient({
      url: wsUrl,
      clientId: "local-cli",
      socketPath: testDaemon.ownerEndpoint,
      reconnect: { enabled: false },
    });
    await localClient.connect();
    const localEvents = localClient.observeEvents(["status.server_info"]);
    await localEvents.ready;

    const remoteWs = await openRawWs(wsUrl);
    await rawHello(remoteWs, {
      type: "hello",
      clientId: "remote-before-reload",
      clientType: "browser",
      protocolVersion: 1,
    });
    const remoteClose = waitForClose(remoteWs);

    const persisted = readPersistedConfig(testDaemon.paseoHome);
    savePersistedConfig(testDaemon.paseoHome, {
      ...persisted,
      daemon: {
        ...persisted.daemon,
        auth: {
          password: hashDaemonPassword("reloaded-secret-123"),
        },
      },
    });

    const reloadResult = await localClient.reloadDaemonConfig();
    expect(reloadResult.appliedPaths).toContain("daemon.auth.password");
    expect(reloadResult.restartRequiredPaths).not.toContain("daemon.auth.password");

    expect(await remoteClose).toEqual({ code: 4401, reason: "Password required" });
    await waitForCondition(
      () => localClient.getLastServerInfoMessage()?.passwordConfigured === true,
    );
    expect((await localClient.getAccessStatus()).policy).toMatchObject({
      mode: "protected",
      relayRequiresAuth: true,
    });

    await localClient.close();
  }, 20_000);

  test("reports passwordManagedByEnv=true and rejects mutations with managed_by_env when PASEO_PASSWORD is set", async () => {
    const testDaemon = await createTestPaseoDaemon({
      relayEnabled: false,
      lazyTerminalWorker: true,
      auth: {
        password: hashDaemonPassword("env-controlled-123"),
        managedByEnv: true,
      },
    });
    daemons.push(testDaemon);
    const wsUrl = `ws://127.0.0.1:${testDaemon.port}/ws`;

    const localClient = new DaemonClient({
      url: wsUrl,
      clientId: "local-env-check",
      socketPath: testDaemon.ownerEndpoint,
      reconnect: { enabled: false },
    });
    await localClient.connect();
    expect(localClient.getLastServerInfoMessage()?.passwordConfigured).toBe(true);
    expect(localClient.getLastServerInfoMessage()?.passwordManagedByEnv).toBe(true);

    await expect(
      localClient.setDaemonPassword({ password: "new-password-456" }),
    ).rejects.toMatchObject({ code: "managed_by_env" });

    await localClient.close();
  }, 20_000);

  test("never merges remote and local_credential sockets sharing a clientId", async () => {
    const testDaemon = await createTestPaseoDaemon({
      relayEnabled: false,
      lazyTerminalWorker: true,
      auth: {
        password: hashDaemonPassword("initial-secret-123"),
      },
    });
    daemons.push(testDaemon);
    const wsUrl = `ws://127.0.0.1:${testDaemon.port}/ws`;
    const sharedClientId = "shared-client-id";

    // Remote password-authenticated client connects first with sharedClientId.
    const remoteClient = new DaemonClient({
      url: wsUrl,
      clientId: sharedClientId,
      password: "initial-secret-123",
      reconnect: { enabled: false },
    });
    await remoteClient.connect();
    expect(remoteClient.getLastServerInfoMessage()?.localCredentialAuth).toBe(false);

    // Local client connects with the exact same clientId using local_credential.
    const localClient = new DaemonClient({
      url: wsUrl,
      clientId: sharedClientId,
      socketPath: testDaemon.ownerEndpoint,
      reconnect: { enabled: false },
    });
    await localClient.connect();
    expect(localClient.getLastServerInfoMessage()?.localCredentialAuth).toBe(true);

    // Remote client MUST NOT inherit local trust: omitting currentPassword still fails.
    await expect(
      remoteClient.setDaemonPassword({ password: "hijacked-password" }),
    ).rejects.toMatchObject({ code: "current_password_required" });

    // Local client rotates the password: remote client with same clientId MUST still be evicted.
    const rotated = await localClient.setDaemonPassword({ password: "rotated-secret-456" });
    expect(rotated.disconnectedSessionCount).toBe(1);
    await waitForCondition(() => !remoteClient.isConnected);

    await localClient.close();
    await remoteClient.close();
  }, 20_000);

  test.each([
    { change: "rotates", nextPassword: "new-pass-456" },
    { change: "is removed", nextPassword: null },
  ])(
    "rejects an in-flight header-auth socket when the password $change during verification",
    async ({ nextPassword }) => {
      let releaseCompare!: () => void;
      let compareStarted!: () => void;
      const compareStartedPromise = new Promise<void>((resolve) => {
        compareStarted = resolve;
      });
      const compareGate = new Promise<void>((resolve) => {
        releaseCompare = resolve;
      });

      const initialHash = hashDaemonPassword("old-pass-123");
      const passwordStore = new DaemonPasswordStore({
        initialHash,
        comparePassword: async (candidate, hash) => {
          if (candidate === "old-pass-123" && hash === initialHash) {
            compareStarted();
            await compareGate;
            return true;
          }
          return false;
        },
      });

      const testDaemon = await createTestPaseoDaemon({
        relayEnabled: false,
        lazyTerminalWorker: true,
        auth: {
          password: initialHash,
          passwordStore,
          getPasswordHash: () => passwordStore.getPasswordHash(),
          verifyPassword: (candidate) => passwordStore.verify(candidate),
        },
      });
      daemons.push(testDaemon);
      const wsUrl = `ws://127.0.0.1:${testDaemon.port}/ws`;

      // Start header-auth WebSocket using old password; pauses inside async compare.
      const headerWs = new WebSocket(wsUrl, {
        headers: { Authorization: "Bearer old-pass-123" },
      });
      const headerClose = waitForClose(headerWs);
      // Every client says hello on open. The daemon answers the refusal once it has read it.
      headerWs.once("open", () =>
        headerWs.send(
          JSON.stringify({
            type: "hello",
            clientId: "cid_header_during_change",
            clientType: "cli",
            protocolVersion: 1,
          }),
        ),
      );
      await compareStartedPromise;

      // Change the password while header-auth compare is still awaiting.
      await passwordStore.setPassword({
        password: nextPassword,
        isLocalCredential: true,
        canSignInWithoutPassword: () => true,
      });

      // Release the old comparison returning ok=true; socket MUST still be rejected with 4401.
      releaseCompare();
      expect(await headerClose).toEqual({ code: 4401, reason: "Incorrect password" });
    },
    20_000,
  );

  test("closes a throttled WebSocket hello with 1013 instead of Incorrect password", async () => {
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const limiter = new PasswordAttemptLimiter({ maxConcurrent: 1, maxQueued: 0 });
    const passwordStore = new DaemonPasswordStore({
      initialHash: hashDaemonPassword("correct-secret"),
      limiter,
      comparePassword: async () => {
        firstStarted();
        await firstGate;
        return false;
      },
    });

    const testDaemon = await createTestPaseoDaemon({
      relayEnabled: false,
      lazyTerminalWorker: true,
      auth: {
        password: passwordStore.getPasswordHash(),
        passwordStore,
        getPasswordHash: () => passwordStore.getPasswordHash(),
        verifyPassword: (candidate) => passwordStore.verify(candidate),
      },
    });
    daemons.push(testDaemon);
    const wsUrl = `ws://127.0.0.1:${testDaemon.port}/ws`;

    // Occupy the single verification slot.
    const ws1 = await openRawWs(wsUrl);
    const ws1Close = waitForClose(ws1);
    ws1.send(
      JSON.stringify({
        type: "hello",
        clientId: "flood-1",
        clientType: "browser",
        protocolVersion: 1,
        auth: { kind: "password", password: "wrong" },
      }),
    );
    await firstStartedPromise;

    // Second hello hits the limiter queue overflow -> must close 1013, not 4401.
    const ws2 = await openRawWs(wsUrl);
    const ws2Close = waitForClose(ws2);
    ws2.send(
      JSON.stringify({
        type: "hello",
        clientId: "legit-client",
        clientType: "browser",
        protocolVersion: 1,
        auth: { kind: "password", password: "correct-secret" },
      }),
    );

    expect(await ws2Close).toEqual({ code: 1013, reason: "Too many password attempts" });

    releaseFirst();
    await ws1Close;
  }, 20_000);

  test("lets a device that is halfway through signing in when a password is set finish with its key", async () => {
    const testDaemon = await createTestPaseoDaemon({
      relayEnabled: false,
      lazyTerminalWorker: true,
    });
    daemons.push(testDaemon);
    const url = `ws://127.0.0.1:${testDaemon.port}/ws`;

    const admin = new DaemonClient({ url, clientId: "admin", reconnect: { enabled: false } });
    await admin.connect();
    const invite = await admin.createAccessInvitation({
      targetKind: "existing_account",
      targetAccountId: "owner",
    });
    const enrolledKeys = createMemoryDeviceKeyStore();
    const enrollment = new DaemonClient({
      url,
      clientId: "phone",
      deviceKeyStore: enrolledKeys,
      invite: invite.token,
      reconnect: { enabled: false },
    });
    await enrollment.connect();
    await enrollment.close();

    const phone = clientHoldingProof({ url, clientId: "phone", deviceKeyStore: enrolledKeys });
    const stranger = clientHoldingProof({
      url,
      clientId: "stranger",
      deviceKeyStore: createMemoryDeviceKeyStore(),
    });
    const [phoneSignIn, strangerSignIn] = await signInWithProofHeld([phone, stranger], () =>
      admin.setDaemonPassword({ password: "owner-password" }),
    );

    expect(phoneSignIn).toBe("connected");
    expect(strangerSignIn).toMatchObject({ reason: "password_required" });

    await admin.close();
  }, 20_000);

  test("lets a saved sign-in finish when the password it sent changes during the handshake", async () => {
    const testDaemon = await createTestPaseoDaemon({
      relayEnabled: false,
      lazyTerminalWorker: true,
    });
    daemons.push(testDaemon);
    const url = `ws://127.0.0.1:${testDaemon.port}/ws`;

    const admin = new DaemonClient({
      url,
      clientId: "admin",
      socketPath: testDaemon.ownerEndpoint,
      reconnect: { enabled: false },
    });
    await admin.connect();
    await admin.setDaemonPassword({ password: "old-password" });
    const password = "old-password";
    const enrolledKeys = createMemoryDeviceKeyStore();
    const enrollment = new DaemonClient({
      url,
      clientId: "phone",
      password,
      deviceKeyStore: enrolledKeys,
      reconnect: { enabled: false },
    });
    await enrollment.connect();
    await enrollment.close();

    const phone = clientHoldingProof({
      url,
      clientId: "phone",
      deviceKeyStore: enrolledKeys,
      password,
    });
    const stranger = clientHoldingProof({
      url,
      clientId: "stranger",
      deviceKeyStore: createMemoryDeviceKeyStore(),
      password,
    });
    const [phoneSignIn, strangerSignIn] = await signInWithProofHeld([phone, stranger], () =>
      admin.setDaemonPassword({ password: "next-password" }),
    );

    expect(phoneSignIn).toBe("connected");
    expect(strangerSignIn).toMatchObject({ reason: "incorrect_password" });

    await admin.close();
  }, 20_000);

  test("keeps the upgrade's refusal when the saved sign-in is revoked during the handshake", async () => {
    const testDaemon = await createTestPaseoDaemon({
      relayEnabled: false,
      lazyTerminalWorker: true,
      auth: { password: hashDaemonPassword("correct-secret") },
    });
    daemons.push(testDaemon);
    const url = `ws://127.0.0.1:${testDaemon.port}/ws`;
    const password = "correct-secret";

    const admin = new DaemonClient({
      url,
      clientId: "admin",
      socketPath: testDaemon.ownerEndpoint,
      reconnect: { enabled: false },
    });
    await admin.connect();
    const enrolledKeys = createMemoryDeviceKeyStore();
    const enrollment = new DaemonClient({
      url,
      clientId: "phone",
      password,
      deviceKeyStore: enrolledKeys,
      reconnect: { enabled: false },
    });
    await enrollment.connect();
    const credentialId = enrollment.getLastServerInfoMessage()?.currentCredentialId;
    await enrollment.close();

    const phone = clientHoldingProof({
      url,
      clientId: "phone",
      deviceKeyStore: enrolledKeys,
      password,
      upgradePassword: "stale-secret",
    });
    const [phoneSignIn] = await signInWithProofHeld([phone], () =>
      admin.revokeAccessCredential(credentialId!),
    );

    expect(phoneSignIn).toMatchObject({ reason: "incorrect_password" });
    // Nothing was enrolled for the key on the way: without a password it is still revoked.
    const revoked = new DaemonClient({
      url,
      clientId: "phone",
      deviceKeyStore: enrolledKeys,
      reconnect: { enabled: false },
    });
    await expect(revoked.connect()).rejects.toMatchObject({ reason: "credential_revoked" });

    await revoked.close();
    await admin.close();
  }, 20_000);

  test("refuses a wrong password on the upgrade however the socket goes on", async () => {
    const testDaemon = await createTestPaseoDaemon({
      relayEnabled: false,
      lazyTerminalWorker: true,
      auth: { password: hashDaemonPassword("correct-secret") },
    });
    daemons.push(testDaemon);
    const wsUrl = `ws://127.0.0.1:${testDaemon.port}/ws`;

    const hello = {
      type: "hello",
      clientId: "cid_wrong_password",
      clientType: "browser",
      protocolVersion: 1,
    };
    const strangerDevice = {
      device: { alg: "ed25519", publicKeyB64: generateDeviceKeypair().publicKeyB64 },
      capabilities: { [CLIENT_CAPS.deviceAuth]: true },
    };
    const attempts = [
      { sends: "nothing", frame: null },
      { sends: "a tunnel ticket", frame: { type: "tunnel_hello", ticket: "ticket" } },
      { sends: "a hello with an unknown device key", frame: { ...hello, ...strangerDevice } },
      { sends: "a hello with no device key", frame: hello },
      { sends: "an unsupported protocol version", frame: { ...hello, protocolVersion: 0 } },
    ];

    const results = await Promise.all(
      attempts.map(async ({ sends, frame }) => ({
        sends,
        ...(await upgradeWithWrongPassword(wsUrl, frame)),
      })),
    );

    expect(results).toEqual(
      attempts.map(({ sends }) => ({
        sends,
        code: 4401,
        reason: "Incorrect password",
        received: [],
      })),
    );
  }, 30_000);

  test("reports a saved sign-in lookup that fails as an internal error", async () => {
    const testDaemon = await createTestPaseoDaemon({
      relayEnabled: false,
      lazyTerminalWorker: true,
      auth: { password: hashDaemonPassword("correct-secret") },
    });
    daemons.push(testDaemon);
    const database = new DatabaseSync(path.join(testDaemon.paseoHome, "paseo.db"));
    database.exec("ALTER TABLE device_credentials RENAME TO device_credentials_gone");
    database.close();

    const answer = await upgradeWithWrongPassword(`ws://127.0.0.1:${testDaemon.port}/ws`, {
      type: "hello",
      clientId: "cid_broken_lookup",
      clientType: "browser",
      protocolVersion: 1,
      device: { alg: "ed25519", publicKeyB64: generateDeviceKeypair().publicKeyB64 },
      capabilities: { [CLIENT_CAPS.deviceAuth]: true },
    });

    expect(answer).toEqual({ code: 1011, reason: "Internal error", received: [] });
  }, 30_000);

  test("paces wrong passwords on the upgrade, verifying each connection once", async () => {
    const delays: number[] = [];
    let comparisons = 0;
    const passwordStore = new DaemonPasswordStore({
      initialHash: hashDaemonPassword("correct-secret"),
      limiter: new PasswordAttemptLimiter({
        sleep: async (ms) => {
          delays.push(ms);
        },
      }),
      comparePassword: async () => {
        comparisons += 1;
        return false;
      },
    });
    const testDaemon = await createTestPaseoDaemon({
      relayEnabled: false,
      lazyTerminalWorker: true,
      auth: {
        password: passwordStore.getPasswordHash(),
        passwordStore,
        getPasswordHash: () => passwordStore.getPasswordHash(),
        verifyPassword: (candidate) => passwordStore.verify(candidate),
      },
    });
    daemons.push(testDaemon);
    const wsUrl = `ws://127.0.0.1:${testDaemon.port}/ws`;

    for (const attempt of [1, 2, 3, 4, 5]) {
      const answer = await upgradeWithWrongPassword(wsUrl, {
        type: "hello",
        clientId: `cid_guess_${attempt}`,
        clientType: "browser",
        protocolVersion: 1,
        auth: { kind: "password", password: "wrong-secret" },
      });
      expect(answer).toMatchObject({ code: 4401, reason: "Incorrect password" });
    }

    expect(comparisons).toBe(5);
    expect(delays).toHaveLength(1);
  }, 20_000);
});

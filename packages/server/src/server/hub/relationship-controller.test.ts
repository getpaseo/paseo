import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { platform, tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, test } from "vitest";
import { DaemonRpcError } from "@getpaseo/client";
import {
  OWNER_PERMISSIONS,
  PermissionCeilingError,
  type DaemonPermission,
} from "../authorization/index.js";
import { getHostName } from "../host-name.js";
import { HubRelationshipController } from "./relationship-controller.js";
import { HubRelationshipHarness } from "./test-utils/relationship-harness.js";

async function captureUnhandledRejections(action: () => Promise<void>): Promise<unknown[]> {
  const rejections: unknown[] = [];
  const capture = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", capture);
  try {
    await action();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", capture);
  }
  return rejections;
}

async function expectAccessDenied(action: Promise<unknown>): Promise<void> {
  let caught: unknown;
  try {
    await action;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DaemonRpcError);
  expect((caught as DaemonRpcError).code).toBe("access_denied");
}

describe("Hub relationship", () => {
  let relationship: HubRelationshipHarness | null = null;

  afterEach(async () => {
    await relationship?.close();
    relationship = null;
  });

  test("Hub URLs cannot persist embedded credentials", async () => {
    relationship = await HubRelationshipHarness.start();

    await expect(
      relationship.beginConnect("ceremony-token", "https://user:password@hub.example").result,
    ).rejects.toThrow();

    expect(relationship.relationshipFile()).toBeNull();
    expect(relationship.enrollmentAttempts()).toEqual([]);
  });

  test("an authenticated external socket can manage the Hub relationship", async () => {
    relationship = await HubRelationshipHarness.start();

    const responses = await relationship.manageRelationshipFromExternalSocket();

    expect(responses.map((response) => response.type)).toEqual([
      "hub.management.daemon.connect.response",
      "hub.management.daemon.get_status.response",
      "hub.management.daemon.disconnect.response",
    ]);
    expect(relationship.enrollmentAttempts()).toHaveLength(1);
    expect(relationship.relationshipFile()).toBeNull();
  });

  test("an authenticated browser socket can manage the Hub relationship", async () => {
    relationship = await HubRelationshipHarness.start();

    const response = await relationship.connectFromBrowserSocket();

    expect(response.type).toBe("hub.management.daemon.connect.response");
    expect(relationship.enrollmentAttempts()).toHaveLength(1);
    expect(relationship.relationshipFile()?.state).toBe("active");
  });

  test("persists private generated authority before enrollment and active before dialing", async () => {
    relationship = await HubRelationshipHarness.start();
    const privateFileMode = platform() === "win32" ? 0o666 : 0o600;
    relationship.holdEnrollment();
    const connecting = relationship.beginConnect("one-time-token");

    const enrollment = await relationship.enrollmentBegins();
    const pending = relationship.enrollmentInvocation();

    expect(pending).toMatchObject({
      record: {
        state: "pending",
        relationship: {
          daemonId: enrollment.daemonId,
          idempotencyKey: enrollment.idempotencyKey,
        },
        credential: { secret: expect.any(String) },
        enrollment: { token: "one-time-token" },
        identity: {
          serverId: expect.any(String),
          daemonKeyFingerprint: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
        },
      },
    });
    expect(pending.mode).toBe(privateFileMode);
    const secret = pending.record.credential?.secret;
    expect(secret).toEqual(expect.any(String));
    expect(enrollment.credentialVerifier).toBe(
      createHash("sha256")
        .update(secret ?? "")
        .digest("base64url"),
    );
    expect(enrollment.hostname).toBe(getHostName());
    relationship.completeEnrollment();
    await connecting.result;
    await relationship.socketDialed();
    expect(relationship.socketInvocation()).toMatchObject({
      mode: privateFileMode,
      record: { state: "active", relationship: { daemonId: enrollment.daemonId } },
    });
  });

  test("new relationships can connect without granting Hub execution", async () => {
    relationship = await HubRelationshipHarness.start();
    relationship.returnEnrollmentPermissions([]);

    await relationship.beginConnect("registered-token", "https://hub.example", false).result;
    relationship.connectLatestSocket();
    const responses = relationship.sendHubRequestOnLatest({
      type: "hub.execution.agent.create.request",
      requestId: "registered-execution",
      executionId: "execution-1",
      provider: "codex",
      cwd: "/workspace",
      prompt: "Do not run",
    });

    expect(relationship.relationshipFile()?.relationship.permissions).toEqual([]);
    expect(responses).toContainEqual({
      type: "rpc_error",
      payload: {
        requestId: "registered-execution",
        requestType: "hub.execution.agent.create.request",
        error: "Session is not authorized for hub.execution.agent.create.request",
        code: "access_denied",
      },
    });

    await relationship.grantPermission("hub.execute");
    expect(relationship.relationshipFile()?.relationship.permissions).toEqual(["hub.execute"]);
    relationship.beginOwnedCreate("granted-execution", "execution-after-grant");
    await expect(relationship.ownedCreateResult("granted-execution")).resolves.toMatchObject({
      payload: { success: true, executionId: "execution-after-grant" },
    });

    await relationship.revokePermission("hub.execute");
    expect(relationship.relationshipFile()?.relationship.permissions).toEqual([]);
    const revokedResponses = relationship.sendHubRequestOnLatest({
      type: "hub.execution.agent.create.request",
      requestId: "revoked-execution",
      executionId: "execution-after-revoke",
      provider: "codex",
      cwd: "/workspace",
      prompt: "Do not run",
    });
    expect(revokedResponses).toContainEqual({
      type: "rpc_error",
      payload: {
        requestId: "revoked-execution",
        requestType: "hub.execution.agent.create.request",
        error: "Session is not authorized for hub.execution.agent.create.request",
        code: "access_denied",
      },
    });
  });

  test.each([false, true])(
    "reconnect advertises the current execution grant (initially %s)",
    async (initiallyGranted) => {
      relationship = await HubRelationshipHarness.start();
      await relationship.beginConnect("token", "https://hub.example", initiallyGranted).result;
      relationship.connectLatestSocket();
      if (initiallyGranted) await relationship.revokePermission("hub.execute");
      else await relationship.grantPermission("hub.execute");
      relationship.closeLatestSocket(1006);
      await relationship.retry();
      relationship.connectLatestSocket();

      expect(relationship.serverInfoPermissions().at(-1)).toEqual(
        initiallyGranted ? [] : ["hub.execute"],
      );
    },
  );

  test("a permission mismatch retries the handshake with the same enrollment", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;
    relationship.connectLatestSocket();
    const reason = "daemon session permissions do not match enrollment";
    relationship.closeLatestSocket(4403, reason);
    expect(await relationship.status()).toMatchObject({
      state: "reconnecting",
      lastError: expect.stringContaining("paseo hub permissions"),
    });
    await relationship.retry();
    await relationship.revokePermission("hub.execute");
    relationship.connectLatestSocket();
    expect(relationship.serverInfoPermissions().at(-1)).toEqual([]);
  });

  test("Hub enrollment cannot widen the daemon's locally granted permissions", async () => {
    relationship = await HubRelationshipHarness.start();
    relationship.returnEnrollmentPermissions(["hub.execute", "daemon.manage"]);

    await relationship.beginConnect().result;
    expect(relationship.relationshipFile()?.relationship.permissions).toEqual(["hub.execute"]);
    expect((await relationship.status()).state).toBe("reconnecting");
    expect(relationship.socketAttempts()).toBe(0);
  });

  test("a lost enrollment response reuses the exact ceremony", async () => {
    relationship = await HubRelationshipHarness.start();
    relationship.holdEnrollment();
    const connecting = relationship.beginConnect("same-token");
    await relationship.enrollmentBegins();
    relationship.loseEnrollmentResponse();
    await connecting.result;

    await relationship.retry();
    const attempts = relationship.enrollmentAttempts();

    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
    expect(relationship.enrolledRelationships()).toBe(1);
  });

  test("a fresh token replaces the token for a pending enrollment ceremony", async () => {
    relationship = await HubRelationshipHarness.start();
    relationship.holdEnrollment();
    const firstConnect = relationship.beginConnect("expired-token");
    const firstResult = expect(firstConnect.result).resolves.toMatchObject({
      state: "reconnecting",
    });
    await relationship.enrollmentBegins();
    relationship.loseEnrollmentResponse();
    await firstResult;

    relationship.holdEnrollment();
    const secondConnect = relationship.beginConnect("fresh-token");
    const secondResult = expect(secondConnect.result).resolves.toMatchObject({
      state: "connecting",
    });
    const retried = await relationship.enrollmentBegins();

    expect(retried.token).toBe("fresh-token");
    expect(relationship.relationshipFile()?.enrollment?.token).toBe("fresh-token");
    relationship.completeEnrollment();
    await secondResult;
  });

  test("a stale enrollment rejection cannot discard a fresh pending ceremony", async () => {
    relationship = await HubRelationshipHarness.start();
    relationship.holdEnrollment();
    const expiredConnect = relationship.beginConnect("expired-token");
    await relationship.enrollmentBegins();

    relationship.holdEnrollment();
    const freshConnect = relationship.beginConnect("fresh-token");
    const freshEnrollment = await relationship.enrollmentBegins();
    relationship.rejectEnrollment(0, 403);
    await expiredConnect.result;

    expect(relationship.relationshipFile()?.enrollment?.token).toBe("fresh-token");
    expect(relationship.pendingRelationshipRetries()).toBe(0);

    relationship.completeEnrollment();
    await freshConnect.result;

    expect(freshEnrollment.token).toBe("fresh-token");
    expect(relationship.relationshipFile()?.state).toBe("active");
    expect(relationship.enrollmentAttempts()).toHaveLength(2);
    expect(relationship.pendingRelationshipRetries()).toBe(0);
  });

  test("a rejected pending enrollment is discarded without blocking daemon restart", async () => {
    relationship = await HubRelationshipHarness.start();
    relationship.holdEnrollment();
    const connecting = relationship.beginConnect("expired-token");
    await relationship.enrollmentBegins();
    relationship.loseEnrollmentResponse();
    await connecting.result;
    relationship.rejectNextEnrollment(401);

    await relationship.restartDaemon();

    expect(await relationship.status()).toMatchObject({ state: "not_connected" });
    expect(relationship.relationshipFile()).toBeNull();
  });

  test("a scheduled enrollment rejection is contained after removing pending authority", async () => {
    relationship = await HubRelationshipHarness.start();
    relationship.holdEnrollment();
    const connecting = relationship.beginConnect("expired-token");
    await relationship.enrollmentBegins();
    relationship.loseEnrollmentResponse();
    await connecting.result;
    relationship.rejectNextEnrollment(403);

    const unhandledRejections = await captureUnhandledRejections(() => relationship!.retry());
    const status = await relationship.status();

    expect(status).toMatchObject({ state: "not_connected" });
    expect(relationship.relationshipFile()).toBeNull();
    expect(relationship.pendingRelationshipRetries()).toBe(0);
    expect(unhandledRejections).toEqual([]);
  });

  test.each(["{not-json", JSON.stringify({ version: 1, state: "unknown" })])(
    "an invalid relationship file is quarantined without blocking daemon startup",
    async (contents) => {
      relationship = await HubRelationshipHarness.start();
      await relationship.corruptRelationshipFile(contents);

      await relationship.startStoppedDaemon();

      expect(await relationship.status()).toMatchObject({ state: "not_connected" });
      expect(relationship.relationshipFile()).toBeNull();
      expect(await relationship.quarantinedRelationshipFiles()).toHaveLength(1);
    },
  );

  test("legacy execution scope migrates once to the semantic permission", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.corruptRelationshipFile(
      JSON.stringify({
        version: 1,
        state: "active",
        relationship: {
          daemonId: "daemon-legacy",
          idempotencyKey: "ceremony-legacy",
          hubOrigin: "https://hub.test",
          createdAt: "2026-07-13T00:00:00.000Z",
          scopes: ["hub.execution.*"],
        },
        credential: { secret: "credential" },
        transport: { kind: "direct_websocket", webSocketUrl: "wss://hub.test/daemon" },
      }),
    );

    await relationship.startStoppedDaemon();

    expect(relationship.relationshipFile()).toMatchObject({
      version: 2,
      relationship: { permissions: ["hub.execute"] },
    });
    expect(await relationship.status()).toMatchObject({ permissions: ["hub.execute"] });
  });

  test.each([
    ["a non-HTTP scheme", "ftp://hub.test"],
    ["embedded credentials", "https://user:password@hub.test"],
    ["a query", "https://hub.test?token=secret"],
    ["a fragment", "https://hub.test#secret"],
  ])("a persisted Hub origin with %s is quarantined before startup", async (_, hubOrigin) => {
    relationship = await HubRelationshipHarness.start();
    await relationship.corruptRelationshipFile(
      JSON.stringify({
        version: 1,
        state: "pending",
        relationship: {
          daemonId: "daemon-1",
          idempotencyKey: "ceremony-1",
          hubOrigin,
          createdAt: "2026-07-13T00:00:00.000Z",
          scopes: ["hub.execution.*"],
        },
        credential: { secret: "credential" },
        enrollment: { token: "enrollment-token" },
        identity: { serverId: "server-1", daemonPublicKey: "public-key" },
      }),
    );

    await relationship.startStoppedDaemon();

    expect(await relationship.status()).toMatchObject({ state: "not_connected" });
    expect(relationship.relationshipFile()).toBeNull();
    expect(await relationship.quarantinedRelationshipFiles()).toHaveLength(1);
    expect(relationship.enrollmentAttempts()).toEqual([]);
  });

  test("a persisted Hub relationship cannot widen its local permissions", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;
    const persisted = relationship.relationshipFile();
    expect(persisted).not.toBeNull();
    persisted!.relationship.permissions = ["*"];
    await relationship.corruptRelationshipFile(JSON.stringify(persisted));
    const socketAttemptsBeforeRestart = relationship.socketAttempts();

    await relationship.startStoppedDaemon();

    expect(await relationship.status()).toMatchObject({ state: "not_connected" });
    expect(relationship.relationshipFile()).toBeNull();
    expect(await relationship.quarantinedRelationshipFiles()).toHaveLength(1);
    expect(relationship.socketAttempts()).toBe(socketAttemptsBeforeRestart);
  });

  test("a persisted non-WebSocket transport is quarantined before daemon startup", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.corruptRelationshipFile(
      JSON.stringify({
        version: 1,
        state: "active",
        relationship: {
          id: "relationship-1",
          idempotencyKey: "ceremony-1",
          hubOrigin: "https://hub.test",
          createdAt: "2026-07-13T00:00:00.000Z",
          scopes: ["hub.execution.*"],
        },
        credential: { secret: "credential" },
        transport: { kind: "direct_websocket", webSocketUrl: "ftp://hub.test/daemon" },
      }),
    );

    await relationship.startStoppedDaemon();

    expect(await relationship.status()).toMatchObject({ state: "not_connected" });
    expect(relationship.relationshipFile()).toBeNull();
    expect(await relationship.quarantinedRelationshipFiles()).toHaveLength(1);
    expect(relationship.socketAttempts()).toBe(0);
  });

  test("a persisted WebSocket transport with a fragment is quarantined before startup", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.corruptRelationshipFile(
      JSON.stringify({
        version: 1,
        state: "active",
        relationship: {
          id: "relationship-1",
          idempotencyKey: "ceremony-1",
          hubOrigin: "https://hub.test",
          createdAt: "2026-07-13T00:00:00.000Z",
          scopes: ["hub.execution.*"],
        },
        credential: { secret: "credential" },
        transport: {
          kind: "direct_websocket",
          webSocketUrl: "wss://hub.test/daemon#fragment",
        },
      }),
    );

    await relationship.startStoppedDaemon();

    expect(await relationship.status()).toMatchObject({ state: "not_connected" });
    expect(relationship.relationshipFile()).toBeNull();
    expect(await relationship.quarantinedRelationshipFiles()).toHaveLength(1);
    expect(relationship.socketAttempts()).toBe(0);
  });

  test("disconnect revokes an ambiguous pending enrollment before removing local authority", async () => {
    relationship = await HubRelationshipHarness.start();
    relationship.holdEnrollment();
    const connecting = relationship.beginConnect("one-time-token");
    const enrollment = await relationship.enrollmentBegins();
    const credential = relationship.relationshipFile()?.credential?.secret;
    relationship.loseEnrollmentResponse();
    await connecting.result;
    relationship.failRevocations(1);

    const disconnected = await relationship.disconnect();
    const reconnected = await relationship.beginConnect("fresh-token").result;

    expect(disconnected).toMatchObject({
      state: "not_connected",
      hubOrigin: null,
      warning: expect.stringContaining("server-side revocation may remain pending"),
    });
    expect(reconnected.state).toBe("connecting");
    expect(relationship.revocationAttempts()).toBe(1);
    expect(relationship.latestRevocation()).toEqual(
      expect.objectContaining({
        daemonId: enrollment.daemonId,
        hubOrigin: enrollment.hubOrigin,
        credential,
      }),
    );
    expect(relationship.pendingRelationshipRetries()).toBe(0);
    expect(relationship.loggableValues(disconnected)).toContain(
      "Failed to notify Hub before removing local relationship",
    );
  });

  test("disconnect revokes only after an in-flight enrollment settles", async () => {
    relationship = await HubRelationshipHarness.start();
    relationship.holdEnrollment();
    const connecting = relationship.beginConnect("one-time-token");
    const enrollment = await relationship.enrollmentBegins();

    const disconnecting = relationship.beginDisconnect();
    await relationship.connectionStateBecomes("disconnecting");
    expect(relationship.relationshipFile()?.state).toBe("disconnecting");
    expect(relationship.revocationAttempts()).toBe(0);

    relationship.completeEnrollment();
    await connecting.result;
    const disconnected = await disconnecting.result;

    expect(disconnected.state).toBe("not_connected");
    expect(relationship.latestRevocation()?.daemonId).toBe(enrollment.daemonId);
    expect(relationship.revocationAttempts()).toBe(1);
    expect(relationship.socketAttempts()).toBe(0);
    expect(relationship.relationshipFile()).toBeNull();
  });

  test("disconnect persists terminal intent only while remote notification is in flight", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;
    relationship.holdRevocation();

    const disconnecting = relationship.beginDisconnect();
    await relationship.relationshipStateBecomes("disconnecting");

    expect(await relationship.status()).toMatchObject({ state: "disconnecting" });
    expect(relationship.pendingRelationshipRetries()).toBe(0);

    relationship.completeRevocation();
    await expect(disconnecting.result).resolves.toMatchObject({ state: "not_connected" });
    expect(relationship.relationshipFile()).toBeNull();
  });

  test("force disconnect does not wait for or notify an in-flight enrollment", async () => {
    relationship = await HubRelationshipHarness.start();
    relationship.holdEnrollment();
    const connecting = relationship.beginConnect("one-time-token");
    await relationship.enrollmentBegins();

    const disconnected = await relationship.disconnect(true);

    expect(disconnected).toMatchObject({ state: "not_connected", hubOrigin: null });
    expect(relationship.revocationAttempts()).toBe(0);
    expect(relationship.relationshipFile()).toBeNull();

    relationship.completeEnrollment();
    await connecting.result;
    expect(relationship.socketAttempts()).toBe(0);
    expect(await relationship.status()).toMatchObject({ state: "not_connected", hubOrigin: null });
  });

  test("daemon restart reconnects the same durable relationship", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;
    const id = relationship.relationshipFile()?.relationship.daemonId;
    relationship.connectLatestSocket();
    await relationship.socketDialed();

    await relationship.restartDaemon();
    await relationship.socketDialed();

    expect(relationship.relationshipFile()?.relationship.daemonId).toBe(id);
    expect(relationship.socketAttempts()).toBe(2);
  });

  test("daemon restart closes an interrupted owned turn without replaying its prompt", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;
    await relationship.socketDialed();
    relationship.connectLatestSocket();
    const daemonId = relationship.relationshipFile()?.relationship.daemonId;
    const prompt = "sleep 30";
    relationship.beginOwnedCreate("running-create", "execution-running", {
      prompt,
      modeId: "full-access",
    });
    const created = await relationship.ownedCreateResult("running-create");
    const running = await relationship.ownedRunningUpdate(created.payload.agentId!);

    await relationship.restartDaemon();
    await relationship.socketDialed();
    relationship.connectLatestSocket();
    relationship.beginOwnedCreate("running-duplicate", "execution-running", { prompt });
    const duplicate = await relationship.ownedCreateResult("running-duplicate");
    expect(duplicate).toMatchObject({
      payload: {
        success: true,
        executionId: "execution-running",
        agentId: created.payload.agentId,
        agent: { id: created.payload.agentId, status: "closed" },
      },
    });
    const durableAgentIds = await relationship.durableOwnedAgentIds();

    expect(running).toMatchObject({
      executionId: "execution-running",
      agentId: created.payload.agentId,
      agent: { id: created.payload.agentId, status: "running" },
    });
    expect(relationship.relationshipFile()?.relationship.daemonId).toBe(daemonId);
    expect(durableAgentIds).toEqual([created.payload.agentId]);
    expect(relationship.executionProviderCreations()).toBe(1);
    expect(relationship.providerResumes()).toBe(0);
    expect(relationship.providerPromptTexts()).toEqual([prompt]);
    expect(relationship.latestOwnedTurnCompletions(created.payload.agentId!)).toBe(0);
  });

  test("an owned execution does not persist a daemon-restart prompt intent", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;
    relationship.connectLatestSocket();
    relationship.beginOwnedCreate("intent-create", "execution-intent", { prompt: "sleep 30" });
    await relationship.ownedCreateResult("intent-create");

    expect(await relationship.hubExecutionIntentFiles()).toEqual([]);
  });

  test("an ordinary duplicate create does not replay a completed owned turn", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;
    relationship.connectLatestSocket();
    const prompt = "respond with exactly: completed once";
    relationship.beginOwnedCreate("completed-create", "execution-completed", { prompt });
    const created = await relationship.ownedCreateResult("completed-create");
    await relationship.ownedTurnCompletion(created.payload.agentId!);

    relationship.beginOwnedCreate("completed-duplicate", "execution-completed", { prompt });
    const duplicate = await relationship.ownedCreateResult("completed-duplicate");

    expect(duplicate).toMatchObject({
      type: "hub.execution.agent.create.response",
      payload: {
        success: true,
        executionId: "execution-completed",
        agentId: created.payload.agentId,
        agent: { status: "idle" },
      },
    });
    expect(relationship.providerPromptTexts()).toEqual([prompt]);
    expect(await relationship.durableOwnedAgentIds()).toEqual([created.payload.agentId]);
    expect(relationship.latestOwnedTurnCompletions(created.payload.agentId!)).toBe(1);
  });

  test("daemon restart closes a completed owned session without replaying its prompt", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;
    relationship.connectLatestSocket();
    const prompt = "respond with exactly: already completed";
    relationship.beginOwnedCreate("idle-create", "execution-idle", { prompt });
    const created = await relationship.ownedCreateResult("idle-create");
    await relationship.ownedTurnCompletion(created.payload.agentId!);

    await relationship.restartDaemon();
    await relationship.socketDialed();
    relationship.connectLatestSocket();
    relationship.beginOwnedCreate("idle-retry", "execution-idle", { prompt });
    const retried = await relationship.ownedCreateResult("idle-retry");

    expect(retried).toMatchObject({
      payload: {
        executionId: "execution-idle",
        agentId: created.payload.agentId,
        agent: { id: created.payload.agentId, status: "closed" },
      },
    });
    expect(relationship.providerPromptTexts()).toEqual([prompt]);
    expect(relationship.providerResumes()).toBe(0);
    expect(relationship.latestOwnedTurnCompletions(created.payload.agentId!)).toBe(0);
  });

  test("daemon restart closes a failed owned session without replaying its prompt", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;
    relationship.connectLatestSocket();
    const prompt = "emit a turn failure";
    relationship.beginOwnedCreate("failed-create", "execution-failed", { prompt });
    const created = await relationship.ownedCreateResult("failed-create");
    const failed = await relationship.ownedTurnFailure(created.payload.agentId!);

    await relationship.restartDaemon();
    await relationship.socketDialed();
    relationship.connectLatestSocket();
    relationship.beginOwnedCreate("failed-retry", "execution-failed", { prompt });
    const retried = await relationship.ownedCreateResult("failed-retry");

    expect(failed).toMatchObject({
      executionId: "execution-failed",
      agentId: created.payload.agentId,
      event: { type: "turn_failed" },
    });
    expect(retried).toMatchObject({
      payload: {
        executionId: "execution-failed",
        agentId: created.payload.agentId,
        agent: { id: created.payload.agentId, status: "closed" },
      },
    });
    expect(relationship.providerPromptTexts()).toEqual([prompt]);
    expect(relationship.providerResumes()).toBe(0);
    expect(relationship.latestOwnedTurnCompletions(created.payload.agentId!)).toBe(0);
  });

  test("Hub revocation leaves no execution intent artifacts", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;
    relationship.connectLatestSocket();
    relationship.beginOwnedCreate("revoked-create", "execution-revoked", { prompt: "sleep 30" });
    await relationship.ownedCreateResult("revoked-create");

    relationship.rejectRelationship(401);

    expect(await relationship.hubExecutionIntentFiles()).toEqual([]);
  });

  test("stale socket generations cannot replace or unregister the current socket", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;
    relationship.closeSocket(0, 1006);
    await relationship.retry();
    relationship.connectSocket(1);

    relationship.connectSocket(0);
    relationship.closeSocket(0, 1000);
    const messages = relationship.sendHubRequestOnLatest({
      type: "daemon.get_status.request",
      requestId: "still-current",
    });

    expect(messages).toContainEqual({
      type: "rpc_error",
      payload: {
        requestId: "still-current",
        requestType: "daemon.get_status.request",
        error: "Session is not authorized for daemon.get_status.request",
        code: "access_denied",
      },
    });
    expect(relationship.socketAttempts()).toBe(2);
  });

  test("replayed create across socket generations shares one pending durable execution", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;
    relationship.connectLatestSocket();
    relationship.holdAgentCreation();
    relationship.beginOwnedCreate("first-create");
    await relationship.agentCreationAttempts(1);

    relationship.closeLatestSocket(1006);
    await relationship.retry();
    relationship.connectLatestSocket();
    relationship.beginOwnedCreate("replayed-create");
    relationship.finishAgentCreation();

    const replayed = await relationship.ownedCreateResult("replayed-create");
    const durableAgentIds = await relationship.durableOwnedAgentIds();

    expect(relationship.socketDeliveredResponse(0, "first-create")).toBe(false);
    expect(replayed).toMatchObject({
      type: "hub.execution.agent.create.response",
      payload: {
        success: true,
        executionId: "execution-race",
        agentId: durableAgentIds[0],
      },
    });
    expect(relationship.executionProviderCreations()).toBe(1);
    expect(durableAgentIds).toHaveLength(1);
  });

  test("idempotent retry waits for a pending create across socket generations", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;
    relationship.connectLatestSocket();
    relationship.holdAgentCreation();
    relationship.beginOwnedCreate("pending-create", "pending-execution");
    await relationship.agentCreationAttempts(1);

    relationship.closeLatestSocket(1006);
    await relationship.retry();
    relationship.connectLatestSocket();
    relationship.beginOwnedCreate("pending-retry", "pending-execution");
    relationship.finishAgentCreation();

    await expect(relationship.ownedCreateResult("pending-retry")).resolves.toMatchObject({
      payload: {
        executionId: "pending-execution",
        agentId: expect.any(String),
        agent: { id: expect.any(String) },
      },
    });
    expect(relationship.executionProviderCreations()).toBe(1);
    expect(await relationship.durableOwnedAgentIds()).toHaveLength(1);
  });

  test("force disconnect fences a pending create before removing authority", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;
    relationship.connectLatestSocket();
    relationship.holdAgentCreation();
    relationship.beginOwnedCreate("cancelled-create", "cancelled-execution", {
      worktree: { mode: "branch-off", newBranch: "cancelled-hub-create" },
    });
    await relationship.agentCreationAttempts(1);

    const disconnecting = relationship.beginDisconnect(true);
    await relationship.relationshipStateBecomes(null);
    relationship.finishAgentCreation();
    await disconnecting.result;

    expect(relationship.activeOwnedAgentIds()).toEqual([]);
    expect(await relationship.durableOwnedAgentIds()).toEqual([]);
    expect(await relationship.listedWorktrees()).toHaveLength(1);
  });

  test("re-enrollment gives the same daemon fresh execution authority", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;
    relationship.connectLatestSocket();
    relationship.beginOwnedCreate("first-create", "first-execution");
    const first = await relationship.ownedCreateResult("first-create");
    const daemonId = relationship.relationshipFile()?.relationship.daemonId;

    await relationship.disconnect();
    await relationship.beginConnect("fresh-token").result;
    relationship.connectLatestSocket();
    relationship.beginOwnedCreate("second-create", "second-execution");
    const second = await relationship.ownedCreateResult("second-create");

    expect(relationship.relationshipFile()?.relationship.daemonId).toBe(daemonId);
    expect(first).toMatchObject({
      payload: { success: true, executionId: "first-execution", error: null },
    });
    expect(second).toMatchObject({
      payload: { success: true, executionId: "second-execution", error: null },
    });
    expect(await relationship.durableOwnedAgentIds()).toHaveLength(2);
  });

  test("daemon shutdown fences a pending create before closing owned agents", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;
    relationship.connectLatestSocket();
    relationship.holdAgentCreation();
    relationship.beginOwnedCreate("shutdown-create", "execution-shutdown", { prompt: "sleep 30" });
    await relationship.agentCreationAttempts(1);

    const shutdown = relationship.shutdownDaemon();
    relationship.finishAgentCreation();
    await shutdown;

    expect(relationship.socketDeliveredResponse(0, "shutdown-create")).toBe(false);
    expect(await relationship.durableOwnedAgentIdsOnDisk()).toEqual([]);
  });

  test.each([
    [4403, "Hub revoked this relationship"],
    [401, "Hub rejected socket authentication (401)"],
    [403, "Hub rejected socket authentication (403)"],
  ] as const)("authentication rejection %s revokes permanently", async (code, reason) => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect("private-token").result;
    const enrollment = relationship.enrollmentAttempts()[0];
    const secret = relationship.relationshipFile()?.credential?.secret;
    relationship.rejectRelationship(code);

    await relationship.restartDaemon();
    const status = await relationship.status();
    const persisted = relationship.relationshipFile();

    expect(status).toMatchObject({
      state: "revoked",
      daemonId: enrollment.daemonId,
      hubOrigin: "https://hub.test",
      permissions: ["hub.execute"],
      lastError: reason,
    });
    expect(persisted?.state).toBe("revoked");
    expect(persisted?.relationship).toMatchObject({
      daemonId: enrollment.daemonId,
      hubOrigin: "https://hub.test",
      permissions: ["hub.execute"],
    });
    expect(persisted?.reason).toBe(reason);
    expect(persisted).not.toHaveProperty("credential");
    expect(persisted).not.toHaveProperty("relationship.idempotencyKey");
    expect(relationship.socketAttempts()).toBe(1);
    const loggable = relationship.loggableValues(status);
    const reconstructed = JSON.stringify({ status, persisted });
    expect(reconstructed).not.toContain(secret);
    expect(reconstructed).not.toContain(enrollment.credentialVerifier);
    expect(reconstructed).not.toContain(enrollment.token);
    expect(reconstructed).not.toContain(enrollment.idempotencyKey);
    expect(loggable).not.toContain(secret);
    expect(loggable).not.toContain(enrollment.credentialVerifier);
    expect(loggable).not.toContain(enrollment.token);
    expect(loggable).not.toContain(enrollment.idempotencyKey);
  });

  test("offline disconnect removes local authority after one notify attempt", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;
    relationship.connectLatestSocket();
    relationship.failRevocations(3);

    const disconnected = await relationship.disconnect();
    await relationship.restartDaemon();

    expect(disconnected).toMatchObject({
      state: "not_connected",
      hubOrigin: null,
      warning: expect.stringContaining("server-side revocation may remain pending"),
    });
    expect(await relationship.status()).toMatchObject({ state: "not_connected", hubOrigin: null });
    expect(relationship.revocationAttempts()).toBe(1);
    expect(relationship.socketAttempts()).toBe(1);
    expect(relationship.pendingRelationshipRetries()).toBe(0);
    expect(relationship.relationshipFile()).toBeNull();
  });

  test("successful disconnect notifies the Hub and returns clean local status", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;

    const disconnected = await relationship.disconnect();

    expect(disconnected).toMatchObject({
      state: "not_connected",
      hubOrigin: null,
      lastError: null,
    });
    expect(disconnected).not.toHaveProperty("warning");
    expect(relationship.revocationAttempts()).toBe(1);
    expect(await relationship.status()).toMatchObject({ state: "not_connected", lastError: null });
  });

  test("force disconnect removes local authority without notifying the Hub", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;

    const forced = await relationship.disconnect(true);

    expect(forced).toMatchObject({ state: "not_connected", hubOrigin: null });
    expect(forced).not.toHaveProperty("warning");
    expect(relationship.revocationAttempts()).toBe(0);
    expect(relationship.loggableValues(forced)).not.toContain(
      "Failed to notify Hub before removing local relationship",
    );
    expect(relationship.relationshipFile()).toBeNull();
  });

  test("startup removes a legacy persisted disconnecting relationship", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;
    const active = relationship.relationshipFile();
    await relationship.corruptRelationshipFile(
      JSON.stringify({ ...active, state: "disconnecting" }),
    );

    await relationship.startStoppedDaemon();

    expect(await relationship.status()).toMatchObject({ state: "not_connected", hubOrigin: null });
    expect(relationship.relationshipFile()).toBeNull();
    expect(relationship.revocationAttempts()).toBe(0);
    expect(relationship.pendingRelationshipRetries()).toBe(0);
    expect(relationship.loggableValues(await relationship.status())).toContain(
      "Removed legacy disconnecting Hub relationship during startup",
    );
  });

  test("disconnect leaves no intent artifacts and shutdown closes the owned agent", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect().result;
    relationship.connectLatestSocket();
    relationship.beginOwnedCreate("orphan-create", "execution-orphan", { prompt: "sleep 30" });
    const created = await relationship.ownedCreateResult("orphan-create");
    expect(created).toMatchObject({ payload: { agent: { status: "running" } } });

    await relationship.disconnect(true);
    expect(await relationship.hubExecutionIntentFiles()).toEqual([]);
    await relationship.restartDaemon();

    expect(await relationship.storedOwnedStatus(created.payload.agentId!)).toBe("closed");
  });

  test("migrates a legacy persisted pending identity so the raw key is scrubbed before retrying enrollment", async () => {
    relationship = await HubRelationshipHarness.start();
    const rawPublicKey = relationship.daemonPublicKeyB64();
    const expectedFingerprint = `sha256:${createHash("sha256").update(rawPublicKey).digest("hex")}`;
    await relationship.corruptRelationshipFile(
      JSON.stringify({
        version: 2,
        state: "pending",
        relationship: {
          daemonId: "daemon-legacy-pending",
          idempotencyKey: "ceremony-legacy-pending",
          hubOrigin: "https://hub.test",
          createdAt: "2026-07-13T00:00:00.000Z",
          permissions: ["hub.execute"],
        },
        credential: { secret: "credential" },
        enrollment: { token: "enrollment-token" },
        identity: { serverId: "server-1", daemonPublicKey: rawPublicKey },
      }),
    );

    relationship.holdEnrollment();
    const startup = relationship.startStoppedDaemon();
    const enrollment = await relationship.enrollmentBegins();
    const pending = relationship.enrollmentInvocation();

    expect(enrollment.daemonPublicKey).toBe(expectedFingerprint);
    expect(JSON.stringify(pending.record)).not.toContain(rawPublicKey);
    expect(pending.record.identity).toEqual({
      serverId: "server-1",
      daemonKeyFingerprint: expectedFingerprint,
    });

    relationship.completeEnrollment();
    await startup;
  });

  test.skipIf(process.platform === "win32")(
    "preserves a valid migrated pending relationship when rewriting the file fails",
    async () => {
      relationship = await HubRelationshipHarness.start();
      const rawPublicKey = relationship.daemonPublicKeyB64();
      const expectedFingerprint = `sha256:${createHash("sha256").update(rawPublicKey).digest("hex")}`;
      await relationship.shutdownDaemon();

      const readonlyDir = path.join(tmpdir(), `paseo-readonly-hub-${Date.now()}`);
      mkdirSync(readonlyDir, { recursive: true });
      const targetFile = path.join(readonlyDir, "hub-relationship.json");
      writeFileSync(
        targetFile,
        JSON.stringify({
          version: 2,
          state: "pending",
          relationship: {
            daemonId: "daemon-readonly-pending",
            idempotencyKey: "ceremony-readonly-pending",
            hubOrigin: "https://hub.test",
            createdAt: "2026-07-13T00:00:00.000Z",
            permissions: ["hub.execute"],
          },
          credential: { secret: "credential" },
          enrollment: { token: "enrollment-token" },
          identity: { serverId: "server-1", daemonPublicKey: rawPublicKey },
        }),
        { mode: 0o600 },
      );
      chmodSync(readonlyDir, 0o500);

      try {
        const relationshipPath = path.join(relationship.homePath(), "hub-relationship.json");
        rmSync(relationshipPath, { force: true });
        symlinkSync(targetFile, relationshipPath);

        relationship.holdEnrollment();
        const startup = relationship.startStoppedDaemon();
        const enrollment = await Promise.race([
          relationship.enrollmentBegins(),
          startup.then(() => {
            throw new Error("Expected pending enrollment to start instead of being discarded");
          }),
        ]);

        expect(enrollment.daemonPublicKey).toBe(expectedFingerprint);
        expect(await relationship.quarantinedRelationshipFiles()).toEqual([]);

        chmodSync(readonlyDir, 0o700);
        relationship.completeEnrollment();
        await startup;
        await relationship.socketDialed();
        relationship.connectLatestSocket();
        expect(await relationship.status()).toMatchObject({ state: "connected" });
      } finally {
        chmodSync(readonlyDir, 0o700);
        rmSync(readonlyDir, { recursive: true, force: true });
      }
    },
  );

  test("Hub enrollment and persisted state carry a SHA-256 fingerprint instead of the raw pairing public key", async () => {
    relationship = await HubRelationshipHarness.start();
    const rawPublicKey = relationship.daemonPublicKeyB64();
    const expectedFingerprint = `sha256:${createHash("sha256").update(rawPublicKey).digest("hex")}`;
    relationship.holdEnrollment();
    const connecting = relationship.beginConnect("one-time-token");

    const enrollment = await relationship.enrollmentBegins();
    const pending = relationship.enrollmentInvocation();

    expect(enrollment.daemonPublicKey).toBe(expectedFingerprint);
    expect(enrollment.daemonPublicKey).not.toBe(rawPublicKey);
    expect(JSON.stringify(pending.record)).not.toContain(rawPublicKey);
    expect(pending.record.identity).toEqual({
      serverId: expect.any(String),
      daemonKeyFingerprint: expectedFingerprint,
    });

    relationship.completeEnrollment();
    await connecting.result;
    await relationship.socketDialed();
    expect(JSON.stringify(relationship.relationshipFile())).not.toContain(rawPublicKey);
  });

  test("an owner caller can connect and grant or revoke any permissions", async () => {
    relationship = await HubRelationshipHarness.start();

    await relationship.withTrustedClient(async (client) => {
      const connected = await client.connectHub("https://hub.test", "owner-token", [
        "hub.execute",
        "workspace.write",
      ]);
      expect(connected.status.permissions).toEqual(["hub.execute", "workspace.write"]);

      const granted = await client.updateHubPermissions({ grant: ["daemon.manage"] });
      expect(granted.status.permissions).toEqual([
        "hub.execute",
        "workspace.write",
        "daemon.manage",
      ]);

      const revoked = await client.updateHubPermissions({ revoke: ["workspace.write"] });
      expect(revoked.status.permissions).toEqual(["hub.execute", "daemon.manage"]);
    });

    expect(relationship.relationshipFile()?.relationship.permissions).toEqual([
      "hub.execute",
      "daemon.manage",
    ]);
  });

  test("a caller with access.manage can grant and revoke within its own permissions but cannot grant wider permissions via updatePermissions", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect("owner-token", "https://hub.test", false).result;
    relationship.connectLatestSocket();

    await relationship.withClientPermissions(
      ["access.manage", "workspace.read"],
      async (restricted) => {
        const granted = await restricted.updateHubPermissions({ grant: ["workspace.read"] });
        expect(granted.status.permissions).toEqual(["workspace.read"]);
        expect(relationship.relationshipFile()?.relationship.permissions).toEqual([
          "workspace.read",
        ]);

        const revoked = await restricted.updateHubPermissions({ revoke: ["workspace.read"] });
        expect(revoked.status.permissions).toEqual([]);
        expect(relationship.relationshipFile()?.relationship.permissions).toEqual([]);

        const updatesBeforeRejected = relationship.permissionUpdateAttempts().length;

        for (const forbidden of ["hub.execute", "workspace.write"] as const) {
          await expectAccessDenied(restricted.updateHubPermissions({ grant: [forbidden] }));
        }

        expect(relationship.permissionUpdateAttempts()).toHaveLength(updatesBeforeRejected);
      },
    );

    expect(relationship.relationshipFile()?.relationship.permissions).toEqual([]);
    const hubResponses = relationship.sendHubRequestOnLatest({
      type: "hub.execution.agent.create.request",
      requestId: "blocked-hub-exec",
      executionId: "execution-blocked",
      provider: "codex",
      cwd: "/workspace",
      prompt: "Should not run",
    });
    expect(hubResponses).toContainEqual({
      type: "rpc_error",
      payload: {
        requestId: "blocked-hub-exec",
        requestType: "hub.execution.agent.create.request",
        error: "Session is not authorized for hub.execution.agent.create.request",
        code: "access_denied",
      },
    });
  });

  test("a caller cannot connect a Hub relationship with permissions it does not hold", async () => {
    relationship = await HubRelationshipHarness.start();

    await relationship.withClientPermissions(
      ["tunnel.manage", "access.manage", "workspace.read"],
      async (restricted) => {
        for (const forbidden of ["hub.execute", "workspace.write"] as const) {
          await expectAccessDenied(
            restricted.connectHub("https://hub.test", "restricted-token", [forbidden]),
          );
        }

        expect(relationship.enrollmentAttempts()).toEqual([]);
        expect(relationship.relationshipFile()).toBeNull();

        const connected = await restricted.connectHub("https://hub.test", "restricted-token", [
          "workspace.read",
        ]);
        expect(connected.status.permissions).toEqual(["workspace.read"]);
      },
    );

    expect(relationship.relationshipFile()?.relationship.permissions).toEqual(["workspace.read"]);
  });

  test("a caller cannot resume a pending Hub enrollment whose permissions exceed its own", async () => {
    relationship = await HubRelationshipHarness.start();
    relationship.holdEnrollment();
    const pendingConnect = relationship.beginConnect("expired-token", "https://hub.test", true);
    await relationship.enrollmentBegins();
    relationship.loseEnrollmentResponse();
    await pendingConnect.result;
    expect(relationship.enrollmentAttempts()).toHaveLength(1);

    await relationship.withClientPermissions(
      ["tunnel.manage", "access.manage", "workspace.read"],
      async (restricted) => {
        await expectAccessDenied(
          restricted.connectHub("https://hub.test", "fresh-token", ["workspace.read"]),
        );
      },
    );

    expect(relationship.enrollmentAttempts()).toHaveLength(1);
    expect(relationship.relationshipFile()?.state).toBe("pending");
  });

  test("a wider remote Hub permission response is refused and never applied to the Hub session", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect("owner-token", "https://hub.test", false).result;
    relationship.connectLatestSocket();
    relationship.returnUpdatePermissions(["workspace.read", "hub.execute"]);

    await relationship.withClientPermissions(
      ["access.manage", "workspace.read"],
      async (restricted) => {
        await expectAccessDenied(restricted.updateHubPermissions({ grant: ["workspace.read"] }));
      },
    );

    expect(relationship.relationshipFile()?.relationship.permissions).toEqual([]);
    const hubResponses = relationship.sendHubRequestOnLatest({
      type: "hub.execution.agent.create.request",
      requestId: "widened-response-blocked",
      executionId: "execution-widened-response",
      provider: "codex",
      cwd: "/workspace",
      prompt: "Should not run",
    });
    expect(hubResponses).toContainEqual({
      type: "rpc_error",
      payload: {
        requestId: "widened-response-blocked",
        requestType: "hub.execution.agent.create.request",
        error: "Session is not authorized for hub.execution.agent.create.request",
        code: "access_denied",
      },
    });
  });

  test("a wider remote Hub enrollment response is refused for a restricted caller", async () => {
    relationship = await HubRelationshipHarness.start();
    relationship.returnEnrollmentPermissions(["workspace.read", "hub.execute"]);

    await relationship.withClientPermissions(
      ["tunnel.manage", "access.manage", "workspace.read"],
      async (restricted) => {
        const connected = await restricted.connectHub("https://hub.test", "restricted-token", [
          "workspace.read",
        ]);
        expect(connected.status.state).toBe("reconnecting");
        expect(connected.status.permissions).toEqual(["workspace.read"]);
      },
    );

    expect(relationship.relationshipFile()?.state).toBe("pending");
    expect(relationship.relationshipFile()?.relationship.permissions).toEqual(["workspace.read"]);
    expect(relationship.socketAttempts()).toBe(0);
  });

  test("concurrent Hub permission updates serialize cleanly without losing changes", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect("owner-token", "https://hub.test", false).result;

    relationship.holdPermissionUpdate();
    await relationship.withTrustedClient(async (client) => {
      let released = false;
      const first = client.updateHubPermissions({ grant: ["workspace.read"] });
      let second: ReturnType<typeof client.updateHubPermissions> | undefined;
      try {
        const firstRequest = await relationship!.permissionUpdateBegins();
        expect(firstRequest.permissions).toEqual(["workspace.read"]);

        second = client.updateHubPermissions({ grant: ["daemon.read"] });
        // `getHubStatus` follows `second` on the same WebSocket, confirming `second` entered the queue.
        await client.getHubStatus();
        expect(relationship!.permissionUpdateAttempts()).toHaveLength(1);

        relationship!.completePermissionUpdate();
        released = true;
        const secondRequest = await relationship!.permissionUpdateBegins();
        expect(secondRequest.permissions).toEqual(["workspace.read", "daemon.read"]);

        const [firstResult, secondResult] = await Promise.all([first, second]);
        expect(firstResult.status.permissions).toEqual(["workspace.read"]);
        expect(secondResult.status.permissions).toEqual(["workspace.read", "daemon.read"]);
      } finally {
        if (!released) {
          relationship!.completePermissionUpdate();
        }
        await Promise.allSettled([first, ...(second ? [second] : [])]);
      }
    });

    expect(relationship.relationshipFile()?.relationship.permissions).toEqual([
      "workspace.read",
      "daemon.read",
    ]);
  });

  test.each([
    {
      name: "queued Hub permission update re-checks live caller permissions when dequeued",
      secondUpdate: { grant: ["hub.execute"], revoke: [] as string[] },
      updatedCallerPermissions: ["access.manage", "workspace.read"] as DaemonPermission[],
    },
    {
      name: "queued Hub permission revoke rejects if the caller loses access.manage before execution",
      secondUpdate: { grant: [] as string[], revoke: ["workspace.read"] },
      updatedCallerPermissions: ["workspace.read"] as DaemonPermission[],
    },
  ])("$name", async ({ secondUpdate, updatedCallerPermissions }) => {
    const paseoHome = await mkdtemp(path.join(tmpdir(), "paseo-hub-queued-ceiling-"));
    let resolveFirstUpdate!: () => void;
    const firstUpdateGate = new Promise<void>((resolve) => {
      resolveFirstUpdate = resolve;
    });
    let markFirstUpdateStarted!: () => void;
    const firstUpdateStarted = new Promise<void>((resolve) => {
      markFirstUpdateStarted = resolve;
    });
    const remoteCalls: string[][] = [];
    let callerPermissions: DaemonPermission[] = ["access.manage", "hub.execute", "workspace.read"];
    const controller = new HubRelationshipController({
      paseoHome,
      hostname: "test-daemon.local",
      serverId: "server-1",
      daemonKeyFingerprint: `sha256:${createHash("sha256").update("public-key").digest("hex")}`,
      logger: pino({ level: "silent" }),
      remote: {
        async enroll(input) {
          return {
            daemonId: input.daemonId,
            permissions: input.permissions,
            webSocketUrl: "wss://hub.test/daemon",
          };
        },
        async updatePermissions(input) {
          remoteCalls.push(input.permissions.slice());
          markFirstUpdateStarted();
          await firstUpdateGate;
          return { permissions: input.permissions };
        },
        async revoke() {},
        openSocket() {
          return { close: () => undefined };
        },
      },
      attachSocket: async () => undefined,
      updateAttachedPermissions: () => undefined,
      createExecutionAgents: () => ({
        create: async () => {
          throw new Error("Unexpected agent creation");
        },
        subscribe: () => () => undefined,
        invalidateAuthority: async () => undefined,
      }),
    });

    try {
      await controller.connect({
        hubUrl: "https://hub.test",
        token: "token",
        permissions: [],
        callerPermissions: () => callerPermissions,
      });

      const first = controller.updatePermissions({
        grant: ["workspace.read"],
        revoke: [],
        callerPermissions: () => OWNER_PERMISSIONS,
      });
      await firstUpdateStarted;

      const second = controller.updatePermissions({
        ...secondUpdate,
        callerPermissions: () => callerPermissions,
      });

      // Narrow the caller's permissions while `second` is waiting in the queue.
      callerPermissions = updatedCallerPermissions;
      resolveFirstUpdate();

      await expect(first).resolves.toMatchObject({ permissions: ["workspace.read"] });
      await expect(second).rejects.toBeInstanceOf(PermissionCeilingError);
      expect(remoteCalls).toEqual([["workspace.read"]]);
      expect(controller.status().permissions).toEqual(["workspace.read"]);
    } finally {
      resolveFirstUpdate();
      await controller.stop();
      await rm(paseoHome, { recursive: true, force: true });
    }
  });

  test("queued Hub permission updates reject if the Hub relationship changes", async () => {
    relationship = await HubRelationshipHarness.start();
    await relationship.beginConnect("owner-token", "https://hub.test", false).result;

    relationship.holdPermissionUpdate();
    await relationship.withTrustedClient(async (client) => {
      let released = false;
      const first = client.updateHubPermissions({ grant: ["workspace.read"] });
      let second: ReturnType<typeof client.updateHubPermissions> | undefined;
      try {
        await relationship!.permissionUpdateBegins();
        second = client.updateHubPermissions({ grant: ["daemon.read"] });
        await client.getHubStatus();

        await relationship!.disconnect(true);
        await relationship!.beginConnect("other-token", "https://other-hub.test", false).result;

        relationship!.completePermissionUpdate();
        released = true;

        await expect(first).rejects.toThrow("Hub relationship changed while updating permissions");
        await expect(second).rejects.toThrow("Hub relationship changed while updating permissions");
      } finally {
        if (!released) {
          relationship!.completePermissionUpdate();
        }
        await Promise.allSettled([first, ...(second ? [second] : [])]);
      }
    });

    expect(relationship.permissionUpdateAttempts()).toHaveLength(1);
    expect(relationship.relationshipFile()?.relationship.hubOrigin).toBe("https://other-hub.test");
    expect(relationship.relationshipFile()?.relationship.permissions).toEqual([]);
  });
});

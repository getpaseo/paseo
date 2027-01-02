import { createMessageReceiptsStub } from "../test-utils/session-stubs.js";
import { parseHostTarget } from "@getpaseo/client/node";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { withTimeout } from "../../utils/promise-timeout.js";
import { AgentManager } from "../agent/agent-manager.js";
import { TestAgentStorage as AgentStorage } from "../test-utils/agent-storage.js";
import { createTestWorkspaceRegistry } from "../test-utils/workspace-registry.js";
import { createConnectionOfferV2, encodeOfferToFragmentUrl } from "../connection-offer.js";
import { generateLocalPairingOffer } from "../pairing-offer.js";
import { createTestAgentMessages } from "../test-utils/agent-messages.js";
import {
  createTestAgentClients,
  type TestAgentClientOptions,
} from "../test-utils/fake-agent-client.js";
import { createPersistedWorkspaceRecord } from "../workspace-registry.js";
import { HostInstructionInbox } from "./inbox.js";
import { HostInstructionsRuntime } from "./runtime.js";

it("waits for registration persistence before reporting or using the credential", async () => {
  const root = await createTempDir("paseo-instruction-registration-", { cleanup: "manual" });
  const paseoHome = path.join(root, "source");
  const logger = createTestLogger();
  const agentStorage = new AgentStorage(path.join(paseoHome, "agents"), logger);
  const options = {
    paseoHome,
    serverId: "source",
    logger,
    agentManager: new AgentManager({ clients: {}, registry: agentStorage, logger }),
    agentStorage,
    workspaceRegistry: createTestWorkspaceRegistry({ paseoHome, logger }),
    relay: () => ({
      enabled: false,
      endpoint: "",
      publicEndpoint: "",
      useTls: false,
      publicUseTls: false,
    }),
  };
  let runtime: HostInstructionsRuntime | undefined;
  try {
    const { url } = await generateLocalPairingOffer({
      paseoHome: path.join(root, "destination"),
      relayRequireProtectedSecurity: true,
      includeQr: false,
    });
    if (!url) throw new Error("Expected a protected pairing offer");
    const id = randomUUID();
    const destinationId = "destination";
    const register = {
      action: "register" as const,
      destinationId,
      offer: url,
      token: `${id}.${randomBytes(32).toString("base64url")}`,
    };
    const lookup = { action: "has_registration" as const, destinationId, id };
    runtime = await HostInstructionsRuntime.open(options);
    const stagedPath = path.join(paseoHome, "host-instructions", "registrations.json");
    const submission = {
      destinationId,
      agentId: "agent",
      prompt: "Run the local check",
      workspaceId: "workspace",
    };
    // A directory at the destination prevents the atomic credential write from completing.
    await mkdir(stagedPath, { recursive: true });
    const calls = await Promise.allSettled([
      runtime.manage(lookup),
      runtime.submit(submission),
      runtime.manage(register),
    ]);
    expect(calls.map((result) => result.status)).toEqual(["rejected", "rejected", "rejected"]);

    await removeTempDir(stagedPath);
    await runtime.close();
    runtime = await HostInstructionsRuntime.open(options);
    expect(await runtime.manage(lookup)).toEqual({ hasRegistration: false });
    expect(runtime.outbox.pendingRegistrations()).toEqual([]);
    await runtime.manage(register);
    expect(await runtime.manage(lookup)).toEqual({ hasRegistration: true });
    const queued = await runtime.submit(submission);
    expect(queued.state).toBe("waiting_for_host");
    const legacy = await runtime.outbox.submit(id, {
      target: { kind: "conversation", workspaceId: "workspace", agentId: "agent" },
      prompt: "Legacy instruction without a receiver pin",
    });
    await runtime.close();
    runtime = await HostInstructionsRuntime.open(options);
    await runtime.outbox.flush(id);
    expect(await runtime.outbox.status(legacy.id)).toMatchObject({ state: "outcome_unknown" });

    const original = parseHostTarget(url);
    const otherPairing = await generateLocalPairingOffer({
      paseoHome: path.join(root, "different-receiver"),
      relayRequireProtectedSecurity: true,
      includeQr: false,
    });
    if (!otherPairing.url) throw new Error("Expected a protected pairing offer");
    const other = parseHostTarget(otherPairing.url);
    if (original.kind !== "socket" || !original.offer || other.kind !== "socket" || !other.offer) {
      throw new Error("Expected relay offers");
    }
    const replacement = await createConnectionOfferV2({
      serverId: original.offer.serverId,
      relay: original.offer.relay,
      daemonPublicKeyB64: other.offer.daemonPublicKeyB64,
      minimumSecurityMode: "protected",
    });
    await runtime.manage({
      ...register,
      offer: encodeOfferToFragmentUrl({ offer: replacement, appBaseUrl: "https://app.paseo.sh" }),
    });
    const [queuedRegistration] = runtime.outbox.pendingRegistrations();
    if (!queuedRegistration) throw new Error("Expected a pending registration");
    await runtime.outbox.flush(queuedRegistration);
    expect(await runtime.outbox.status(queued.id)).toMatchObject({ state: "outcome_unknown" });
  } finally {
    await runtime?.close();
    await removeTempDir(root);
  }
});

async function createDispatchFixture(provider: TestAgentClientOptions) {
  const paseoHome = await createTempDir("paseo-instruction-dispatch-", { cleanup: "manual" });
  const logger = createTestLogger();
  const agentStorage = new AgentStorage(path.join(paseoHome, "agents"), logger);
  const agentManager = new AgentManager({
    clients: createTestAgentClients(provider),
    registry: agentStorage,
    logger,
  });
  const workspaceRegistry = createTestWorkspaceRegistry({ paseoHome, logger });
  const createdAt = new Date().toISOString();
  for (const workspaceId of ["original", "blocked"]) {
    await workspaceRegistry.upsert(
      createPersistedWorkspaceRecord({
        workspaceId,
        projectId: "project",
        cwd: paseoHome,
        kind: "directory",
        displayName: workspaceId,
        createdAt,
        updatedAt: createdAt,
      }),
    );
  }
  const agent = await agentManager.createAgent({ provider: "claude", cwd: paseoHome }, undefined, {
    workspaceId: "original",
  });
  await agentManager.flush();
  const sourceId = "sender";
  const id = randomUUID();
  const inbox = await HostInstructionInbox.open(paseoHome);
  const grant = await inbox.createGrant({
    sourceId,
    policy: "unattended",
    start: {},
    promptWorkspaces: [],
    promptConversations: [],
    excludedConversations: [],
    workspaceOverrides: [{ workspaceId: "blocked", policy: "blocked" }],
  });
  await inbox.submit({
    principal: grant,
    input: {
      id,
      prompt: "Run the local check",
      expiresAt: Date.now() + 60_000,
      target: { kind: "conversation", workspaceId: "original", agentId: agent.id },
    },
  });
  const runtime = await HostInstructionsRuntime.open({
    paseoHome,
    serverId: "receiver",
    logger,
    agentManager,
    agentStorage,
    workspaceRegistry,
    relay: () => ({
      enabled: false,
      endpoint: "",
      publicEndpoint: "",
      useTls: false,
      publicUseTls: false,
    }),
  });
  const delivery = createTestAgentMessages({ agentManager, agentStorage, logger });
  const snapshot = async (): Promise<unknown> => {
    const file = path.join(paseoHome, "host-instructions", "inbox.json");
    return JSON.parse(await readFile(file, "utf8"));
  };
  const close = async () => {
    await runtime.close();
    await delivery.close();
    await agentManager.closeAgent(agent.id);
    await agentManager.flush();
    await removeTempDir(paseoHome);
  };
  return {
    runtime,
    delivery,
    receipts: createMessageReceiptsStub(),
    agentManager,
    agentId: agent.id,
    sourceId,
    id,
    snapshot,
    close,
  };
}

it("rejects a claim if its conversation moved while waiting in the recipient queue", async () => {
  const started = vi.fn();
  const fixture = await createDispatchFixture({ onStartTurn: started });
  const { runtime, delivery, agentManager, agentId, sourceId, id } = fixture;
  const queued = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    runtime.start(
      {
        enqueue: delivery.enqueue,
        async sendDirect(direct, send) {
          queued.resolve();
          await release.promise;
          return delivery.sendDirect(direct, send);
        },
      },
      fixture.receipts,
    );
    await vi.advanceTimersByTimeAsync(3000);
    await withTimeout(
      queued.promise,
      5000,
      "Expected the instruction to reach the recipient queue",
    );
    await expect(runtime.reply(agentId, sourceId, id, "Too early")).rejects.toThrow(
      "outside the originating execution",
    );
    await agentManager.archiveAgent(agentId);
    await expect(agentManager.unarchiveSnapshot(agentId, { workspaceId: "blocked" })).resolves.toBe(
      true,
    );
    release.resolve();
    await expect.poll(fixture.snapshot, { timeout: 10_000 }).toMatchObject({
      requests: [{ instruction: { id }, state: "failed" }],
    });
    expect(agentManager.getAgent(agentId)?.workspaceId).toBe("blocked");
    expect(started).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await fixture.close();
    vi.useRealTimers();
  }
});

it("persists an admitted reply while the provider still owes its start acknowledgment", async () => {
  const entered = Promise.withResolvers<void>();
  const acknowledge = Promise.withResolvers<void>();
  const fixture = await createDispatchFixture({
    beforeStartAcknowledged: async () => {
      entered.resolve();
      await acknowledge.promise;
    },
  });
  const { runtime, delivery, agentId, sourceId, id } = fixture;
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    runtime.start(delivery, fixture.receipts);
    await vi.advanceTimersByTimeAsync(3000);
    await withTimeout(entered.promise, 5000, "Expected provider start");
    await expect(runtime.reply("different-agent", sourceId, id, "Wrong sender")).rejects.toThrow(
      "outside the originating execution",
    );
    await expect(runtime.reply(agentId, sourceId, id, "Checks passed")).resolves.toEqual({ id });
    expect(await fixture.snapshot()).toMatchObject({
      requests: [{ instruction: { id }, state: "dispatching", reply: "Checks passed" }],
    });
    acknowledge.resolve();
    await expect.poll(fixture.snapshot, { timeout: 10_000 }).toMatchObject({
      requests: [{ instruction: { id }, state: "completed", reply: "Checks passed" }],
    });
  } finally {
    acknowledge.resolve();
    await fixture.close();
    vi.useRealTimers();
  }
});

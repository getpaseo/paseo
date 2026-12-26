import { DiffSubscriptions } from "./diff/index.js";
import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import { createAgentMessageDeliveryStub } from "./test-utils/session-stubs.js";
import {
  createMessageReceiptsStub,
  createTestCreationService,
  createTestProjectConfigResources,
} from "./test-utils/session-stubs.js";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { afterEach, describe, expect, test, vi } from "vitest";

import { Session } from "./session.js";
import type { SessionOptions } from "./session.js";
import { ProjectIconStore } from "../utils/project-custom-icon.js";
import { OWNER_PERMISSIONS } from "./authorization/index.js";
import { createTestPaseoDaemon } from "./test-utils/paseo-daemon.js";
import { countRecordWrites } from "./test-utils/record-writes.js";
import { toStoredAgentRecord } from "./agent/agent-projections.js";
import { asInternals, createStub } from "./test-utils/class-mocks.js";
import { createProviderSnapshotManagerStub } from "./test-utils/session-stubs.js";

interface SessionInternals {
  archiveAgentForClose(agentId: string): Promise<{ archivedAt: string }>;
  handleUpdateAgentRequest(
    agentId: string,
    title: string,
    labels: Record<string, string>,
    requestId: string,
  ): Promise<unknown>;
}

describe("snapshot mutation ownership boundary", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("each live agent change writes its stored record once", async () => {
    const daemonHandle = await createTestPaseoDaemon();
    const cwd = mkdtempSync(path.join(os.tmpdir(), "snapshot-owner-live-"));
    const { agentManager, agentStorage } = daemonHandle.daemon;
    const writesDuring = countRecordWrites(agentManager, agentStorage);
    // Every field the live agent holds must be on disk, however few writes put it there. The title
    // is the one that was asked for.
    async function expectStoredRecordToMatchLiveAgent(
      agentId: string,
      title: string | null,
    ): Promise<void> {
      const live = agentManager.getAgent(agentId)!;
      expect(await agentStorage.get(agentId)).toEqual({
        ...toStoredAgentRecord(live, { title, internal: live.internal }),
        resumeOnStartup: false,
      });
    }

    try {
      let agentId = "";
      const createWrites = await writesDuring(async () => {
        const snapshot = await agentManager.createAgent(
          { provider: "codex", cwd, model: "gpt-5.4" },
          undefined,
          { workspaceId: undefined },
        );
        agentId = snapshot.id;
      });
      await expectStoredRecordToMatchLiveAgent(agentId, null);
      // The first turn also stores the session's slash commands, once per session.
      await writesDuring(() => agentManager.runAgent(agentId, "hello"));
      const titleWrites = await writesDuring(() =>
        agentManager.updateAgentMetadata(agentId, { title: "Renamed" }),
      );
      await expectStoredRecordToMatchLiveAgent(agentId, "Renamed");

      const changes: Array<{ name: string; apply: () => Promise<unknown>; stored: object }> = [
        {
          name: "turn",
          apply: () => agentManager.runAgent(agentId, "hello again"),
          stored: { lastStatus: "idle", requiresAttention: true, attentionReason: "finished" },
        },
        {
          name: "mark read",
          apply: () => agentManager.clearAgentAttention(agentId),
          stored: { requiresAttention: false, attentionReason: null },
        },
        {
          name: "mark unread",
          apply: () => agentManager.markAgentUnread(agentId),
          stored: { requiresAttention: true, attentionReason: "finished" },
        },
        {
          name: "labels",
          apply: () => agentManager.setLabels(agentId, { lane: "phase-1" }),
          stored: { labels: { lane: "phase-1" } },
        },
        {
          name: "metadata",
          apply: () => agentManager.setMetadata(agentId, { "plugin.key": "value" }),
          stored: { metadata: { "plugin.key": "value" } },
        },
        {
          name: "model, mode and thinking",
          apply: () =>
            agentManager.applyAgentConfig(agentId, {
              modelId: "gpt-5.4-mini",
              modeId: "full-access",
              thinkingOptionId: "high",
            }),
          stored: {
            lastModeId: "full-access",
            config: { model: "gpt-5.4-mini", modeId: "full-access", thinkingOptionId: "high" },
          },
        },
      ];
      const writesPerChange: Record<string, number> = { create: createWrites, title: titleWrites };
      for (const change of changes) {
        writesPerChange[change.name] = await writesDuring(change.apply);
        expect(await agentStorage.get(agentId)).toMatchObject(change.stored);
        await expectStoredRecordToMatchLiveAgent(agentId, "Renamed");
      }

      const beforeClose = await agentStorage.get(agentId);
      writesPerChange.close = await writesDuring(() => agentManager.closeAgent(agentId));
      expect(await agentStorage.get(agentId)).toEqual({ ...beforeClose, lastStatus: "closed" });

      expect(writesPerChange).toEqual({
        // Registration stores the agent before publishing it and again once its session settles.
        create: 2,
        // Running and finished.
        turn: 2,
        "mark read": 1,
        "mark unread": 1,
        title: 1,
        labels: 1,
        metadata: 1,
        "model, mode and thinking": 1,
        close: 1,
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await daemonHandle.close();
    }
  });

  test("session runtime flows delegate snapshot mutations to agent manager without direct storage writes", async () => {
    const onMessage = vi.fn();
    const storedRecord = {
      id: "agent-1",
      provider: "codex",
      cwd: "/tmp/project",
      createdAt: "2026-03-24T00:00:00.000Z",
      updatedAt: "2026-03-24T00:00:00.000Z",
      title: null,
      labels: {},
      lastStatus: "idle" as const,
      config: null,
      persistence: null,
      archivedAt: null as string | null,
      requiresAttention: false,
      attentionReason: null,
      attentionTimestamp: null,
    };
    const archiveAgentForClient = vi.fn(async (_agentId: string) => {
      const archivedAt = new Date().toISOString();
      storedRecord.archivedAt = archivedAt;
      storedRecord.updatedAt = archivedAt;
      return { archivedAt };
    });
    const updateAgentMetadata = vi.fn(async () => undefined);
    const directStorageWrite = vi.fn(async () => {
      throw new Error("Session should not write snapshots directly");
    });

    const logger = {
      child: () => logger,
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const session = asInternals<SessionInternals>(
      new Session({
        checkoutDiffManager: createStub<SessionOptions["checkoutDiffManager"]>({
          streams: new DiffSubscriptions({
            async requestWorkingTreeWatch() {
              throw new Error("Unexpected diff observation");
            },
          }),
        }),
        workspaceRuntimeStore: createWorkspaceRuntimeStore(),
        messageReceipts: createMessageReceiptsStub(),
        agentMessages: createAgentMessageDeliveryStub(),
        creationService: createTestCreationService(),
        ...createTestProjectConfigResources(),
        clientId: "test-client",
        permissions: OWNER_PERMISSIONS,
        onMessage,
        logger: createStub<SessionOptions["logger"]>(logger),
        downloadTokenStore: createStub<SessionOptions["downloadTokenStore"]>({}),
        pushNotifications: createStub<SessionOptions["pushNotifications"]>({}),
        scheduleService: createStub<SessionOptions["scheduleService"]>({
          listLiveAgentHeartbeats: async () => [],
          onChange: () => () => {},
        }),
        paseoHome: "/tmp/paseo-test",
        projectIconStore: new ProjectIconStore({ paseoHome: "/tmp/paseo-test" }),
        agentManager: createStub<SessionOptions["agentManager"]>({
          subscribe: () => () => {},
          listAgents: () => [],
          getAgent: () => null,
          archiveAgentForClient,
          updateAgentMetadata,
        }),
        agentStorage: createStub<SessionOptions["agentStorage"]>({
          onRecordChange: () => () => {},
          list: async () => [],
          get: async () => storedRecord,
          applySnapshot: directStorageWrite,
          upsert: directStorageWrite,
        }),
        projectRegistry: createStub<SessionOptions["projectRegistry"]>({
          subscribeToMutations: () => () => {},
          initialize: async () => {},
          existsOnDisk: async () => true,
          list: async () => [],
          get: async () => null,
          upsert: async () => {},
          archive: async () => {},
          remove: async () => {},
        }),
        workspaceRegistry: createStub<SessionOptions["workspaceRegistry"]>({
          subscribeToMutations: () => () => {},
          initialize: async () => {},
          existsOnDisk: async () => true,
          list: async () => [],
          get: async () => null,
          upsert: async () => {},
          archive: async () => {},
          remove: async () => {},
        }),
        createAgentMcpTransport: async () => {
          throw new Error("not used");
        },
        stt: null,
        tts: null,
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
        terminalManager: null,
      }),
    );

    const archiveResult = await session.archiveAgentForClose("agent-1");
    expect(archiveAgentForClient).toHaveBeenCalledExactlyOnceWith("agent-1");
    expect(archiveResult.archivedAt).toBeTruthy();

    await session.handleUpdateAgentRequest(
      "agent-1",
      "Renamed agent",
      { lane: "phase-1a" },
      "req-1",
    );
    expect(updateAgentMetadata).toHaveBeenCalledWith("agent-1", {
      title: "Renamed agent",
      labels: { lane: "phase-1a" },
    });
    expect(onMessage).toHaveBeenCalledWith({
      type: "update_agent_response",
      payload: {
        requestId: "req-1",
        agentId: "agent-1",
        accepted: true,
        error: null,
      },
    });

    expect(directStorageWrite).not.toHaveBeenCalled();
  });
});

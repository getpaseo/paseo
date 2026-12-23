import { homedir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { TestAgentStorage as AgentStorage } from "../test-utils/agent-storage.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { createPersistedWorkspaceRecord } from "../workspace-registry.js";
import { backfillWorkspaceIdForLegacyAgents } from "./backfill-workspace-id.migration.js";
import type { SqliteWorkspaceRegistry } from "../sqlite-workspace-registry.js";
import { createTestWorkspaceRegistry } from "../test-utils/workspace-registry.js";

function workspaceRecord(
  cwd: string,
  workspaceId: string,
  overrides?: { createdAt?: string; archivedAt?: string },
) {
  return createPersistedWorkspaceRecord({
    workspaceId,
    projectId: workspaceId,
    cwd,
    kind: "directory",
    displayName: path.basename(cwd) || cwd,
    createdAt: overrides?.createdAt ?? "2026-03-01T00:00:00.000Z",
    updatedAt: overrides?.createdAt ?? "2026-03-01T00:00:00.000Z",
    archivedAt: overrides?.archivedAt ?? null,
  });
}

describe("backfillWorkspaceIdForLegacyAgents", () => {
  let home: string;
  let agentStorage: AgentStorage;
  let workspaceRegistry: SqliteWorkspaceRegistry;

  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "paseo-backfill-"));
    agentStorage = new AgentStorage(path.join(home, "agents"), createTestLogger());
    await agentStorage.initialize();
    workspaceRegistry = createTestWorkspaceRegistry({
      paseoHome: home,
      logger: createTestLogger(),
    });
    await workspaceRegistry.initialize();
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  async function seedLegacyAgent(
    cwd: string,
    id: string,
    overrides?: { archivedAt?: string | null },
  ): Promise<void> {
    await agentStorage.upsert({
      id,
      provider: "codex",
      cwd,
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
      lastActivityAt: "2026-03-01T12:00:00.000Z",
      lastUserMessageAt: null,
      title: null,
      labels: {},
      lastStatus: "closed",
      lastModeId: null,
      config: null,
      runtimeInfo: { provider: "codex", sessionId: null },
      persistence: null,
      archivedAt: overrides?.archivedAt ?? null,
    });
  }

  test("stamps the oldest exact-cwd workspace onto an unstamped legacy agent", async () => {
    await workspaceRegistry.upsert(
      workspaceRecord("/tmp/repo", "ws-newer", { createdAt: "2026-03-02T00:00:00.000Z" }),
    );
    await workspaceRegistry.upsert(
      workspaceRecord("/tmp/repo", "ws-older", { createdAt: "2026-03-01T00:00:00.000Z" }),
    );
    await seedLegacyAgent("/tmp/repo", "legacy-agent");

    const migrated = await backfillWorkspaceIdForLegacyAgents({
      agentStorage,
      workspaceRegistry,
      logger: createTestLogger(),
    });

    expect(migrated).toBe(1);
    expect((await agentStorage.get("legacy-agent"))?.workspaceId).toBe("ws-older");
  });

  test("attributes to the deepest enclosing workspace when there is no exact match", async () => {
    await workspaceRegistry.upsert(workspaceRecord("/tmp/repo", "ws-root"));
    await workspaceRegistry.upsert(workspaceRecord("/tmp/repo/packages/app", "ws-app"));
    await seedLegacyAgent("/tmp/repo/packages/app/src", "legacy-agent");

    await backfillWorkspaceIdForLegacyAgents({
      agentStorage,
      workspaceRegistry,
      logger: createTestLogger(),
    });

    expect((await agentStorage.get("legacy-agent"))?.workspaceId).toBe("ws-app");
  });

  test("leaves already-stamped records untouched", async () => {
    await workspaceRegistry.upsert(workspaceRecord("/tmp/repo", "ws-cwd"));
    await agentStorage.upsert({
      id: "stamped-agent",
      provider: "codex",
      cwd: "/tmp/repo",
      workspaceId: "ws-explicit",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
      lastActivityAt: "2026-03-01T12:00:00.000Z",
      lastUserMessageAt: null,
      title: null,
      labels: {},
      lastStatus: "closed",
      lastModeId: null,
      config: null,
      runtimeInfo: { provider: "codex", sessionId: null },
      persistence: null,
      archivedAt: null,
    });

    const migrated = await backfillWorkspaceIdForLegacyAgents({
      agentStorage,
      workspaceRegistry,
      logger: createTestLogger(),
    });

    expect(migrated).toBe(0);
    expect((await agentStorage.get("stamped-agent"))?.workspaceId).toBe("ws-explicit");
  });

  test("stamps archived legacy agents from archived workspace owners", async () => {
    await workspaceRegistry.upsert(
      workspaceRecord("/tmp/repo", "ws-archived", {
        archivedAt: "2026-03-02T00:00:00.000Z",
      }),
    );
    await seedLegacyAgent("/tmp/repo", "legacy-agent", {
      archivedAt: "2026-03-02T12:00:00.000Z",
    });

    const migrated = await backfillWorkspaceIdForLegacyAgents({
      agentStorage,
      workspaceRegistry,
      logger: createTestLogger(),
    });

    expect(migrated).toBe(1);
    expect((await agentStorage.get("legacy-agent"))?.workspaceId).toBe("ws-archived");
  });

  test("does not stamp active legacy agents from archived workspace owners", async () => {
    await workspaceRegistry.upsert(
      workspaceRecord("/tmp/repo", "ws-archived", {
        archivedAt: "2026-03-02T00:00:00.000Z",
      }),
    );
    await seedLegacyAgent("/tmp/repo", "legacy-agent");

    const migrated = await backfillWorkspaceIdForLegacyAgents({
      agentStorage,
      workspaceRegistry,
      logger: createTestLogger(),
    });

    expect(migrated).toBe(0);
    expect((await agentStorage.get("legacy-agent"))?.workspaceId).toBeUndefined();
  });

  test("does not let the home directory own descendants", async () => {
    const userHome = homedir();
    await workspaceRegistry.upsert(workspaceRecord(userHome, "ws-home"));
    await seedLegacyAgent(path.join(userHome, "repo"), "legacy-agent");

    const migrated = await backfillWorkspaceIdForLegacyAgents({
      agentStorage,
      workspaceRegistry,
      logger: createTestLogger(),
    });

    expect(migrated).toBe(0);
    expect((await agentStorage.get("legacy-agent"))?.workspaceId).toBeUndefined();
  });

  test("reads no workspaces when every agent already has an owner", async () => {
    await workspaceRegistry.upsert(workspaceRecord("/tmp/repo", "ws-repo"));
    await seedLegacyAgent("/tmp/repo", "stamped-agent");
    await agentStorage.upsert({
      ...(await agentStorage.get("stamped-agent"))!,
      workspaceId: "ws-repo",
    });
    let workspaceListings = 0;

    const migrated = await backfillWorkspaceIdForLegacyAgents({
      agentStorage,
      workspaceRegistry: {
        listAll: () => {
          workspaceListings += 1;
          return workspaceRegistry.listAll();
        },
      },
      logger: createTestLogger(),
    });

    expect(migrated).toBe(0);
    expect(workspaceListings).toBe(0);
  });
});

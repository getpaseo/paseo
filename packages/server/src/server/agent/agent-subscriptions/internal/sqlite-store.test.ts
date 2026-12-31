import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { openDaemonDatabase, type DaemonDatabase } from "../../../database/index.js";
import {
  agentMessageQueueSchema,
  createSqliteAgentMessageQueueStore,
  type EnqueueStoreInput,
} from "../../agent-messages/index.js";
import {
  agentSubscriptionsSchema,
  commitManagedCompletion,
  createSqliteAgentSubscriptionStore,
  migrateLegacyFinishSubscriptions,
  type LegacyUndeliveredNotice,
} from "./sqlite-store.js";

describe("SQLite agent subscription store", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).toReversed()) {
      await cleanup();
    }
  });

  async function openStore(schema = agentSubscriptionsSchema) {
    const dir = await mkdtemp(join(tmpdir(), "agent-subscriptions-sqlite-"));
    const dbPath = join(dir, "paseo.db");
    const logger = createTestLogger();
    const db: DaemonDatabase = openDaemonDatabase({
      path: dbPath,
      modules: [schema, agentMessageQueueSchema],
      logger,
    });
    // Register dir removal before db.close() so toReversed() closes SQLite before unlinking on Windows.
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    cleanups.push(() => {
      try {
        db.close();
      } catch {
        // already closed by test
      }
    });
    return { dir, dbPath, db, store: createSqliteAgentSubscriptionStore(db), logger };
  }

  const edge = {
    subscriberAgentId: "parent",
    targetAgentId: "child",
    targetServerId: null,
    boundToParent: true,
  };

  test("migration and duplicate registrations do not opt an attached MCP edge in", async () => {
    const { db, dbPath, logger } = await openStore({
      ...agentSubscriptionsSchema,
      migrations: agentSubscriptionsSchema.migrations.slice(0, 1),
    });
    db.write((sql) =>
      sql.exec(
        "INSERT INTO agent_subscriptions VALUES ('id','parent','child',NULL,1,'t0','a','b')",
      ),
    );
    db.close();
    const reopened = openDaemonDatabase({
      path: dbPath,
      modules: [agentSubscriptionsSchema],
      logger,
    });
    cleanups.push(() => reopened.close());
    const store = createSqliteAgentSubscriptionStore(reopened);
    const record = await store.upsert({ ...edge, managedCompletion: true });
    expect([record.id, record.managedCompletion, record.lastNotifiedTurnId]).toEqual([
      "id",
      undefined,
      "t0",
    ]);
  });

  test("managed publication verifies pending identity and rejects stale or replaced edges", async () => {
    const { db, store } = await openStore();
    const queue = createSqliteAgentMessageQueueStore(db);
    const record = await store.upsert({ ...edge, managedCompletion: true });
    const notice: EnqueueStoreInput = {
      recipientId: "parent",
      id: `${record.id}:idle:t1`,
      text: "Agent child finished.",
      source: {
        kind: "agent-notification",
        agentId: "child",
        serverId: "local",
        event: "finished",
        managedCompletion: true,
      },
      attachments: [],
      held: false,
      urgency: null,
      unarchive: false,
      clearPendingPermissions: false,
      enqueuedAt: "2026-12-31",
    };
    await queue.enqueue({ ...notice, source: { kind: "agent-message", agentId: "child" } });
    expect(() => commitManagedCompletion(db, record, "t1", notice)).toThrow(
      "agent_request_key_conflict",
    );
    expect((await store.list())[0]?.lastNotifiedTurnId).toBeNull();
    await queue.withdraw("parent", notice.id);
    await queue.enqueue(notice);
    expect(commitManagedCompletion(db, record, "t1", notice)).toBe("duplicate");
    expect((await store.list())[0]?.lastNotifiedTurnId).toBe("t1");
    await queue.withdraw("parent", notice.id);
    expect(commitManagedCompletion(db, record, "t1", notice)).toBe("duplicate");
    const next = { ...notice, id: `${record.id}:idle:t2` };
    expect(() => commitManagedCompletion(db, record, "t2", next)).toThrow("cursor");
    await store.remove(record.id);
    await store.upsert({ ...edge, managedCompletion: true });
    expect(() => commitManagedCompletion(db, record, "t2", next)).toThrow("subscription");
    expect(await queue.listAll()).toEqual([]);
    expect((await store.list())[0]?.lastNotifiedTurnId).toBeNull();
  });

  test("upserts uniquely by (subscriber, target, server), updates fields, and persists across reopen", async () => {
    const { dbPath, db, store, logger } = await openStore();

    const first = await store.upsert({
      subscriberAgentId: "parent-1",
      targetAgentId: "child-1",
      targetServerId: null,
      boundToParent: true,
    });
    expect(first.boundToParent).toBe(true);
    expect(first.lastNotifiedTurnId).toBeNull();

    // Upserting the same local edge keeps id & createdAt and updates boundToParent.
    const updated = await store.upsert({
      subscriberAgentId: "parent-1",
      targetAgentId: "child-1",
      targetServerId: null,
      boundToParent: false,
      lastNotifiedTurnId: "turn-1",
    });
    expect(updated.id).toBe(first.id);
    expect(updated.createdAt).toBe(first.createdAt);
    expect(updated.boundToParent).toBe(false);
    expect(updated.lastNotifiedTurnId).toBe("turn-1");

    // Distinct remote server ID is a distinct edge.
    const remote = await store.upsert({
      subscriberAgentId: "parent-1",
      targetAgentId: "child-1",
      targetServerId: "srv_remote",
      boundToParent: false,
    });
    expect(remote.id).not.toBe(first.id);
    expect(await store.list()).toHaveLength(2);

    await store.updateLastNotifiedTurnId(remote.id, "remote-turn-9");
    db.close();

    const reopened = openDaemonDatabase({
      path: dbPath,
      modules: [agentSubscriptionsSchema],
      logger,
    });
    cleanups.push(() => reopened.close());
    const reopenedStore = createSqliteAgentSubscriptionStore(reopened);

    const listed = await reopenedStore.listBySubscriber("parent-1");
    expect(listed).toHaveLength(2);
    expect(await reopenedStore.get("parent-1", "child-1", null)).toMatchObject({
      id: first.id,
      boundToParent: false,
      lastNotifiedTurnId: "turn-1",
    });
    expect(await reopenedStore.get("parent-1", "child-1", "srv_remote")).toMatchObject({
      id: remote.id,
      lastNotifiedTurnId: "remote-turn-9",
    });
  });

  test("removeParentBoundForTarget removes only boundToParent rows while preserving explicit peer subs", async () => {
    const { store } = await openStore();

    await store.upsert({
      subscriberAgentId: "parent-1",
      targetAgentId: "child-1",
      targetServerId: null,
      boundToParent: true,
    });
    await store.upsert({
      subscriberAgentId: "peer-1",
      targetAgentId: "child-1",
      targetServerId: null,
      boundToParent: false,
    });

    const removed = await store.removeParentBoundForTarget("child-1", null);
    expect(removed).toHaveLength(1);
    expect(removed[0]?.subscriberAgentId).toBe("parent-1");

    const remaining = await store.listByTarget("child-1", null);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.subscriberAgentId).toBe("peer-1");
  });

  test("removeBySubscriber and removeByTarget delete the matching edges cleanly", async () => {
    const { store } = await openStore();
    await store.upsert({
      subscriberAgentId: "a",
      targetAgentId: "b",
      targetServerId: null,
      boundToParent: true,
    });
    await store.upsert({
      subscriberAgentId: "c",
      targetAgentId: "a",
      targetServerId: null,
      boundToParent: false,
    });

    const out = await store.removeBySubscriber("a");
    expect(out).toHaveLength(1);
    expect(out[0]?.targetAgentId).toBe("b");

    const incoming = await store.removeByTarget("a", null);
    expect(incoming).toHaveLength(1);
    expect(incoming[0]?.subscriberAgentId).toBe("c");

    expect(await store.list()).toEqual([]);
  });

  test("migrates legacy finish-subscriptions.json once and renames to .migrated", async () => {
    const { dir, store, logger } = await openStore();
    const legacyPath = join(dir, "finish-subscriptions.json");
    await writeFile(
      legacyPath,
      JSON.stringify([
        {
          id: "old-1",
          callerAgentId: "parent-1",
          childAgentId: "child-1",
          requireParentOwnership: true,
        },
        {
          id: "old-2",
          callerAgentId: "parent-1",
          childAgentId: "remote-child",
          serverId: "srv_remote",
        },
        {
          id: "old-one-shot-peer",
          callerAgentId: "peer-1",
          childAgentId: "busy-coordinator",
          messageId: "msg-one-shot",
        },
        {
          id: "old-3",
          callerAgentId: "sender-1",
          childAgentId: "gone-target",
          messageId: "msg-99",
          undeliveredReason: "archived",
        },
      ]),
      "utf8",
    );

    const undelivered: LegacyUndeliveredNotice[] = [];
    const migrated = await migrateLegacyFinishSubscriptions({
      paseoHome: dir,
      serverId: "srv_local",
      store,
      logger,
      onLegacyUndelivered: async (notice) => {
        undelivered.push(notice);
      },
    });

    expect(migrated).toBe(2);
    expect(await store.get("peer-1", "busy-coordinator", null)).toBeNull();
    expect(undelivered).toEqual([
      {
        callerAgentId: "sender-1",
        childAgentId: "gone-target",
        serverId: null,
        messageId: "msg-99",
        reason: "archived",
      },
    ]);
    expect(await store.get("parent-1", "child-1", null)).toMatchObject({ boundToParent: true });
    expect(await store.get("parent-1", "remote-child", "srv_remote")).toMatchObject({
      boundToParent: false,
    });
    expect(await readFile(`${legacyPath}.migrated`, "utf8")).toContain("old-1");

    // Re-running migration is a no-op once renamed.
    const secondRun = await migrateLegacyFinishSubscriptions({
      paseoHome: dir,
      serverId: "srv_local",
      store,
      logger,
    });
    expect(secondRun).toBe(0);
  });
});

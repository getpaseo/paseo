import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import {
  DatabaseClosedError,
  openDaemonDatabase,
  type DaemonDatabase,
  type SchemaModule,
} from "../../../database/index.js";
import { timelineSchema } from "../../timeline/index.js";
import {
  MAX_AGENT_QUEUE_DEPTH,
  agentMessageQueueSchema,
  createMemoryAgentMessageQueueStore,
  createSqliteAgentMessageQueueStore,
  type AgentMessageQueueStore,
  type EnqueueStoreInput,
} from "../index.js";

const openDatabases: DaemonDatabase[] = [];
const temporaryHomes: string[] = [];

afterEach(async () => {
  for (const database of openDatabases.splice(0).toReversed()) {
    database.close();
  }
  await Promise.all(
    temporaryHomes.splice(0).map((home) => rm(home, { recursive: true, force: true })),
  );
});

async function createTempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "paseo-agent-queue-store-"));
  temporaryHomes.push(home);
  return home;
}

function openQueueDatabase(home: string): DaemonDatabase {
  const database = openDaemonDatabase({
    path: join(home, "paseo.db"),
    modules: [agentMessageQueueSchema],
    logger: createTestLogger(),
  });
  openDatabases.push(database);
  return database;
}

function makeInput(overrides: Partial<EnqueueStoreInput> = {}): EnqueueStoreInput {
  return {
    id: overrides.id ?? "msg-1",
    recipientId: overrides.recipientId ?? "agent-1",
    enqueuedAt: overrides.enqueuedAt ?? "2026-11-30T07:00:00.000Z",
    text: overrides.text ?? "hello world",
    attachments: overrides.attachments ?? [],
    source: overrides.source === undefined ? null : overrides.source,
    batchable: overrides.batchable ?? overrides.source != null,
    ...(overrides.sessionMode !== undefined ? { sessionMode: overrides.sessionMode } : {}),
    ...(overrides.providerSwitch ? { providerSwitch: overrides.providerSwitch } : {}),
    ...(overrides.author ? { author: overrides.author } : {}),
    unarchive: overrides.unarchive ?? true,
    clearPendingPermissions: overrides.clearPendingPermissions ?? false,
    urgency: overrides.urgency === undefined ? null : overrides.urgency,
    held: overrides.held ?? false,
    ...(overrides.fingerprint !== undefined ? { fingerprint: overrides.fingerprint } : {}),
    ...(overrides.insertBeforeId !== undefined ? { insertBeforeId: overrides.insertBeforeId } : {}),
  };
}

test("rows saved without batchability batch only plain agent messages", async () => {
  const home = await createTempHome();
  const database = openDaemonDatabase({
    path: join(home, "paseo.db"),
    modules: [
      {
        name: agentMessageQueueSchema.name,
        migrations: agentMessageQueueSchema.migrations.slice(0, 2),
      },
    ],
    logger: createTestLogger(),
  });
  const author = { accountId: "acct_sender" };
  const agent = JSON.stringify({ kind: "agent-message", agentId: "sender-1" });
  const rows = [
    { id: "person", source: null, urgency: null },
    { id: "agent", source: agent, urgency: null },
    { id: "steer", source: agent, urgency: "steer" },
  ];
  database.write((sql) => {
    sql.run(
      "INSERT INTO agent_message_queue_recipients (recipient_id, next_seq) VALUES ('agent-1', 4)",
    );
    for (const [index, row] of rows.entries()) {
      sql.run(
        "INSERT INTO agent_message_queue_items (recipient_id, id_json, seq, enqueued_at, " +
          "text_json, attachments_json, source_json, author_json, unarchive, clear_pending_permissions, " +
          "urgency, held, state) VALUES ('agent-1', ?, ?, ?, ?, '[]', ?, ?, 1, 0, ?, 0, 'queued')",
        JSON.stringify(row.id),
        index + 1,
        "2026-11-30T07:00:00.000Z",
        JSON.stringify(row.id),
        row.source,
        JSON.stringify(author),
        row.urgency,
      );
    }
  });
  database.close();

  const store = createSqliteAgentMessageQueueStore(openQueueDatabase(home));
  expect(await store.listByRecipient("agent-1")).toMatchObject([
    { id: "person", author, batchable: false },
    { id: "agent", batchable: true },
    { id: "steer", batchable: false },
  ]);
});

interface AdapterFactory {
  name: string;
  create(): Promise<{ store: AgentMessageQueueStore; home?: string }>;
}

const adapters: AdapterFactory[] = [
  {
    name: "memory",
    create: async () => ({ store: createMemoryAgentMessageQueueStore() }),
  },
  {
    name: "sqlite",
    create: async () => {
      const home = await createTempHome();
      const database = openQueueDatabase(home);
      return { store: createSqliteAgentMessageQueueStore(database), home };
    },
  },
];

describe.each(adapters)("AgentMessageQueueStore contract ($name)", (adapter) => {
  test("keeps whether each message may share a turn", async () => {
    const { store } = await adapter.create();
    const agent = { kind: "agent-message" as const, agentId: "sender-1" };
    await store.enqueue(makeInput({ id: "person", batchable: false }));
    await store.enqueue(makeInput({ id: "agent", source: agent, batchable: true }));
    await store.enqueue(makeInput({ id: "agent-alone", source: agent, batchable: false }));
    await store.enqueue(makeInput({ id: "person-batch", batchable: true }));
    await store.markDispatching("agent-1", ["agent"], "2026-11-30T07:00:01.000Z");
    await store.revertDispatching("agent-1", ["agent"]);

    expect((await store.listByRecipient("agent-1")).map((item) => item.batchable)).toEqual([
      false,
      true,
      false,
      true,
    ]);
  });

  test("persists unified human and service sender metadata in author_json through dispatch and revert", async () => {
    const { store } = await adapter.create();
    const alex = {
      accountId: "acct_alex",
      label: "Alex",
      avatarRevision: "custom:abc",
      origin: { sessionId: "sess-1", transport: "direct" as const },
      permissionCeiling: ["workspace.read" as const, "workspace.write" as const],
    };
    const pluginService = {
      accountId: "plugin:guard",
      service: true,
      origin: { sessionId: "sess-2", transport: "plugin" as const },
    };

    await store.enqueue(makeInput({ id: "m1", author: alex }));
    await store.enqueue(makeInput({ id: "m2", author: pluginService }));
    await store.enqueue(makeInput({ id: "m3" }));
    await store.markDispatching("agent-1", ["m1"], "2026-11-30T07:00:01.000Z");
    await store.revertDispatching("agent-1", ["m1"]);

    const items = await store.listAll();
    expect(items.map((item) => item.author)).toEqual([alex, pluginService, undefined]);
    expect("author" in items[2]!).toBe(false);
  });

  test("keeps the provider switch a message carries", async () => {
    const { store } = await adapter.create();
    const providerSwitch = {
      provider: "codex",
      model: "gpt-5.4",
      modeId: "auto",
      thinkingOptionId: null,
      providerOptions: { fast_mode: true },
    };

    await store.enqueue(makeInput({ id: "m1", providerSwitch }));
    await store.markDispatching("agent-1", ["m1"], "2026-11-30T07:00:01.000Z");
    await store.revertDispatching("agent-1", ["m1"]);

    expect((await store.listAll()).map((item) => item.providerSwitch)).toEqual([providerSwitch]);
  });

  test("enqueues items with monotonic per-recipient seq and lists them in order", async () => {
    const { store } = await adapter.create();

    expect(await store.listAll()).toEqual([]);
    expect(await store.listByRecipient("agent-1")).toEqual([]);
    expect(MAX_AGENT_QUEUE_DEPTH).toBe(100);

    const first = await store.enqueue(
      makeInput({
        id: "msg-1",
        recipientId: "agent-1",
        text: "first",
        attachments: [
          {
            type: "uploaded_file",
            id: "up-1",
            fileName: "screen.png",
            mimeType: "image/png",
            size: 1234,
            path: "/tmp/uploads/up-1/screen.png",
            role: "image",
          },
        ],
        sessionMode: "code",
        fingerprint: "fp-1",
      }),
    );
    const second = await store.enqueue(
      makeInput({
        id: "msg-2",
        recipientId: "agent-1",
        text: "second",
        source: { kind: "agent-message", agentId: "sender-1", title: "Worker" },
        urgency: "steer",
      }),
    );
    const other = await store.enqueue(
      makeInput({
        id: "msg-other",
        recipientId: "agent-2",
        text: "other recipient",
      }),
    );

    expect(first).toEqual({
      status: "inserted",
      record: {
        id: "msg-1",
        recipientId: "agent-1",
        seq: 1,
        enqueuedAt: "2026-11-30T07:00:00.000Z",
        text: "first",
        attachments: [
          {
            type: "uploaded_file",
            id: "up-1",
            fileName: "screen.png",
            mimeType: "image/png",
            size: 1234,
            path: "/tmp/uploads/up-1/screen.png",
            role: "image",
          },
        ],
        source: null,
        batchable: false,
        sessionMode: "code",
        unarchive: true,
        clearPendingPermissions: false,
        urgency: null,
        held: false,
        state: "queued",
        fingerprint: "fp-1",
      },
    });
    expect(second).toMatchObject({ status: "inserted", record: { id: "msg-2", seq: 2 } });
    expect(other).toMatchObject({
      status: "inserted",
      record: { id: "msg-other", recipientId: "agent-2", seq: 1 },
    });

    const list1 = await store.listByRecipient("agent-1");
    expect(list1.map((item) => item.id)).toEqual(["msg-1", "msg-2"]);
    expect(list1.map((item) => item.seq)).toEqual([1, 2]);

    const all = await store.listAll();
    expect(all.map((item) => `${item.recipientId}:${item.id}:${item.seq}`)).toEqual([
      "agent-1:msg-1:1",
      "agent-1:msg-2:2",
      "agent-2:msg-other:1",
    ]);
  });

  test("round-trips NUL bytes, lone surrogates, CJK, and payloads over 64 KiB losslessly", async () => {
    const { store } = await adapter.create();
    const trickyId = "msg\0middle\ud800lone\udfff";
    const secondId = "before\0\ud800id";
    const trickyMode = "mode\0\ud800custom";
    const trickyFingerprint = "fp\0\ud800hash";
    const trickyText = `prefix\0middle\ud800lone\udfff日本語🚀${"x".repeat(70 * 1024)}`;
    const largeAttachmentText = `attach\0\ud800${"y".repeat(70 * 1024)}`;

    const inserted = await store.enqueue(
      makeInput({
        id: trickyId,
        text: trickyText,
        sessionMode: trickyMode,
        fingerprint: trickyFingerprint,
        source: { kind: "agent-message", agentId: "sender-1", title: "Worker\0\ud800日本語" },
        attachments: [
          {
            type: "text",
            fileName: "big.txt",
            mimeType: "text/plain",
            size: largeAttachmentText.length,
            text: largeAttachmentText,
          },
        ],
      }),
    );

    expect(inserted.status).toBe("inserted");

    // Idempotency, insertBeforeId, markDispatching, revertDispatching, promote, clearUrgency,
    // withdraw, and remove must all match the exact unmangled id.
    const dup = await store.enqueue(
      makeInput({ id: trickyId, text: "ignored", fingerprint: trickyFingerprint }),
    );
    expect(dup).toMatchObject({ status: "duplicate", record: { id: trickyId } });

    const before = await store.enqueue(
      makeInput({ id: secondId, text: "ahead", insertBeforeId: trickyId, urgency: "steer" }),
    );
    expect(before).toMatchObject({ status: "inserted", record: { id: secondId, seq: 1 } });

    await store.clearUrgency("agent-1", [secondId]);
    const promoted = await store.promote("agent-1", trickyId, "interrupt");
    expect(promoted.status).toBe("promoted");
    if (promoted.status === "promoted") {
      expect(promoted.promoted.map((item) => item.id)).toEqual([secondId, trickyId]);
    }

    const marked = await store.markDispatching("agent-1", [trickyId], "2026-11-30T07:05:00.000Z");
    expect(marked.map((item) => item.id)).toEqual([trickyId]);
    await store.revertDispatching("agent-1", [trickyId]);

    const listed = await store.listByRecipient("agent-1");
    expect(listed.map((item) => item.id)).toEqual([secondId, trickyId]);
    expect(listed[1]!.text).toBe(trickyText);
    expect(listed[1]!.sessionMode).toBe(trickyMode);
    expect(listed[1]!.fingerprint).toBe(trickyFingerprint);
    expect(listed[1]!.source).toEqual({
      kind: "agent-message",
      agentId: "sender-1",
      title: "Worker\0\ud800日本語",
    });
    expect(listed[1]!.attachments).toEqual([
      {
        type: "text",
        fileName: "big.txt",
        mimeType: "text/plain",
        size: largeAttachmentText.length,
        text: largeAttachmentText,
      },
    ]);

    expect(await store.withdraw("agent-1", secondId)).toMatchObject({
      status: "withdrawn",
      item: { id: secondId },
    });
    await store.remove("agent-1", [trickyId]);
    expect(await store.listByRecipient("agent-1")).toEqual([]);
  });

  test("insertBeforeId preserves ordering, shifts contiguous tails, and keeps nextSeq monotonic", async () => {
    const { store } = await adapter.create();

    await store.enqueue(makeInput({ id: "m1", text: "one" }));
    await store.enqueue(makeInput({ id: "m2", text: "two" }));
    await store.enqueue(makeInput({ id: "m3", text: "three" }));
    await store.enqueue(makeInput({ id: "m4", text: "four" }));

    // Create a gap at seq 3 by withdrawing m3.
    expect(await store.withdraw("agent-1", "m3")).toMatchObject({ status: "withdrawn" });

    // Insert before m1: m1 (1->2), m2 (2->3), gap at 3 absorbs shift so m4 stays at 4.
    const beforeFirst = await store.enqueue(
      makeInput({ id: "m0", text: "zero", insertBeforeId: "m1" }),
    );
    expect(beforeFirst).toMatchObject({ status: "inserted", record: { id: "m0", seq: 1 } });
    expect((await store.listByRecipient("agent-1")).map((item) => [item.id, item.seq])).toEqual([
      ["m0", 1],
      ["m1", 2],
      ["m2", 3],
      ["m4", 4],
    ]);

    // Insert before m4: shifts m4 (4->5) and advances nextSeq past both old nextSeq+1 and maxSeq+1.
    const beforeTail = await store.enqueue(
      makeInput({ id: "m3b", text: "three-b", insertBeforeId: "m4" }),
    );
    expect(beforeTail).toMatchObject({ status: "inserted", record: { id: "m3b", seq: 4 } });
    expect((await store.listByRecipient("agent-1")).map((item) => [item.id, item.seq])).toEqual([
      ["m0", 1],
      ["m1", 2],
      ["m2", 3],
      ["m3b", 4],
      ["m4", 5],
    ]);

    // Missing insertBeforeId falls back to appending at nextSeq.
    const fallback = await store.enqueue(
      makeInput({ id: "m5", text: "five", insertBeforeId: "does-not-exist" }),
    );
    expect(fallback).toMatchObject({ status: "inserted", record: { id: "m5", seq: 7 } });
  });

  test("clones inputs and returned records so external mutations cannot corrupt store state", async () => {
    const { store } = await adapter.create();
    const attachments: EnqueueStoreInput["attachments"] = [
      {
        type: "text",
        fileName: "note.txt",
        mimeType: "text/plain",
        size: 5,
        text: "hello",
      },
    ];
    const source: EnqueueStoreInput["source"] = {
      kind: "agent-notification",
      agentId: "child-1",
      event: "finished",
    };

    const inserted = await store.enqueue(makeInput({ attachments, source }));
    expect(inserted.status).toBe("inserted");
    attachments.push({
      type: "text",
      fileName: "mutated.txt",
      mimeType: "text/plain",
      size: 3,
      text: "bad",
    });
    source.agentId = "tampered";
    if (inserted.status === "inserted") {
      inserted.record.text = "tampered";
      inserted.record.attachments.length = 0;
    }

    const listed = await store.listByRecipient("agent-1");
    expect(listed).toHaveLength(1);
    expect(listed[0]!.text).toBe("hello world");
    expect(listed[0]!.attachments).toHaveLength(1);
    expect(listed[0]!.source).toEqual({
      kind: "agent-notification",
      agentId: "child-1",
      event: "finished",
    });

    listed[0]!.text = "mutated-after-list";
    expect((await store.listByRecipient("agent-1"))[0]!.text).toBe("hello world");
  });

  test("enqueue is idempotent on matching fingerprint and reports conflict on mismatch", async () => {
    const { store } = await adapter.create();

    const first = await store.enqueue(makeInput({ id: "k1", text: "one", fingerprint: "fp-1" }));
    expect(first).toMatchObject({ status: "inserted", record: { id: "k1", seq: 1 } });

    const duplicate = await store.enqueue(
      makeInput({ id: "k1", text: "ignored duplicate payload", fingerprint: "fp-1" }),
    );
    expect(duplicate).toEqual({
      status: "duplicate",
      record: first.status === "inserted" ? first.record : undefined,
    });

    const conflict = await store.enqueue(
      makeInput({ id: "k1", text: "different", fingerprint: "fp-2" }),
    );
    expect(conflict).toEqual({ status: "conflict" });

    const undefFirst = await store.enqueue(makeInput({ id: "k2", text: "no-fp" }));
    expect(undefFirst).toMatchObject({ status: "inserted", record: { id: "k2", seq: 2 } });

    const undefDup = await store.enqueue(makeInput({ id: "k2", text: "retry" }));
    expect(undefDup).toMatchObject({ status: "duplicate", record: { id: "k2", seq: 2 } });

    const undefConflict = await store.enqueue(
      makeInput({ id: "k2", text: "added-fp", fingerprint: "fp-added" }),
    );
    expect(undefConflict).toEqual({ status: "conflict" });

    const items = await store.listByRecipient("agent-1");
    expect(items.map((item) => item.id)).toEqual(["k1", "k2"]);
  });

  test("enforces per-recipient depth cap while still allowing idempotent retries", async () => {
    const { store } = await adapter.create();

    for (let i = 1; i <= MAX_AGENT_QUEUE_DEPTH; i++) {
      const res = await store.enqueue(
        makeInput({ id: `m-${i}`, text: `msg ${i}`, fingerprint: `fp-${i}` }),
      );
      expect(res.status).toBe("inserted");
    }

    const overflow = await store.enqueue(
      makeInput({ id: "m-overflow", text: "too many", fingerprint: "fp-overflow" }),
    );
    expect(overflow).toEqual({ status: "full", limit: MAX_AGENT_QUEUE_DEPTH });

    const retryAtCap = await store.enqueue(
      makeInput({ id: "m-1", text: "msg 1", fingerprint: "fp-1" }),
    );
    expect(retryAtCap).toMatchObject({ status: "duplicate", record: { id: "m-1", seq: 1 } });

    const conflictAtCap = await store.enqueue(
      makeInput({ id: "m-1", text: "changed", fingerprint: "fp-other" }),
    );
    expect(conflictAtCap).toEqual({ status: "conflict" });

    // Other recipients have independent caps.
    const otherRecipient = await store.enqueue(
      makeInput({ id: "other-1", recipientId: "agent-2", text: "separate queue" }),
    );
    expect(otherRecipient.status).toBe("inserted");

    // Removing one frees capacity and keeps seq monotonic.
    await store.remove("agent-1", ["m-50"]);
    const afterRemoval = await store.enqueue(
      makeInput({ id: "m-101", text: "msg 101", fingerprint: "fp-101" }),
    );
    expect(afterRemoval).toMatchObject({
      status: "inserted",
      record: { id: "m-101", seq: MAX_AGENT_QUEUE_DEPTH + 1 },
    });
  });

  test("keeps seq strictly monotonic across removals and withdrawals", async () => {
    const { store } = await adapter.create();

    await store.enqueue(makeInput({ id: "a" }));
    await store.enqueue(makeInput({ id: "b" }));
    await store.enqueue(makeInput({ id: "c" }));

    const withdrawn = await store.withdraw("agent-1", "c");
    expect(withdrawn.status).toBe("withdrawn");
    await store.remove("agent-1", ["a"]);

    const fourth = await store.enqueue(makeInput({ id: "d" }));
    expect(fourth).toMatchObject({ status: "inserted", record: { id: "d", seq: 4 } });

    await store.clearRecipient("agent-1");
    const fifth = await store.enqueue(makeInput({ id: "e" }));
    expect(fifth).toMatchObject({ status: "inserted", record: { id: "e", seq: 5 } });
  });

  test("markDispatching and revertDispatching preserve seq, held, and urgency", async () => {
    const { store } = await adapter.create();

    await store.enqueue(makeInput({ id: "m1", held: true, urgency: "steer" }));
    await store.enqueue(makeInput({ id: "m2", held: false, urgency: null }));
    await store.enqueue(makeInput({ id: "m3" }));

    const marked = await store.markDispatching(
      "agent-1",
      ["m2", "m1", "missing"],
      "2026-11-30T07:05:00.000Z",
    );
    expect(marked.map((item) => item.id)).toEqual(["m1", "m2"]);
    expect(marked.every((item) => item.state === "dispatching")).toBe(true);
    expect(marked.every((item) => item.dispatchAttemptedAt === "2026-11-30T07:05:00.000Z")).toBe(
      true,
    );

    // Re-marking an already dispatching item does not overwrite its dispatchAttemptedAt.
    const remark = await store.markDispatching("agent-1", ["m1", "m3"], "2026-11-30T07:06:00.000Z");
    expect(remark.map((item) => item.id)).toEqual(["m3"]);
    expect(remark[0]!.dispatchAttemptedAt).toBe("2026-11-30T07:06:00.000Z");

    await store.revertDispatching("agent-1", ["m1", "m3", "nonexistent"]);

    const items = await store.listByRecipient("agent-1");
    expect(items).toEqual([
      expect.objectContaining({
        id: "m1",
        seq: 1,
        held: true,
        urgency: "steer",
        state: "queued",
      }),
      expect.objectContaining({
        id: "m2",
        seq: 2,
        held: false,
        urgency: null,
        state: "dispatching",
        dispatchAttemptedAt: "2026-11-30T07:05:00.000Z",
      }),
      expect.objectContaining({
        id: "m3",
        seq: 3,
        state: "queued",
      }),
    ]);
    expect("dispatchAttemptedAt" in items[0]!).toBe(false);
    expect("dispatchAttemptedAt" in items[2]!).toBe(false);
  });

  test("clearUrgency clears urgency for matching ids without changing held or state", async () => {
    const { store } = await adapter.create();

    await store.enqueue(makeInput({ id: "m1", urgency: "interrupt", held: false }));
    await store.enqueue(makeInput({ id: "m2", urgency: "steer", held: true }));
    await store.enqueue(makeInput({ id: "m3", urgency: null, held: false }));
    await store.markDispatching("agent-1", ["m1"], "2026-11-30T07:05:00.000Z");

    await store.clearUrgency("agent-1", ["m1", "m3", "missing"]);
    await store.clearUrgency("agent-1", []);

    expect(
      (await store.listByRecipient("agent-1")).map((item) => ({
        id: item.id,
        urgency: item.urgency,
        held: item.held,
        state: item.state,
      })),
    ).toEqual([
      { id: "m1", urgency: null, held: false, state: "dispatching" },
      { id: "m2", urgency: "steer", held: true, state: "queued" },
      { id: "m3", urgency: null, held: false, state: "queued" },
    ]);
  });

  test("markHeld marks all items held and clears urgency while preserving state", async () => {
    const { store } = await adapter.create();

    expect(await store.markHeld("agent-1")).toEqual([]);

    await store.enqueue(makeInput({ id: "m1", urgency: "interrupt", held: false }));
    await store.enqueue(makeInput({ id: "m2", urgency: "steer", held: false }));
    await store.markDispatching("agent-1", ["m1"], "2026-11-30T07:05:00.000Z");

    const held = await store.markHeld("agent-1");
    expect(held).toEqual([
      expect.objectContaining({
        id: "m1",
        seq: 1,
        held: true,
        urgency: null,
        state: "dispatching",
      }),
      expect.objectContaining({
        id: "m2",
        seq: 2,
        held: true,
        urgency: null,
        state: "queued",
      }),
    ]);

    await store.clearHeld("agent-1");
    expect(
      (await store.listByRecipient("agent-1")).map((item) => ({
        id: item.id,
        held: item.held,
        urgency: item.urgency,
        state: item.state,
      })),
    ).toEqual([
      { id: "m1", held: false, urgency: null, state: "dispatching" },
      { id: "m2", held: false, urgency: null, state: "queued" },
    ]);
  });

  test("promote promotes FIFO prefix 0..k, clears held, and reports not_found / already_dispatching", async () => {
    const { store } = await adapter.create();

    expect(await store.promote("agent-1", "missing", "steer")).toEqual({ status: "not_found" });

    await store.enqueue(makeInput({ id: "m1", held: true, urgency: null }));
    await store.enqueue(makeInput({ id: "m2", held: true, urgency: null }));
    await store.enqueue(makeInput({ id: "m3", held: true, urgency: null }));

    // Promote middle item m2 -> promotes prefix [m1, m2], leaves m3 untouched.
    const promotedPrefix = await store.promote("agent-1", "m2", "interrupt");
    expect(promotedPrefix.status).toBe("promoted");
    if (promotedPrefix.status === "promoted") {
      expect(promotedPrefix.promoted.map((item) => item.id)).toEqual(["m1", "m2"]);
      expect(
        promotedPrefix.promoted.every((item) => !item.held && item.urgency === "interrupt"),
      ).toBe(true);
      expect(promotedPrefix.items.map((item) => [item.id, item.held, item.urgency])).toEqual([
        ["m1", false, "interrupt"],
        ["m2", false, "interrupt"],
        ["m3", true, null],
      ]);
    }

    // Target itself is dispatching -> already_dispatching without mutating anything.
    await store.markDispatching("agent-1", ["m1"], "2026-11-30T07:05:00.000Z");
    expect(await store.promote("agent-1", "m1", "steer")).toEqual({
      status: "already_dispatching",
    });

    // Earlier item m1 is dispatching while target m3 is queued -> leaves m1 dispatching, promotes queued prefix [m2, m3].
    const promotePastDispatching = await store.promote("agent-1", "m3", "steer");
    expect(promotePastDispatching.status).toBe("promoted");
    if (promotePastDispatching.status === "promoted") {
      expect(promotePastDispatching.promoted.map((item) => item.id)).toEqual(["m2", "m3"]);
      expect(
        promotePastDispatching.items.map((item) => ({
          id: item.id,
          state: item.state,
          held: item.held,
          urgency: item.urgency,
        })),
      ).toEqual([
        { id: "m1", state: "dispatching", held: false, urgency: "interrupt" },
        { id: "m2", state: "queued", held: false, urgency: "steer" },
        { id: "m3", state: "queued", held: false, urgency: "steer" },
      ]);
    }
  });

  test("withdraw atomically distinguishes withdrawn, not_found, and already_dispatching", async () => {
    const { store } = await adapter.create();

    expect(await store.withdraw("agent-1", "missing")).toEqual({ status: "not_found" });

    await store.enqueue(makeInput({ id: "m1", text: "first" }));
    await store.enqueue(makeInput({ id: "m2", text: "second" }));
    await store.markDispatching("agent-1", ["m1"], "2026-11-30T07:05:00.000Z");

    expect(await store.withdraw("agent-1", "m1")).toEqual({ status: "already_dispatching" });
    expect((await store.listByRecipient("agent-1")).map((item) => item.id)).toEqual(["m1", "m2"]);

    const withdrawn = await store.withdraw("agent-1", "m2");
    expect(withdrawn).toEqual({
      status: "withdrawn",
      item: expect.objectContaining({ id: "m2", seq: 2, text: "second", state: "queued" }),
    });
    expect(await store.withdraw("agent-1", "m2")).toEqual({ status: "not_found" });
    expect((await store.listByRecipient("agent-1")).map((item) => item.id)).toEqual(["m1"]);
  });

  test("remove and clearRecipient delete items regardless of state without affecting other recipients", async () => {
    const { store } = await adapter.create();

    await store.enqueue(makeInput({ id: "a1", recipientId: "agent-1" }));
    await store.enqueue(makeInput({ id: "a2", recipientId: "agent-1" }));
    await store.enqueue(makeInput({ id: "a3", recipientId: "agent-1" }));
    await store.enqueue(makeInput({ id: "b1", recipientId: "agent-2" }));
    await store.markDispatching("agent-1", ["a1"], "2026-11-30T07:05:00.000Z");

    await store.remove("agent-1", ["a1", "missing"]);
    expect((await store.listByRecipient("agent-1")).map((item) => item.id)).toEqual(["a2", "a3"]);

    await store.markDispatching("agent-1", ["a2"], "2026-11-30T07:05:01.000Z");
    const cleared = await store.clearRecipient("agent-1");
    expect(cleared.map((item) => item.id)).toEqual(["a2", "a3"]);
    expect(await store.listByRecipient("agent-1")).toEqual([]);
    expect(await store.clearRecipient("agent-1")).toEqual([]);
    expect((await store.listByRecipient("agent-2")).map((item) => item.id)).toEqual(["b1"]);
  });

  test("serializes concurrent mutations on the same recipient without lost updates", async () => {
    const { store } = await adapter.create();

    const enqueueResults = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        store.enqueue(makeInput({ id: `concurrent-${index}`, text: `msg ${index}` })),
      ),
    );
    expect(enqueueResults.every((result) => result.status === "inserted")).toBe(true);

    const listed = await store.listByRecipient("agent-1");
    expect(listed).toHaveLength(20);
    expect(listed.map((item) => item.seq)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 1),
    );

    // Racing withdraw vs markDispatching on the same item allows only one winner.
    const [withdrawOutcome, markOutcome] = await Promise.all([
      store.withdraw("agent-1", "concurrent-0"),
      store.markDispatching("agent-1", ["concurrent-0"], "2026-11-30T07:05:00.000Z"),
    ]);
    if (withdrawOutcome.status === "withdrawn") {
      expect(markOutcome).toEqual([]);
    } else {
      expect(withdrawOutcome).toEqual({ status: "already_dispatching" });
      expect(markOutcome.map((item) => item.id)).toEqual(["concurrent-0"]);
    }
  });

  test("rejects invalid recipient ids on every recipient-scoped operation", async () => {
    const { store } = await adapter.create();
    const invalidIds = ["", ".", "..", "../escape", "a/b", "a\\b", "a\0b", "agent.json"];

    for (const badId of invalidIds) {
      await expect(store.listByRecipient(badId)).rejects.toThrow(/Invalid agent queue recipient/);
      await expect(store.enqueue(makeInput({ recipientId: badId }))).rejects.toThrow(
        /Invalid agent queue recipient/,
      );
      await expect(
        store.markDispatching(badId, ["msg-1"], "2026-11-30T07:05:00.000Z"),
      ).rejects.toThrow(/Invalid agent queue recipient/);
      await expect(store.revertDispatching(badId, ["msg-1"])).rejects.toThrow(
        /Invalid agent queue recipient/,
      );
      await expect(store.markHeld(badId)).rejects.toThrow(/Invalid agent queue recipient/);
      await expect(store.clearUrgency(badId, ["msg-1"])).rejects.toThrow(
        /Invalid agent queue recipient/,
      );
      await expect(store.promote(badId, "msg-1", "steer")).rejects.toThrow(
        /Invalid agent queue recipient/,
      );
      await expect(store.withdraw(badId, "msg-1")).rejects.toThrow(/Invalid agent queue recipient/);
      await expect(store.remove(badId, ["msg-1"])).rejects.toThrow(/Invalid agent queue recipient/);
      await expect(store.clearRecipient(badId)).rejects.toThrow(/Invalid agent queue recipient/);
    }
  });
});

describe("createSqliteAgentMessageQueueStore persistence & schema", () => {
  test("upgrades a database saved before authors existed and keeps authors across reopen", async () => {
    const home = await createTempHome();
    const beforeAuthors: SchemaModule = {
      name: agentMessageQueueSchema.name,
      migrations: agentMessageQueueSchema.migrations.slice(0, 1),
    };
    const legacy = openDaemonDatabase({
      path: join(home, "paseo.db"),
      modules: [beforeAuthors],
      logger: createTestLogger(),
    });
    openDatabases.push(legacy);
    legacy.write((sql) => {
      sql.run(
        "INSERT INTO agent_message_queue_recipients (recipient_id, next_seq) VALUES (?, ?)",
        "agent-1",
        2,
      );
      sql.run(
        "INSERT INTO agent_message_queue_items (recipient_id, id_json, seq, enqueued_at, text_json, " +
          "attachments_json, unarchive, clear_pending_permissions, held, state) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        "agent-1",
        JSON.stringify("old"),
        1,
        "2026-11-30T07:00:00.000Z",
        JSON.stringify("saved by an older daemon"),
        "[]",
        1,
        0,
        0,
        "queued",
      );
    });
    legacy.close();

    const upgraded = openQueueDatabase(home);
    const store = createSqliteAgentMessageQueueStore(upgraded);
    const alex = { accountId: "acct_alex", label: "Alex", avatarRevision: "custom:abc" };
    await store.enqueue(makeInput({ id: "new", author: alex }));
    upgraded.close();

    const reopened = createSqliteAgentMessageQueueStore(openQueueDatabase(home));
    const items = await reopened.listAll();
    expect(items.map(({ id, author }) => ({ id, author }))).toEqual([
      { id: "old", author: undefined },
      { id: "new", author: alex },
    ]);
  });

  test("persists items, states, payloads, and monotonic nextSeq across database reopen", async () => {
    const home = await createTempHome();
    const db1 = openQueueDatabase(home);
    const store1 = createSqliteAgentMessageQueueStore(db1);
    const largeText = `first\0\ud800${"z".repeat(70 * 1024)}`;

    await store1.enqueue(
      makeInput({
        id: "m1",
        text: largeText,
        source: { kind: "change-request-update", url: "https://github.com/getpaseo/paseo/pull/1" },
        sessionMode: "plan",
        fingerprint: "fp-1",
      }),
    );
    await store1.enqueue(
      makeInput({
        id: "m2",
        text: "second",
        held: true,
        providerSwitch: {
          provider: "codex",
          model: "gpt-5.4",
          modeId: "auto",
          thinkingOptionId: null,
        },
      }),
    );
    await store1.enqueue(makeInput({ id: "m3", text: "third" }));
    await store1.markDispatching("agent-1", ["m1"], "2026-11-30T07:10:00.000Z");
    await store1.withdraw("agent-1", "m3");
    db1.close();

    // Never creates the legacy agent-queues directory.
    await expect(access(join(home, "agent-queues"))).rejects.toMatchObject({ code: "ENOENT" });

    const db2 = openQueueDatabase(home);
    const restarted = createSqliteAgentMessageQueueStore(db2);
    expect(await restarted.listAll()).toEqual([
      expect.objectContaining({
        id: "m1",
        seq: 1,
        text: largeText,
        sessionMode: "plan",
        state: "dispatching",
        dispatchAttemptedAt: "2026-11-30T07:10:00.000Z",
        fingerprint: "fp-1",
      }),
      expect.objectContaining({
        id: "m2",
        seq: 2,
        held: true,
        state: "queued",
        providerSwitch: {
          provider: "codex",
          model: "gpt-5.4",
          modeId: "auto",
          thinkingOptionId: null,
        },
      }),
    ]);

    const afterRestartEnqueue = await restarted.enqueue(makeInput({ id: "m4", text: "fourth" }));
    expect(afterRestartEnqueue).toMatchObject({ status: "inserted", record: { id: "m4", seq: 4 } });

    // Monotonic nextSeq also survives clearRecipient + reopen.
    await restarted.clearRecipient("agent-1");
    db2.close();

    const db3 = openQueueDatabase(home);
    const afterClear = createSqliteAgentMessageQueueStore(db3);
    const fifth = await afterClear.enqueue(makeInput({ id: "m5", text: "fifth" }));
    expect(fifth).toMatchObject({ status: "inserted", record: { id: "m5", seq: 5 } });
  });

  test("registers agent_message_queues schema alongside timelineSchema and leaves empty recipients untouched", async () => {
    const home = await createTempHome();
    const database = openDaemonDatabase({
      path: join(home, "paseo.db"),
      modules: [timelineSchema, agentMessageQueueSchema],
      logger: createTestLogger(),
    });
    openDatabases.push(database);

    const version = database.read((sql) =>
      sql.get<{ version: number; min_reader_version: number }>(
        "SELECT version, min_reader_version FROM schema_versions WHERE module = ?",
        "agent_message_queues",
      ),
    );
    expect(version).toEqual({ version: 3, min_reader_version: 1 });

    const store = createSqliteAgentMessageQueueStore(database);
    expect(await store.listByRecipient("agent-1")).toEqual([]);
    expect(await store.markHeld("agent-1")).toEqual([]);
    expect(await store.withdraw("agent-1", "missing")).toEqual({ status: "not_found" });
    expect(await store.promote("agent-1", "missing", "steer")).toEqual({ status: "not_found" });
    await store.clearUrgency("agent-1", ["missing"]);
    await store.remove("agent-1", ["missing"]);
    expect(await store.clearRecipient("agent-1")).toEqual([]);

    const recipientCount = database.read((sql) =>
      sql.get<{ count: number }>("SELECT COUNT(*) AS count FROM agent_message_queue_recipients"),
    );
    expect(recipientCount?.count).toBe(0);
  });

  test("rejects operations with DatabaseClosedError after the database closes", async () => {
    const home = await createTempHome();
    const database = openQueueDatabase(home);
    const store = createSqliteAgentMessageQueueStore(database);
    database.close();

    await expect(store.listAll()).rejects.toBeInstanceOf(DatabaseClosedError);
    await expect(store.enqueue(makeInput({ id: "m1" }))).rejects.toBeInstanceOf(
      DatabaseClosedError,
    );
  });
});

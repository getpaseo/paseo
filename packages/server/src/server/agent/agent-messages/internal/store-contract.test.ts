import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  MAX_AGENT_QUEUE_DEPTH,
  createJsonAgentMessageQueueStore,
  createMemoryAgentMessageQueueStore,
  type AgentMessageQueueStore,
  type EnqueueStoreInput,
} from "../index.js";

const temporaryHomes: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryHomes.splice(0).map((home) => rm(home, { recursive: true, force: true })),
  );
});

async function createTempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "paseo-agent-queue-store-"));
  temporaryHomes.push(home);
  return home;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function makeInput(overrides: Partial<EnqueueStoreInput> = {}): EnqueueStoreInput {
  return {
    id: overrides.id ?? "msg-1",
    recipientId: overrides.recipientId ?? "agent-1",
    enqueuedAt: overrides.enqueuedAt ?? "2026-11-30T07:00:00.000Z",
    text: overrides.text ?? "hello world",
    attachments: overrides.attachments ?? [],
    source: overrides.source === undefined ? null : overrides.source,
    ...(overrides.sessionMode !== undefined ? { sessionMode: overrides.sessionMode } : {}),
    ...(overrides.providerSwitch ? { providerSwitch: overrides.providerSwitch } : {}),
    unarchive: overrides.unarchive ?? true,
    clearPendingPermissions: overrides.clearPendingPermissions ?? false,
    urgency: overrides.urgency === undefined ? null : overrides.urgency,
    held: overrides.held ?? false,
    ...(overrides.fingerprint !== undefined ? { fingerprint: overrides.fingerprint } : {}),
  };
}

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
    name: "json",
    create: async () => {
      const home = await createTempHome();
      return { store: createJsonAgentMessageQueueStore(home), home };
    },
  },
];

describe.each(adapters)("AgentMessageQueueStore contract ($name)", (adapter) => {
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

  test("rejects path traversal and invalid recipient ids on every recipient-scoped operation", async () => {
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
      await expect(store.promote(badId, "msg-1", "steer")).rejects.toThrow(
        /Invalid agent queue recipient/,
      );
      await expect(store.withdraw(badId, "msg-1")).rejects.toThrow(/Invalid agent queue recipient/);
      await expect(store.remove(badId, ["msg-1"])).rejects.toThrow(/Invalid agent queue recipient/);
      await expect(store.clearRecipient(badId)).rejects.toThrow(/Invalid agent queue recipient/);
    }
  });
});

describe("createJsonAgentMessageQueueStore persistence & file hygiene", () => {
  test("persists items, states, and monotonic nextSeq across store restarts", async () => {
    const home = await createTempHome();
    const store1 = createJsonAgentMessageQueueStore(home);

    await store1.enqueue(
      makeInput({
        id: "m1",
        text: "first",
        source: { kind: "change-request-update", url: "https://github.com/getpaseo/paseo/pull/1" },
        fingerprint: "fp-1",
      }),
    );
    await store1.enqueue(makeInput({ id: "m2", text: "second", held: true }));
    await store1.enqueue(makeInput({ id: "m3", text: "third" }));
    await store1.markDispatching("agent-1", ["m1"], "2026-11-30T07:10:00.000Z");
    await store1.withdraw("agent-1", "m3");

    const restarted = createJsonAgentMessageQueueStore(home);
    expect(await restarted.listAll()).toEqual([
      expect.objectContaining({
        id: "m1",
        seq: 1,
        state: "dispatching",
        dispatchAttemptedAt: "2026-11-30T07:10:00.000Z",
        fingerprint: "fp-1",
      }),
      expect.objectContaining({
        id: "m2",
        seq: 2,
        held: true,
        state: "queued",
      }),
    ]);

    const afterRestartEnqueue = await restarted.enqueue(makeInput({ id: "m4", text: "fourth" }));
    expect(afterRestartEnqueue).toMatchObject({ status: "inserted", record: { id: "m4", seq: 4 } });
  });

  test("deletes empty recipient queue files and avoids creating files for empty operations", async () => {
    const home = await createTempHome();
    const store = createJsonAgentMessageQueueStore(home);
    const queueFile = join(home, "agent-queues", "agent-1.json");

    expect(await store.listByRecipient("agent-1")).toEqual([]);
    expect(await store.markHeld("agent-1")).toEqual([]);
    expect(await store.withdraw("agent-1", "missing")).toEqual({ status: "not_found" });
    expect(await store.promote("agent-1", "missing", "steer")).toEqual({ status: "not_found" });
    await store.remove("agent-1", ["missing"]);
    expect(await store.clearRecipient("agent-1")).toEqual([]);
    expect(await fileExists(queueFile)).toBe(false);

    await store.enqueue(makeInput({ id: "m1" }));
    expect(await fileExists(queueFile)).toBe(true);

    await store.withdraw("agent-1", "m1");
    expect(await fileExists(queueFile)).toBe(false);

    await store.enqueue(makeInput({ id: "m2" }));
    expect(await fileExists(queueFile)).toBe(true);
    await store.remove("agent-1", ["m2"]);
    expect(await fileExists(queueFile)).toBe(false);

    await store.enqueue(makeInput({ id: "m3" }));
    expect(await fileExists(queueFile)).toBe(true);
    await store.clearRecipient("agent-1");
    expect(await fileExists(queueFile)).toBe(false);

    // Re-enqueuing in the same store instance still preserves monotonic seq after file deletion.
    const next = await store.enqueue(makeInput({ id: "m4" }));
    expect(next).toMatchObject({ status: "inserted", record: { id: "m4", seq: 4 } });
  });

  test("ignores hidden temp files in agent-queues directory during listAll", async () => {
    const home = await createTempHome();
    const queuesDir = join(home, "agent-queues");
    await mkdir(queuesDir, { recursive: true });
    await writeFile(join(queuesDir, ".agent-1.json.123.tmp"), "{not json", "utf8");

    const store = createJsonAgentMessageQueueStore(home);
    await store.enqueue(makeInput({ id: "m1" }));

    expect((await store.listAll()).map((item) => item.id)).toEqual(["m1"]);
  });

  test("fails visibly on invalid persisted JSON, invalid schema, or recipientId mismatch", async () => {
    const home = await createTempHome();
    const queuesDir = join(home, "agent-queues");
    await mkdir(queuesDir, { recursive: true });

    await writeFile(join(queuesDir, "bad-json.json"), "{broken", "utf8");
    await expect(
      createJsonAgentMessageQueueStore(home).listByRecipient("bad-json"),
    ).rejects.toThrow();

    await writeFile(
      join(queuesDir, "bad-schema.json"),
      JSON.stringify({ version: 1, nextSeq: 1, items: [{ id: 42 }] }),
      "utf8",
    );
    await expect(
      createJsonAgentMessageQueueStore(home).listByRecipient("bad-schema"),
    ).rejects.toThrow();

    await writeFile(
      join(queuesDir, "wrong-recipient.json"),
      JSON.stringify({
        version: 1,
        nextSeq: 2,
        items: [
          {
            id: "m1",
            recipientId: "other-agent",
            seq: 1,
            enqueuedAt: "2026-11-30T07:00:00.000Z",
            text: "hi",
            attachments: [],
            source: null,
            unarchive: true,
            clearPendingPermissions: false,
            urgency: null,
            held: false,
            state: "queued",
          },
        ],
      }),
      "utf8",
    );
    await expect(
      createJsonAgentMessageQueueStore(home).listByRecipient("wrong-recipient"),
    ).rejects.toThrow(/Mismatched recipientId/);
  });

  test("listAll sets one bad queue file aside and still loads every valid queue", async () => {
    const home = await createTempHome();
    const queuesDir = join(home, "agent-queues");
    const writer = createJsonAgentMessageQueueStore(home);
    await writer.enqueue(makeInput({ id: "m1", recipientId: "agent-1" }));
    await writer.enqueue(makeInput({ id: "m2", recipientId: "agent-2" }));
    await writeFile(join(queuesDir, "bad-agent.json"), "{broken", "utf8");
    const corrupted: Array<{ recipientId: string; movedTo: string }> = [];
    const store = createJsonAgentMessageQueueStore(home, {
      onCorruptFile: ({ recipientId, movedTo }) => corrupted.push({ recipientId, movedTo }),
    });

    expect((await store.listAll()).map((item) => item.id)).toEqual(["m1", "m2"]);

    const left = (await readdir(queuesDir)).filter((name) => name.startsWith("bad-agent"));
    expect(left).toHaveLength(1);
    const aside = left[0];
    expect(aside).toMatch(/^bad-agent\.json\.corrupt\.\d+$/);
    expect(await readFile(join(queuesDir, aside!), "utf8")).toBe("{broken");
    expect(corrupted).toEqual([{ recipientId: "bad-agent", movedTo: join(queuesDir, aside!) }]);
    // The recipient starts over with an empty queue.
    await store.enqueue(makeInput({ id: "m3", recipientId: "bad-agent" }));
    expect((await store.listByRecipient("bad-agent")).map((item) => item.id)).toEqual(["m3"]);
  });

  test("write failure rejects enqueue and does not pollute in-memory cache", async () => {
    const home = await createTempHome();
    const store = createJsonAgentMessageQueueStore(home);
    expect(await store.listByRecipient("agent-1")).toEqual([]);

    // Obstruct the target file path with a directory so rename fails.
    await mkdir(join(home, "agent-queues", "agent-1.json"), { recursive: true });

    await expect(store.enqueue(makeInput({ id: "m1" }))).rejects.toThrow();
    await rm(join(home, "agent-queues", "agent-1.json"), { recursive: true, force: true });
    expect(await store.listByRecipient("agent-1")).toEqual([]);
  });

  test("listAll skips stray .json files with invalid recipient id stems instead of failing startup", async () => {
    const home = await createTempHome();
    const queuesDir = join(home, "agent-queues");
    const writer = createJsonAgentMessageQueueStore(home);
    await writer.enqueue(makeInput({ id: "m1", recipientId: "agent-1" }));
    await writeFile(
      join(queuesDir, "agent (1).json"),
      '{"version":1,"nextSeq":1,"items":[]}',
      "utf8",
    );
    await writeFile(join(queuesDir, "backup.2026.json"), "not json", "utf8");

    const ignored: Array<{ filePath: string; fileName: string }> = [];
    const store = createJsonAgentMessageQueueStore(home, {
      onIgnoredFile: (file) => ignored.push(file),
    });

    expect((await store.listAll()).map((item) => item.id)).toEqual(["m1"]);
    expect(ignored.map((file) => file.fileName).sort()).toEqual([
      "agent (1).json",
      "backup.2026.json",
    ]);
    // Stray files are left untouched on disk.
    expect(await readFile(join(queuesDir, "agent (1).json"), "utf8")).toContain('"version":1');
    expect(await readFile(join(queuesDir, "backup.2026.json"), "utf8")).toBe("not json");
  });
});

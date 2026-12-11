import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEntityMutationQueue } from "./entity-mutation-queue";

interface Item {
  model: string;
  thinking: string;
  fast: boolean;
  ticks: number;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness(
  initial: Item = { model: "sonnet", thinking: "low", fast: false, ticks: 0 },
) {
  let base: Item | null = initial;
  let epoch: string | null = "c1:claude";
  let overlay: ((item: Item) => Item) | null = null;
  const listeners = new Set<() => void>();

  const queue = createEntityMutationQueue<Item>({
    setOverlay: (_key, next) => {
      overlay = next;
    },
    getBase: () => base,
    subscribeBase: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getEpoch: () => epoch,
    syncTimeoutMs: 500,
  });

  const read = () => (base && overlay ? overlay(base) : base);
  const pushBase = (patch: Partial<Item>) => {
    if (!base) return;
    base = { ...base, ...patch };
    for (const fn of listeners) fn();
  };
  const setEpoch = (next: string | null) => {
    epoch = next;
    for (const fn of listeners) fn();
  };

  return { queue, read, pushBase, setEpoch };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("createEntityMutationQueue", () => {
  it("projects immediately, survives unrelated base updates, and waits for late sync", async () => {
    const h = createHarness();
    const rpc = deferred<string>();

    const write = h.queue.write({
      entityKey: "e1",
      patches: [
        {
          slot: "thinking",
          apply: (item) => ({ ...item, thinking: "high" }),
          isSynced: (item) => item.thinking === "high",
        },
      ],
      send: () => rpc.promise,
    });

    expect(h.read()?.thinking).toBe("high");

    // Unrelated tick leaves optimistic field intact while updating live fields.
    h.pushBase({ ticks: 1 });
    expect(h.read()).toEqual({ model: "sonnet", thinking: "high", fast: false, ticks: 1 });

    // RPC resolves before base catches up (old server) -> stays projected.
    rpc.resolve("next-turn");
    await expect(write).resolves.toEqual({ status: "applied", result: "next-turn" });
    expect(h.read()?.thinking).toBe("high");

    // Confirming base update clears the overlay cleanly.
    h.pushBase({ thinking: "high" });
    expect(h.read()?.thinking).toBe("high");
  });

  it("coalesces rapid same-slot writes and suppresses superseded results and errors", async () => {
    const h = createHarness();
    const sent: Array<{ value: string; gate: ReturnType<typeof deferred<string>> }> = [];
    const writeThinking = (value: string) =>
      h.queue.write({
        entityKey: "e1",
        patches: [
          {
            slot: "thinking",
            apply: (item) => ({ ...item, thinking: value }),
            isSynced: (item) => item.thinking === value,
          },
        ],
        send: () => {
          const gate = deferred<string>();
          sent.push({ value, gate });
          return gate.promise;
        },
      });

    const p1 = writeThinking("medium");
    const p2 = writeThinking("high");
    const p3 = writeThinking("max");

    expect(sent.map((s) => s.value)).toEqual(["medium"]);
    expect(h.read()?.thinking).toBe("max");
    await expect(p2).resolves.toEqual({ status: "superseded" });

    // Even if first write fails, user already moved to "max" -> no rollback, no error.
    sent[0].gate.reject(new Error("stale"));
    await expect(p1).resolves.toEqual({ status: "superseded" });
    await Promise.resolve();
    expect(h.read()?.thinking).toBe("max");

    // Only "max" runs next ("high" was coalesced away).
    expect(sent.map((s) => s.value)).toEqual(["medium", "max"]);
    h.pushBase({ thinking: "max" });
    sent[1].gate.resolve("ok");
    await expect(p3).resolves.toEqual({ status: "applied", result: "ok" });
    expect(h.read()?.thinking).toBe("max");
  });

  it("respects barrier ordering and rolls back on failure of the latest write", async () => {
    const h = createHarness();
    const sent: Array<{ op: string; gate: ReturnType<typeof deferred<void>> }> = [];
    const send = (op: string) => () => {
      const gate = deferred<void>();
      sent.push({ op, gate });
      return gate.promise;
    };

    const pModel = h.queue.write({
      entityKey: "e1",
      barrier: true,
      patches: [{ slot: "model", apply: (i) => ({ ...i, model: "opus" }) }],
      send: send("model:opus"),
    });
    const pLow = h.queue.write({
      entityKey: "e1",
      patches: [{ slot: "thinking", apply: (i) => ({ ...i, thinking: "high" }) }],
      send: send("thinking:high"),
    });
    const pMax = h.queue.write({
      entityKey: "e1",
      patches: [{ slot: "thinking", apply: (i) => ({ ...i, thinking: "max" }) }],
      send: send("thinking:max"),
    });

    expect(h.read()).toMatchObject({ model: "opus", thinking: "max" });
    expect(sent.map((s) => s.op)).toEqual(["model:opus"]);
    await expect(pLow).resolves.toEqual({ status: "superseded" });

    h.pushBase({ model: "opus" });
    sent[0].gate.resolve();
    await pModel;
    await Promise.resolve();

    expect(sent.map((s) => s.op)).toEqual(["model:opus", "thinking:max"]);
    sent[1].gate.reject(new Error("rejected"));
    await expect(pMax).rejects.toThrow("rejected");
    expect(h.read()).toMatchObject({ model: "opus", thinking: "low" });
  });

  it("clears awaiting-sync on timeout and drops work when epoch changes", async () => {
    const h = createHarness();
    const rpc = deferred();

    const p1 = h.queue.write({
      entityKey: "e1",
      patches: [
        {
          slot: "thinking",
          apply: (i) => ({ ...i, thinking: "max" }),
          isSynced: (i) => i.thinking === "max",
        },
      ],
      send: () => rpc.promise,
    });
    rpc.resolve();
    await p1;
    expect(h.read()?.thinking).toBe("max");

    vi.advanceTimersByTime(500);
    expect(h.read()?.thinking).toBe("low");

    const rpc2 = deferred();
    const p2 = h.queue.write({
      entityKey: "e1",
      patches: [{ slot: "thinking", apply: (i) => ({ ...i, thinking: "high" }) }],
      send: () => rpc2.promise,
    });
    expect(h.read()?.thinking).toBe("high");

    h.setEpoch("c1:codex");
    expect(h.read()?.thinking).toBe("low");
    rpc2.resolve();
    await expect(p2).resolves.toEqual({ status: "superseded" });
  });

  it("completes empty-patch writes on an idle queue (e.g. system-prompt-only profile apply)", async () => {
    const h = createHarness();
    const ok = deferred<string>();
    const pOk = h.queue.write({
      entityKey: "e1",
      patches: [],
      barrier: true,
      send: () => ok.promise,
    });
    ok.resolve("done");
    await expect(pOk).resolves.toEqual({ status: "applied", result: "done" });

    const bad = deferred<string>();
    const pBad = h.queue.write({
      entityKey: "e1",
      patches: [],
      barrier: true,
      send: () => bad.promise,
    });
    bad.reject(new Error("boom"));
    await expect(pBad).rejects.toThrow("boom");
  });

  it("marks a failed barrier write as superseded when a newer write replaced its slot", async () => {
    const h = createHarness();
    const first = deferred<void>();
    const second = deferred<void>();

    const pB = h.queue.write({
      entityKey: "e1",
      barrier: true,
      patches: [{ slot: "model", apply: (i) => ({ ...i, model: "model-b" }) }],
      send: () => first.promise,
    });
    const pC = h.queue.write({
      entityKey: "e1",
      barrier: true,
      patches: [{ slot: "model", apply: (i) => ({ ...i, model: "model-c" }) }],
      send: () => second.promise,
    });

    first.reject(new Error("b failed"));
    await expect(pB).resolves.toEqual({ status: "superseded" });

    second.reject(new Error("c failed"));
    await expect(pC).rejects.toThrow("c failed");
    expect(h.read()?.model).toBe("sonnet");
  });

  it("fast-paths single-slot publish by passing slot.apply directly without wrapper", async () => {
    let publishedOverlay: ((item: Item) => Item) | null = null;
    const base: Item = { model: "sonnet", thinking: "low", fast: false, ticks: 0 };
    const queue = createEntityMutationQueue<Item>({
      setOverlay: (_key, next) => {
        publishedOverlay = next;
      },
      getBase: () => base,
    });

    const applyThinking = (item: Item): Item => ({ ...item, thinking: "high" });
    const gate = deferred<void>();
    const p = queue.write({
      entityKey: "e1",
      patches: [{ slot: "thinking", apply: applyThinking }],
      send: () => gate.promise,
    });

    expect(publishedOverlay).toBe(applyThinking);
    expect(publishedOverlay!(base).thinking).toBe("high");

    gate.resolve();
    await p;
    expect(publishedOverlay).toBeNull();
  });

  it("maintains exact ascending version order across 2-slot and multi-slot version bumps", async () => {
    interface TraceItem {
      log: string;
    }
    let base: TraceItem = { log: "base" };
    let overlay: ((item: TraceItem) => TraceItem) | null = null;
    const listeners = new Set<() => void>();

    const queue = createEntityMutationQueue<TraceItem>({
      setOverlay: (_key, next) => {
        overlay = next;
      },
      getBase: () => base,
      subscribeBase: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    });

    const read = () => (overlay ? overlay(base) : base);
    const gates: Array<ReturnType<typeof deferred<void>>> = [];
    const writeSlot = (slot: string, tag: string) => {
      const gate = deferred<void>();
      gates.push(gate);
      return queue.write({
        entityKey: "e1",
        patches: [
          {
            slot,
            apply: (item) => ({ log: `${item.log}->${tag}` }),
            isSynced: (item) => item.log.includes(tag),
          },
        ],
        send: () => gate.promise,
      });
    };

    // v1: a1, v2: b1, v3: c1
    const pA1 = writeSlot("a", "a1");
    expect(read().log).toBe("base->a1");

    const pB1 = writeSlot("b", "b1");
    expect(read().log).toBe("base->a1->b1");

    const pC1 = writeSlot("c", "c1");
    expect(read().log).toBe("base->a1->b1->c1");

    // Capture a snapshot of the 3-slot overlay before further mutations.
    const snapshot3 = overlay!;

    // Bump slot "a" to v4 -> order must become b1 (v2), c1 (v3), a2 (v4).
    const pA2 = writeSlot("a", "a2");
    expect(read().log).toBe("base->b1->c1->a2");

    // Bump slot "b" to v5 -> order must become c1 (v3), a2 (v4), b2 (v5).
    const pB2 = writeSlot("b", "b2");
    expect(read().log).toBe("base->c1->a2->b2");

    // Earlier snapshot must remain unaffected by later slot mutations.
    expect(snapshot3(base).log).toBe("base->a1->b1->c1");

    // Resolve in-flight gates; pA1/pB1 are superseded, pC1/pA2/pB2 enter awaiting-sync.
    for (const gate of gates) gate.resolve();
    await expect(pA1).resolves.toEqual({ status: "superseded" });
    await expect(pB1).resolves.toEqual({ status: "superseded" });
    await expect(pC1).resolves.toEqual({ status: "applied", result: undefined });
    await expect(pA2).resolves.toEqual({ status: "applied", result: undefined });
    await expect(pB2).resolves.toEqual({ status: "applied", result: undefined });

    // Settle c1 -> 2-slot order must remain a2 then b2.
    base = { log: "base:c1" };
    for (const fn of listeners) fn();
    expect(read().log).toBe("base:c1->a2->b2");

    // Settle a2 -> 1-slot order must remain b2.
    base = { log: "base:c1:a2" };
    for (const fn of listeners) fn();
    expect(read().log).toBe("base:c1:a2->b2");

    // Settle b2 -> overlay cleared.
    base = { log: "base:c1:a2:b2" };
    for (const fn of listeners) fn();
    expect(overlay).toBeNull();
    expect(read().log).toBe("base:c1:a2:b2");
  });

  it("handles no-op reconcile ticks without re-publishing overlays and settles multi-entity updates in order", async () => {
    const bases = new Map<string, Item>([
      ["e1", { model: "sonnet", thinking: "low", fast: false, ticks: 0 }],
      ["e2", { model: "sonnet", thinking: "low", fast: false, ticks: 0 }],
      ["e3", { model: "sonnet", thinking: "low", fast: false, ticks: 0 }],
    ]);
    const epochs = new Map<string, string>([
      ["e1", "ep1"],
      ["e2", "ep1"],
      ["e3", "ep1"],
    ]);
    const overlays = new Map<string, ((item: Item) => Item) | null>();
    const setOverlayCalls: Array<{ key: string; cleared: boolean }> = [];
    const listeners = new Set<() => void>();

    const queue = createEntityMutationQueue<Item>({
      setOverlay: (key, next) => {
        overlays.set(key, next);
        setOverlayCalls.push({ key, cleared: next === null });
      },
      getBase: (key) => bases.get(key) ?? null,
      getEpoch: (key) => epochs.get(key),
      subscribeBase: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      syncTimeoutMs: 500,
    });

    const tick = () => {
      for (const fn of listeners) fn();
    };

    const g1 = deferred<void>();
    const g2 = deferred<void>();
    const g3 = deferred<void>();

    const p1 = queue.write({
      entityKey: "e1",
      patches: [
        {
          slot: "thinking",
          apply: (i) => ({ ...i, thinking: "high" }),
          isSynced: (i) => i.thinking === "high",
        },
      ],
      send: () => g1.promise,
    });
    const p2 = queue.write({
      entityKey: "e2",
      patches: [
        {
          slot: "thinking",
          apply: (i) => ({ ...i, thinking: "max" }),
          isSynced: (i) => i.thinking === "max",
        },
        {
          slot: "fast",
          apply: (i) => ({ ...i, fast: true }),
          isSynced: (i) => i.fast,
        },
      ],
      send: () => g2.promise,
    });
    const p3 = queue.write({
      entityKey: "e3",
      patches: [{ slot: "model", apply: (i) => ({ ...i, model: "opus" }) }],
      send: () => g3.promise,
    });

    // Resolve g2 so e2 enters awaiting-sync while e1 and e3 remain pending.
    g2.resolve();
    await p2;
    await Promise.resolve();

    setOverlayCalls.length = 0;

    // No-op ticks: unrelated base changes should NOT re-publish overlays.
    bases.set("e1", { ...bases.get("e1")!, ticks: 1 });
    bases.set("e2", { ...bases.get("e2")!, ticks: 1 });
    bases.set("e3", { ...bases.get("e3")!, ticks: 1 });
    tick();
    tick();
    expect(setOverlayCalls).toEqual([]);

    // Simultaneously drop e1 (epoch change), partially settle e2 (thinking synced, fast still awaiting),
    // and drop e3 (base removed).
    epochs.set("e1", "ep2");
    bases.set("e2", { ...bases.get("e2")!, thinking: "max" });
    bases.delete("e3");
    tick();

    expect(setOverlayCalls).toEqual([
      { key: "e1", cleared: true },
      { key: "e2", cleared: false },
      { key: "e3", cleared: true },
    ]);
    expect(overlays.get("e2")!(bases.get("e2")!)).toMatchObject({
      thinking: "max",
      fast: true,
    });

    // Settle remaining e2 slot.
    setOverlayCalls.length = 0;
    bases.set("e2", { ...bases.get("e2")!, fast: true });
    tick();
    expect(setOverlayCalls).toEqual([{ key: "e2", cleared: true }]);
    expect(listeners.size).toBe(0);

    g1.resolve();
    g3.resolve();
    await expect(p1).resolves.toEqual({ status: "superseded" });
    await expect(p3).resolves.toEqual({ status: "superseded" });
  });

  it("handles re-entrant writes, clears, and reconciles safely during publish and reconcile", async () => {
    const bases = new Map<string, Item>([
      ["s1:e1", { model: "sonnet", thinking: "low", fast: false, ticks: 0 }],
      ["s1:e2", { model: "sonnet", thinking: "low", fast: false, ticks: 0 }],
      ["s2:e3", { model: "sonnet", thinking: "low", fast: false, ticks: 0 }],
    ]);
    const listeners = new Set<() => void>();
    const overlays = new Map<string, ((item: Item) => Item) | null>();
    let reentrantWriteTriggered = false;
    let reentrantWritePromise: Promise<unknown> | null = null;

    const queue = createEntityMutationQueue<Item>({
      setOverlay: (key, next) => {
        overlays.set(key, next);
        // When s1:e1 is dropped due to missing base, re-entrantly write to s1:e1 (still missing base)
        // and clear s1:e2. Must not loop infinitely!
        if (key === "s1:e1" && next === null && !reentrantWriteTriggered) {
          reentrantWriteTriggered = true;
          queue.clearEntity("s1:e2");
          reentrantWritePromise = queue.write({
            entityKey: "s1:e1",
            patches: [{ slot: "thinking", apply: (i) => ({ ...i, thinking: "max" }) }],
            send: () => Promise.resolve("reentrant"),
          });
        }
      },
      getBase: (key) => bases.get(key) ?? null,
      subscribeBase: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    });

    const g1 = deferred<void>();
    const g2 = deferred<void>();
    const g3 = deferred<void>();
    const p1 = queue.write({
      entityKey: "s1:e1",
      patches: [{ slot: "thinking", apply: (i) => ({ ...i, thinking: "high" }) }],
      send: () => g1.promise,
    });
    const p2 = queue.write({
      entityKey: "s1:e2",
      patches: [{ slot: "thinking", apply: (i) => ({ ...i, thinking: "high" }) }],
      send: () => g2.promise,
    });
    const p3 = queue.write({
      entityKey: "s2:e3",
      patches: [{ slot: "model", apply: (i) => ({ ...i, model: "opus" }) }],
      send: () => g3.promise,
    });

    // Drop s1:e1 via missing base -> triggers re-entrant clearEntity("s1:e2") + write("s1:e1").
    bases.delete("s1:e1");
    for (const fn of listeners) fn();

    expect(reentrantWriteTriggered).toBe(true);
    g1.resolve();
    g2.resolve();
    await expect(p1).resolves.toEqual({ status: "superseded" });
    await expect(p2).resolves.toEqual({ status: "superseded" });
    await expect(reentrantWritePromise!).resolves.toEqual({
      status: "applied",
      result: "reentrant",
    });

    // clearPrefix with non-matching prefix is a no-op; matching prefix drops s2:e3.
    queue.clearPrefix("nonexistent:");
    expect(overlays.get("s2:e3")).not.toBeNull();

    queue.clearPrefix("s2:");
    expect(overlays.get("s2:e3")).toBeNull();
    g3.resolve();
    await expect(p3).resolves.toEqual({ status: "superseded" });
  });

  it("keeps a pending overlay when clearing another entity restores its base", async () => {
    const initial = { model: "sonnet", thinking: "low", fast: false, ticks: 0 };
    const bases = new Map([
      ["first", initial],
      ["second", initial],
    ]);
    const overlays = new Map<string, ((item: Item) => Item) | null>();
    const listeners = new Set<() => void>();
    const queue = createEntityMutationQueue<Item>({
      getBase: (key) => bases.get(key) ?? null,
      setOverlay: (key, apply) => {
        overlays.set(key, apply);
        if (key === "first" && !apply) bases.set("second", initial);
      },
      subscribeBase: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    const first = deferred<void>();
    const second = deferred<void>();
    const patch = { slot: "fast", apply: (item: Item) => ({ ...item, fast: true }) };
    const firstWrite = queue.write({
      entityKey: "first",
      patches: [patch],
      send: () => first.promise,
    });
    const secondWrite = queue.write({
      entityKey: "second",
      patches: [patch],
      send: () => second.promise,
    });

    bases.clear();
    for (const listener of listeners) listener();

    expect(overlays.get("first")).toBeNull();
    expect(overlays.get("second")?.(initial)).toEqual({ ...initial, fast: true });
    first.resolve();
    second.resolve();
    await expect(firstWrite).resolves.toEqual({ status: "superseded" });
    await expect(secondWrite).resolves.toEqual({ status: "applied", result: undefined });
  });

  it("produces exact equivalence with baseline across randomized multi-entity, multi-slot operations", async () => {
    interface TraceState {
      seq: string;
      syncedSlots: Record<string, number>;
    }

    // Minimal exact baseline implementation of publish/reconcile/write for differential testing.
    function createBaselineQueue(adapter: {
      setOverlay: (key: string, apply: ((base: TraceState) => TraceState) | null) => void;
      getBase: (key: string) => TraceState | null;
      subscribeBase?: (listener: () => void) => () => void;
      getEpoch?: (key: string) => unknown;
    }) {
      interface Slot {
        version: number;
        apply: (entity: TraceState) => TraceState;
        phase: "pending" | "awaiting-sync";
        isSynced?: (base: TraceState) => boolean;
      }
      interface QWrite {
        patches: ReadonlyArray<{
          slot: string;
          apply: (entity: TraceState) => TraceState;
          isSynced?: (base: TraceState) => boolean;
        }>;
        versions: readonly number[];
        barrier: boolean;
        send: () => Promise<unknown>;
        resolve: (outcome: unknown) => void;
        reject: (err: unknown) => void;
      }
      interface Entry {
        epoch: unknown;
        slots: Map<string, Slot>;
        queue: QWrite[];
        running: boolean;
      }
      const entities = new Map<string, Entry>();
      let nextVersion = 0;
      let stopWatchingBase: (() => void) | null = null;

      function syncWatcher() {
        if (!adapter.subscribeBase) return;
        if (entities.size > 0) stopWatchingBase ??= adapter.subscribeBase(reconcile);
        else if (stopWatchingBase) {
          stopWatchingBase();
          stopWatchingBase = null;
        }
      }
      function publish(entityKey: string) {
        const entry = entities.get(entityKey);
        if (!entry || entry.slots.size === 0) {
          adapter.setOverlay(entityKey, null);
          if (entry && !entry.running && entry.queue.length === 0) entities.delete(entityKey);
          syncWatcher();
          return;
        }
        const ordered = Array.from(entry.slots.values()).sort((a, b) => a.version - b.version);
        const apply = (base: TraceState) => ordered.reduce((acc, slot) => slot.apply(acc), base);
        adapter.setOverlay(entityKey, apply);
        syncWatcher();
      }
      function dropEntity(entityKey: string) {
        const entry = entities.get(entityKey);
        if (!entry) return;
        entry.slots.clear();
        for (const q of entry.queue) q.resolve({ status: "superseded" });
        entry.queue.length = 0;
        entities.delete(entityKey);
        adapter.setOverlay(entityKey, null);
        syncWatcher();
      }
      function reconcile() {
        for (const [entityKey, entry] of Array.from(entities.entries())) {
          const base = adapter.getBase(entityKey);
          const epoch = adapter.getEpoch?.(entityKey);
          if (!base || !Object.is(epoch, entry.epoch)) {
            dropEntity(entityKey);
            continue;
          }
          let changed = false;
          for (const [slotKey, slot] of Array.from(entry.slots.entries())) {
            if (slot.phase !== "awaiting-sync") continue;
            if (slot.isSynced && !slot.isSynced(base)) continue;
            entry.slots.delete(slotKey);
            changed = true;
          }
          if (changed) publish(entityKey);
        }
      }
      async function runOne(entityKey: string, entry: Entry, item: QWrite) {
        try {
          const result = await item.send();
          if (entities.get(entityKey) !== entry) {
            item.resolve({ status: "superseded" });
            return;
          }
          const current =
            item.patches.length === 0 ||
            item.patches.some(
              (patch, idx) => entry.slots.get(patch.slot)?.version === item.versions[idx],
            );
          for (let i = 0; i < item.patches.length; i += 1) {
            const patch = item.patches[i];
            const slot = entry.slots.get(patch.slot);
            if (!slot || slot.version !== item.versions[i]) continue;
            const base = adapter.getBase(entityKey);
            if (!base || !patch.isSynced || patch.isSynced(base)) {
              entry.slots.delete(patch.slot);
            } else {
              slot.phase = "awaiting-sync";
              slot.isSynced = patch.isSynced;
            }
          }
          publish(entityKey);
          item.resolve(current ? { status: "applied", result } : { status: "superseded" });
        } catch (err) {
          if (entities.get(entityKey) !== entry) {
            item.resolve({ status: "superseded" });
            return;
          }
          const current =
            item.patches.length === 0 ||
            item.patches.some(
              (patch, idx) => entry.slots.get(patch.slot)?.version === item.versions[idx],
            );
          for (let i = 0; i < item.patches.length; i += 1) {
            const slot = entry.slots.get(item.patches[i].slot);
            if (slot && slot.version === item.versions[i]) {
              entry.slots.delete(item.patches[i].slot);
            }
          }
          publish(entityKey);
          if (current) item.reject(err);
          else item.resolve({ status: "superseded" });
        }
      }
      function startIfIdle(entityKey: string, entry: Entry) {
        if (entry.running) return;
        entry.running = true;
        void (async () => {
          try {
            while (entities.get(entityKey) === entry && entry.queue.length > 0) {
              await runOne(entityKey, entry, entry.queue.shift()!);
            }
          } finally {
            entry.running = false;
            if (entities.get(entityKey) === entry) {
              if (entry.queue.length > 0) startIfIdle(entityKey, entry);
              else publish(entityKey);
            }
          }
        })();
      }
      return {
        write(input: {
          entityKey: string;
          patches: ReadonlyArray<{
            slot: string;
            apply: (entity: TraceState) => TraceState;
            isSynced?: (base: TraceState) => boolean;
          }>;
          barrier?: boolean;
          send: () => Promise<unknown>;
        }) {
          const epoch = adapter.getEpoch?.(input.entityKey);
          let entry = entities.get(input.entityKey);
          if (entry && !Object.is(entry.epoch, epoch)) {
            dropEntity(input.entityKey);
            entry = undefined;
          }
          if (!entry) {
            entry = { epoch, slots: new Map(), queue: [], running: false };
            entities.set(input.entityKey, entry);
          }
          const versions = input.patches.map((patch) => {
            const version = ++nextVersion;
            entry!.slots.set(patch.slot, { version, apply: patch.apply, phase: "pending" });
            return version;
          });
          return new Promise((resolve, reject) => {
            const item: QWrite = {
              patches: input.patches,
              versions,
              barrier: input.barrier === true,
              send: input.send,
              resolve,
              reject,
            };
            if (item.patches.length === 1 && !item.barrier) {
              const targetSlot = item.patches[0].slot;
              let coalesced = false;
              for (let i = entry!.queue.length - 1; i >= 0; i -= 1) {
                const existing = entry!.queue[i];
                if (
                  existing.patches.length === 1 &&
                  existing.patches[0].slot === targetSlot &&
                  !existing.barrier
                ) {
                  existing.resolve({ status: "superseded" });
                  entry!.queue[i] = item;
                  coalesced = true;
                  break;
                }
                if (existing.barrier || existing.patches.some((p) => p.slot === targetSlot)) break;
              }
              if (!coalesced) entry!.queue.push(item);
            } else {
              entry!.queue.push(item);
            }
            publish(input.entityKey);
            startIfIdle(input.entityKey, entry!);
          });
        },
        clearEntity: dropEntity,
        clearPrefix(prefix: string) {
          for (const k of Array.from(entities.keys())) {
            if (k.startsWith(prefix)) dropEntity(k);
          }
        },
      };
    }

    const entityKeys = ["a:1", "a:2", "b:1", "b:2"];
    const slotNames = ["s0", "s1", "s2", "s3"];
    const baseBases = new Map<string, TraceState>(
      entityKeys.map((k) => [k, { seq: `init:${k}`, syncedSlots: {} }]),
    );
    const optBases = new Map<string, TraceState>(
      entityKeys.map((k) => [k, { seq: `init:${k}`, syncedSlots: {} }]),
    );
    const epochs = new Map<string, number>(entityKeys.map((k) => [k, 0]));
    const baseOverlays = new Map<string, ((s: TraceState) => TraceState) | null>();
    const optOverlays = new Map<string, ((s: TraceState) => TraceState) | null>();
    const baseListeners = new Set<() => void>();
    const optListeners = new Set<() => void>();

    const baseline = createBaselineQueue({
      setOverlay: (k, fn) => baseOverlays.set(k, fn),
      getBase: (k) => baseBases.get(k) ?? null,
      getEpoch: (k) => epochs.get(k),
      subscribeBase: (fn) => {
        baseListeners.add(fn);
        return () => baseListeners.delete(fn);
      },
    });
    const optimized = createEntityMutationQueue<TraceState>({
      setOverlay: (k, fn) => optOverlays.set(k, fn),
      getBase: (k) => optBases.get(k) ?? null,
      getEpoch: (k) => epochs.get(k),
      subscribeBase: (fn) => {
        optListeners.add(fn);
        return () => optListeners.delete(fn);
      },
      syncTimeoutMs: 60_000,
    });

    const gates: Array<{
      base: ReturnType<typeof deferred<number>>;
      opt: ReturnType<typeof deferred<number>>;
    }> = [];
    const promises: Array<Promise<unknown>> = [];

    let seed = 0x12345678;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };

    for (let step = 0; step < 120; step += 1) {
      const op = rand() % 10;
      const key = entityKeys[rand() % entityKeys.length];

      if (op < 5) {
        // Write 1..3 patches
        const count = (rand() % 3) + 1;
        const chosenSlots = new Set<string>();
        while (chosenSlots.size < count) {
          chosenSlots.add(slotNames[rand() % slotNames.length]);
        }
        const patches = Array.from(chosenSlots).map((slot) => {
          const val = step;
          return {
            slot,
            apply: (s: TraceState): TraceState => ({
              ...s,
              seq: `${s.seq}|${slot}=${val}`,
            }),
            isSynced: (s: TraceState) => (s.syncedSlots[slot] ?? -1) >= val,
          };
        });
        const barrier = (rand() & 3) === 0;
        const bg = deferred<number>();
        const og = deferred<number>();
        bg.promise.catch(() => {});
        og.promise.catch(() => {});
        gates.push({ base: bg, opt: og });
        const bp = baseline
          .write({ entityKey: key, patches, barrier, send: () => bg.promise })
          .catch((e) => ({ err: String(e) }));
        const opP = optimized
          .write({ entityKey: key, patches, barrier, send: () => og.promise })
          .catch((e) => ({ err: String(e) }));
        promises.push(
          Promise.all([bp, opP]).then(([bRes, oRes]) => {
            expect(oRes).toEqual(bRes);
            return undefined;
          }),
        );
      } else if (op < 7 && gates.length > 0) {
        // Settle an in-flight gate
        const idx = rand() % gates.length;
        const [pair] = gates.splice(idx, 1);
        if ((rand() & 3) === 0) {
          pair.base.reject(new Error(`err-${step}`));
          pair.opt.reject(new Error(`err-${step}`));
        } else {
          pair.base.resolve(step);
          pair.opt.resolve(step);
        }
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      } else if (op < 9) {
        // Base update + reconcile tick
        const slot = slotNames[rand() % slotNames.length];
        const prevB = baseBases.get(key)!;
        const prevO = optBases.get(key)!;
        baseBases.set(key, {
          seq: prevB.seq,
          syncedSlots: { ...prevB.syncedSlots, [slot]: step },
        });
        optBases.set(key, {
          seq: prevO.seq,
          syncedSlots: { ...prevO.syncedSlots, [slot]: step },
        });
        for (const fn of baseListeners) fn();
        for (const fn of optListeners) fn();
      } else {
        // Epoch bump or clearPrefix
        if ((rand() & 1) === 0) {
          epochs.set(key, (epochs.get(key) ?? 0) + 1);
          for (const fn of baseListeners) fn();
          for (const fn of optListeners) fn();
        } else {
          const prefix = (rand() & 1) === 0 ? "a:" : "b:";
          baseline.clearPrefix(prefix);
          optimized.clearPrefix(prefix);
        }
      }

      // Assert projected state for every entity matches baseline exactly after every step.
      for (const ek of entityKeys) {
        const bBase = baseBases.get(ek)!;
        const oBase = optBases.get(ek)!;
        const bOv = baseOverlays.get(ek);
        const oOv = optOverlays.get(ek);
        expect(oOv === null).toBe(bOv === null);
        const bProj = bOv ? bOv(bBase) : bBase;
        const oProj = oOv ? oOv(oBase) : oBase;
        expect(oProj).toEqual(bProj);
      }
    }

    for (const pair of gates) {
      pair.base.resolve(999);
      pair.opt.resolve(999);
    }
    await Promise.all(promises);
  });
});

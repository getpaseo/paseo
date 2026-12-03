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
    await expect(write).resolves.toBe("next-turn");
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
    await expect(p2).resolves.toBeUndefined();

    // Even if first write fails, user already moved to "max" -> no rollback, no error.
    sent[0].gate.reject(new Error("stale"));
    await expect(p1).resolves.toBeUndefined();
    await Promise.resolve();
    expect(h.read()?.thinking).toBe("max");

    // Only "max" runs next ("high" was coalesced away).
    expect(sent.map((s) => s.value)).toEqual(["medium", "max"]);
    h.pushBase({ thinking: "max" });
    sent[1].gate.resolve("ok");
    await expect(p3).resolves.toBe("ok");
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
    await expect(pLow).resolves.toBeUndefined();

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
    await expect(p2).resolves.toBeUndefined();
  });
});

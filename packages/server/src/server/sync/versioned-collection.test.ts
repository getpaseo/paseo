import { describe, expect, test } from "vitest";
import { VersionedCollection } from "./versioned-collection.js";

describe("VersionedCollection", () => {
  test("returns only each entity's latest visible snapshot after a sequence", () => {
    const collection = new VersionedCollection<{ id: string; title: string }>({
      getId: (value) => value.id,
    });
    collection.replace({ id: "one", title: "first" });
    const cursor = collection.headSeq;
    collection.replace({ id: "one", title: "second" });
    collection.replace({ id: "one", title: "latest" });
    collection.replace({ id: "two", title: "other" });

    expect(collection.readAfter(cursor)).toEqual({
      mode: "changes",
      headSeq: 4,
      values: [
        { seq: 3, value: { id: "one", title: "latest" } },
        { seq: 4, value: { id: "two", title: "other" } },
      ],
      removals: [],
    });
  });

  test("does not advance for an unchanged projection or repeated removal", () => {
    const collection = new VersionedCollection<{ id: string; title: string }>({
      getId: (value) => value.id,
    });
    expect(collection.replace({ id: "one", title: "same" })?.seq).toBe(1);
    expect(collection.replace({ id: "one", title: "same" })).toBeNull();
    expect(collection.remove("one")?.seq).toBe(2);
    expect(collection.remove("one")).toBeNull();
    expect(collection.headSeq).toBe(2);
  });

  test("returns tombstones and lets a later value replace them", () => {
    const collection = new VersionedCollection<{ id: string; title: string }>({
      getId: (value) => value.id,
    });
    collection.replace({ id: "one", title: "before" });
    collection.remove("one");
    expect(collection.readAfter(1)).toEqual({
      mode: "changes",
      headSeq: 2,
      values: [],
      removals: [{ id: "one", seq: 2 }],
    });

    collection.replace({ id: "one", title: "after" });
    expect(collection.readAfter(2)).toEqual({
      mode: "changes",
      headSeq: 3,
      values: [{ seq: 3, value: { id: "one", title: "after" } }],
      removals: [],
    });
  });

  test("falls back to a latest snapshot when a required tombstone expired", () => {
    const collection = new VersionedCollection<{ id: string }>({
      getId: (value) => value.id,
      maxTombstones: 1,
    });
    collection.replace({ id: "one" });
    collection.replace({ id: "two" });
    collection.remove("one");
    collection.remove("two");

    expect(collection.readAfter(2)).toEqual({
      mode: "snapshot",
      reason: "cursor_expired",
      headSeq: 4,
      values: [],
      removals: [],
    });
  });

  test("maintains strict ascending seq order in snapshots across head, middle, and tail updates and removals", () => {
    const collection = new VersionedCollection<{ id: string; v: number }>({
      getId: (value) => value.id,
    });
    collection.replace({ id: "a", v: 1 }); // seq 1
    collection.replace({ id: "b", v: 1 }); // seq 2
    collection.replace({ id: "c", v: 1 }); // seq 3
    collection.replace({ id: "d", v: 1 }); // seq 4

    // Update head ("a") -> moves to tail (seq 5)
    collection.replace({ id: "a", v: 2 });
    // Update middle ("c") -> moves to tail (seq 6)
    collection.replace({ id: "c", v: 2 });
    // Update tail ("c") -> stays at tail (seq 7)
    collection.replace({ id: "c", v: 3 });
    // Remove head ("b", seq 8) and middle ("a", seq 9)
    collection.remove("b");
    collection.remove("a");
    // Re-insert "b" (seq 10)
    collection.replace({ id: "b", v: 2 });

    expect(collection.readSnapshot()).toEqual({
      mode: "snapshot",
      reason: "no_cursor",
      headSeq: 10,
      values: [
        { seq: 4, value: { id: "d", v: 1 } },
        { seq: 7, value: { id: "c", v: 3 } },
        { seq: 10, value: { id: "b", v: 2 } },
      ],
      removals: [],
    });
    expect(collection.sequenceFor("a")).toBe(9);
    expect(collection.sequenceFor("b")).toBe(10);
    expect(collection.sequenceFor("missing")).toBeNull();
  });

  test("readAfter handles cursors far beyond 8,192 sequences behind, fractional cursors, and boundary cursors", () => {
    const collection = new VersionedCollection<{ id: string; rev: number }>({
      getId: (value) => value.id,
      maxTombstones: 100,
    });
    for (let i = 0; i < 200; i++) {
      collection.replace({ id: `item-${i}`, rev: 0 });
    }
    const cursor = collection.headSeq; // 200

    // Advance by > 10,000 sequences touching only a small subset of keys
    for (let step = 1; step <= 10_000; step++) {
      const target = step % 5;
      collection.replace({ id: `item-${target}`, rev: step });
    }
    collection.remove("item-10");
    collection.remove("item-11");

    const headSeq = collection.headSeq; // 10_202
    expect(headSeq - cursor).toBeGreaterThan(8_192);

    const delta = collection.readAfter(cursor);
    expect(delta.mode).toBe("changes");
    expect(delta.headSeq).toBe(headSeq);
    expect(delta.values).toEqual([
      { seq: 10_196, value: { id: "item-1", rev: 9_996 } },
      { seq: 10_197, value: { id: "item-2", rev: 9_997 } },
      { seq: 10_198, value: { id: "item-3", rev: 9_998 } },
      { seq: 10_199, value: { id: "item-4", rev: 9_999 } },
      { seq: 10_200, value: { id: "item-0", rev: 10_000 } },
    ]);
    expect(delta.removals).toEqual([
      { id: "item-10", seq: 10_201 },
      { id: "item-11", seq: 10_202 },
    ]);

    // At headSeq: empty delta
    expect(collection.readAfter(headSeq)).toEqual({
      mode: "changes",
      headSeq,
      values: [],
      removals: [],
    });

    // Fractional cursor
    expect(collection.readAfter(10_199.5)).toEqual({
      mode: "changes",
      headSeq,
      values: [{ seq: 10_200, value: { id: "item-0", rev: 10_000 } }],
      removals: [
        { id: "item-10", seq: 10_201 },
        { id: "item-11", seq: 10_202 },
      ],
    });

    // Beyond headSeq or negative: cursor_expired snapshot
    expect(collection.readAfter(headSeq + 1).mode).toBe("snapshot");
    expect(collection.readAfter(headSeq + 1).reason).toBe("cursor_expired");
    expect(collection.readAfter(-1).mode).toBe("snapshot");
    expect(collection.readAfter(-1).reason).toBe("cursor_expired");
  });

  test("skips fingerprinting on unchanged object references in replace and replaceAll", () => {
    let fingerprintCalls = 0;
    const collection = new VersionedCollection<{ id: string; title: string }>({
      getId: (value) => value.id,
      fingerprint: (value) => {
        fingerprintCalls += 1;
        return JSON.stringify(value);
      },
    });

    const a = { id: "a", title: "Alpha" };
    const b = { id: "b", title: "Beta" };
    const c = { id: "c", title: "Gamma" };

    expect(collection.replaceAll([a, b])).toEqual({
      upserts: [
        { seq: 1, value: a },
        { seq: 2, value: b },
      ],
      removals: [],
      headSeq: 2,
    });
    expect(fingerprintCalls).toBe(0);

    // Identical references: zero fingerprint calls, no seq advance
    expect(collection.replace(a)).toBeNull();
    expect(collection.replaceAll([a, b])).toEqual({ upserts: [], removals: [], headSeq: 2 });
    expect(fingerprintCalls).toBe(0);

    // Different reference with identical content: computes previous + next fingerprint, returns null
    expect(collection.replace({ id: "a", title: "Alpha" })).toBeNull();
    expect(fingerprintCalls).toBe(2);

    // Another equal-content replacement reuses cached previous fingerprint (only 1 call)
    expect(collection.replace({ id: "a", title: "Alpha" })).toBeNull();
    expect(fingerprintCalls).toBe(3);

    // Changed content advances seq; replaceAll removes missing "b" and inserts "c"
    const aUpdated = { id: "a", title: "Alpha 2" };
    expect(collection.replaceAll([aUpdated, c])).toEqual({
      upserts: [
        { seq: 3, value: aUpdated },
        { seq: 4, value: c },
      ],
      removals: [{ id: "b", seq: 5 }],
      headSeq: 5,
    });
    expect(fingerprintCalls).toBe(4);
  });

  test("supports custom isSameValue comparator and maxTombstones=0 edge case", () => {
    let fingerprintCalls = 0;
    const collection = new VersionedCollection<{ id: string; payload: { n: number } }>({
      getId: (value) => value.id,
      isSameValue: (prev, next) => prev.payload === next.payload,
      fingerprint: (value) => {
        fingerprintCalls += 1;
        return JSON.stringify(value.payload);
      },
      maxTombstones: 0,
    });

    const payload = { n: 42 };
    collection.replace({ id: "x", payload });
    expect(collection.replace({ id: "x", payload })).toBeNull();
    expect(fingerprintCalls).toBe(0);

    // Removing with maxTombstones=0 expires immediately
    expect(collection.remove("x")).toEqual({ kind: "remove", seq: 2, id: "x" });
    expect(collection.sequenceFor("x")).toBeNull();
    expect(collection.readAfter(1)).toEqual({
      mode: "snapshot",
      reason: "cursor_expired",
      headSeq: 2,
      values: [],
      removals: [],
    });
    expect(collection.readAfter(2)).toEqual({
      mode: "changes",
      headSeq: 2,
      values: [],
      removals: [],
    });
  });

  test("replaceAll handles duplicate IDs and removals accurately", () => {
    const collection = new VersionedCollection<{ id: string; v: number }>({
      getId: (value) => value.id,
    });
    const a1 = { id: "a", v: 1 };
    const b1 = { id: "b", v: 1 };
    const c1 = { id: "c", v: 1 };
    collection.replaceAll([a1, b1, c1]);

    // Pass duplicate "a" entries (one unchanged, one updated) and omit "c"
    const a2 = { id: "a", v: 2 };
    const changes = collection.replaceAll([a1, a2, b1]);
    expect(changes).toEqual({
      upserts: [{ seq: 4, value: a2 }],
      removals: [{ id: "c", seq: 5 }],
      headSeq: 5,
    });
    expect(collection.readSnapshot().values).toEqual([
      { seq: 2, value: b1 },
      { seq: 4, value: a2 },
    ]);
  });
});

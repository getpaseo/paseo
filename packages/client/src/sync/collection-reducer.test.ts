import {
  defineSyncCollection,
  type SyncCollectionDelta,
  type SyncCollectionDescriptor,
  type SyncCollectionSnapshot,
  type SyncResponseMeta,
  type SyncUpdatePayload,
} from "@getpaseo/protocol/sync/descriptor";
import { describe, expect, test } from "vitest";
import {
  type CollectionReducer,
  type CollectionState,
  createCollectionReducer,
} from "./collection-reducer.js";

interface TestItem {
  id: string;
  priority: number;
  label: string;
}

interface TestMeta {
  version: number;
}

const RESPONSE_META: SyncResponseMeta = {
  cursor: "1",
  mode: "snapshot",
  hasMore: false,
};

const LIVE_FRAME: SyncUpdatePayload<SyncCollectionDelta<TestItem, TestMeta>> = {
  cursor: "1",
  event: { upserts: [], removals: [] },
};

/** Pre-optimization reference reducer for differential equivalence testing. */
function createBaselineCollectionReducer<TItem, TMeta>(
  resource: SyncCollectionDescriptor<string, never, TItem, TMeta>,
): CollectionReducer<TItem, TMeta> {
  const versions = new WeakMap<CollectionState<TItem, TMeta>, ReadonlyMap<string, number>>();

  const build = (
    byId: Map<string, TItem>,
    seqById: Map<string, number>,
    meta: TMeta,
  ): CollectionState<TItem, TMeta> => {
    const items = Array.from(byId.values());
    if (resource.compare) items.sort(resource.compare);
    const state: CollectionState<TItem, TMeta> = { items, byId, meta };
    versions.set(state, seqById);
    return state;
  };

  const applyChanges = (
    state: CollectionState<TItem, TMeta>,
    delta: SyncCollectionDelta<TItem, TMeta>,
  ): CollectionState<TItem, TMeta> => {
    const byId = new Map(state.byId);
    const seqById = new Map(versions.get(state));
    let changed = false;
    const isNewer = (id: string, seq: number) => seq > (seqById.get(id) ?? 0);
    for (const removal of delta.removals) {
      if (!isNewer(removal.id, removal.seq)) continue;
      seqById.set(removal.id, removal.seq);
      changed = byId.delete(removal.id) || changed;
    }
    for (const { seq, value } of delta.upserts) {
      const id = resource.itemId(value);
      if (!isNewer(id, seq)) continue;
      seqById.set(id, seq);
      byId.set(id, value);
      changed = true;
    }
    const meta = delta.meta === undefined ? state.meta : delta.meta;
    if (!changed && meta === state.meta) return state;
    return build(byId, seqById, meta);
  };

  return {
    applySnapshot: (snapshot) =>
      build(
        new Map(snapshot.items.map(({ value }) => [resource.itemId(value), value])),
        new Map(snapshot.items.map(({ seq, value }) => [resource.itemId(value), seq])),
        snapshot.meta,
      ),
    applyDelta: (state, delta) => applyChanges(state, delta),
    applyLive: (state, event) => applyChanges(state, event),
  };
}

const TotalOrderResource = defineSyncCollection<"test.total", undefined, TestItem, TestMeta>({
  prefix: "test.total",
  key: () => "default",
  itemId: (item) => item.id,
  compare: (left, right) => left.priority - right.priority || left.id.localeCompare(right.id),
});

const PartialOrderResource = defineSyncCollection<"test.partial", undefined, TestItem, TestMeta>({
  prefix: "test.partial",
  key: () => "default",
  itemId: (item) => item.id,
  compare: (left, right) => left.priority - right.priority,
});

const UnorderedResource = defineSyncCollection<"test.unordered", undefined, TestItem, TestMeta>({
  prefix: "test.unordered",
  key: () => "default",
  itemId: (item) => item.id,
});

function createPrng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("createCollectionReducer", () => {
  test("applySnapshot sorts items, handles duplicate IDs (last wins), and supports unordered collections", () => {
    const sorted = createCollectionReducer(TotalOrderResource);
    const snap: SyncCollectionSnapshot<TestItem, TestMeta> = {
      meta: { version: 1 },
      items: [
        { seq: 1, value: { id: "c", priority: 30, label: "c1" } },
        { seq: 2, value: { id: "a", priority: 10, label: "a1" } },
        { seq: 3, value: { id: "b", priority: 20, label: "b1" } },
        { seq: 4, value: { id: "a", priority: 25, label: "a2" } },
      ],
    };

    const state = sorted.applySnapshot(snap, RESPONSE_META);
    expect(state.items.map((item) => `${item.id}:${item.label}`)).toEqual(["b:b1", "a:a2", "c:c1"]);
    expect(state.byId.get("a")).toEqual({ id: "a", priority: 25, label: "a2" });
    expect(state.meta).toEqual({ version: 1 });

    // Stale update for "a" at seq 3 is ignored because duplicate seq 4 won.
    const stale = sorted.applyDelta(
      state,
      { upserts: [{ seq: 3, value: { id: "a", priority: 1, label: "old" } }], removals: [] },
      RESPONSE_META,
    );
    expect(stale).toBe(state);

    const unordered = createCollectionReducer(UnorderedResource);
    const unorderedState = unordered.applySnapshot(snap, RESPONSE_META);
    // Map preserves first insertion order ("c", "a", "b") with last value for "a".
    expect(unorderedState.items.map((item) => `${item.id}:${item.label}`)).toEqual([
      "c:c1",
      "a:a2",
      "b:b1",
    ]);
  });

  test("stale and no-op replays reuse exact state reference without mutating state", () => {
    const reducer = createCollectionReducer(TotalOrderResource);
    const initialMeta: TestMeta = { version: 1 };
    const state = reducer.applySnapshot(
      {
        meta: initialMeta,
        items: [
          { seq: 5, value: { id: "a", priority: 10, label: "a" } },
          { seq: 6, value: { id: "b", priority: 20, label: "b" } },
        ],
      },
      RESPONSE_META,
    );

    // Empty delta
    expect(reducer.applyDelta(state, { upserts: [], removals: [] }, RESPONSE_META)).toBe(state);
    // Same meta reference
    expect(
      reducer.applyDelta(state, { upserts: [], removals: [], meta: initialMeta }, RESPONSE_META),
    ).toBe(state);
    // Stale upsert & stale removal
    expect(
      reducer.applyLive(
        state,
        {
          upserts: [{ seq: 5, value: { id: "a", priority: 99, label: "stale" } }],
          removals: [{ id: "b", seq: 6 }],
        },
        LIVE_FRAME,
      ),
    ).toBe(state);
    // Removal of non-existent id with unchanged meta
    expect(
      reducer.applyDelta(
        state,
        { upserts: [], removals: [{ id: "missing", seq: 10 }] },
        RESPONSE_META,
      ),
    ).toBe(state);
  });

  test("meta-only updates reuse exact items and byId references and retain newer tombstones", () => {
    const reducer = createCollectionReducer(TotalOrderResource);
    const state = reducer.applySnapshot(
      {
        meta: { version: 1 },
        items: [
          { seq: 2, value: { id: "a", priority: 10, label: "a" } },
          { seq: 3, value: { id: "b", priority: 20, label: "b" } },
        ],
      },
      RESPONSE_META,
    );

    const nextMeta: TestMeta = { version: 2 };
    const metaOnly = reducer.applyDelta(
      state,
      { upserts: [], removals: [], meta: nextMeta },
      RESPONSE_META,
    );
    expect(metaOnly).not.toBe(state);
    expect(metaOnly.meta).toBe(nextMeta);
    expect(metaOnly.items).toBe(state.items);
    expect(metaOnly.byId).toBe(state.byId);

    // Meta change combined with a newer removal of an absent id still reuses items & byId,
    // and records the tombstone seq so older upserts for that id are ignored.
    const metaWithTombstone = reducer.applyDelta(
      metaOnly,
      {
        upserts: [],
        removals: [{ id: "ghost", seq: 10 }],
        meta: { version: 3 },
      },
      RESPONSE_META,
    );
    expect(metaWithTombstone.items).toBe(state.items);
    expect(metaWithTombstone.byId).toBe(state.byId);
    expect(
      reducer.applyDelta(
        metaWithTombstone,
        {
          upserts: [{ seq: 9, value: { id: "ghost", priority: 1, label: "stale-ghost" } }],
          removals: [],
        },
        RESPONSE_META,
      ),
    ).toBe(metaWithTombstone);
  });

  test("single-item upsert, update, move, remove, and delete-then-reinsert maintain sorted order and immutability", () => {
    const reducer = createCollectionReducer(TotalOrderResource);
    const s0 = reducer.applySnapshot(
      {
        meta: { version: 1 },
        items: [
          { seq: 1, value: { id: "b", priority: 20, label: "b" } },
          { seq: 2, value: { id: "d", priority: 40, label: "d" } },
        ],
      },
      RESPONSE_META,
    );
    const s0Ids = s0.items.map((item) => item.id);

    // Insert at start, middle, end
    const s1 = reducer.applyLive(
      s0,
      { upserts: [{ seq: 3, value: { id: "a", priority: 10, label: "a" } }], removals: [] },
      LIVE_FRAME,
    );
    const s2 = reducer.applyLive(
      s1,
      { upserts: [{ seq: 4, value: { id: "c", priority: 30, label: "c" } }], removals: [] },
      LIVE_FRAME,
    );
    const s3 = reducer.applyLive(
      s2,
      { upserts: [{ seq: 5, value: { id: "e", priority: 50, label: "e" } }], removals: [] },
      LIVE_FRAME,
    );
    expect(s3.items.map((item) => item.id)).toEqual(["a", "b", "c", "d", "e"]);
    // Previous state was never mutated
    expect(s0.items.map((item) => item.id)).toEqual(s0Ids);
    expect(s0.byId.size).toBe(2);

    // In-place update (unchanged compare key)
    const s4 = reducer.applyLive(
      s3,
      { upserts: [{ seq: 6, value: { id: "c", priority: 30, label: "c-v2" } }], removals: [] },
      LIVE_FRAME,
    );
    expect(s4.items.map((item) => `${item.id}:${item.label}`)).toEqual([
      "a:a",
      "b:b",
      "c:c-v2",
      "d:d",
      "e:e",
    ]);

    // Move earlier
    const s5 = reducer.applyLive(
      s4,
      { upserts: [{ seq: 7, value: { id: "d", priority: 15, label: "d-early" } }], removals: [] },
      LIVE_FRAME,
    );
    expect(s5.items.map((item) => item.id)).toEqual(["a", "d", "b", "c", "e"]);

    // Move later
    const s6 = reducer.applyLive(
      s5,
      { upserts: [{ seq: 8, value: { id: "d", priority: 45, label: "d-late" } }], removals: [] },
      LIVE_FRAME,
    );
    expect(s6.items.map((item) => item.id)).toEqual(["a", "b", "c", "d", "e"]);

    // Move within same slot (priority changes, order doesn't)
    const s7 = reducer.applyLive(
      s6,
      { upserts: [{ seq: 9, value: { id: "d", priority: 42, label: "d-same" } }], removals: [] },
      LIVE_FRAME,
    );
    expect(s7.items.map((item) => `${item.id}:${item.label}`)).toEqual([
      "a:a",
      "b:b",
      "c:c-v2",
      "d:d-same",
      "e:e",
    ]);

    // Remove middle and end
    const s8 = reducer.applyLive(s7, { upserts: [], removals: [{ id: "c", seq: 10 }] }, LIVE_FRAME);
    const s9 = reducer.applyLive(s8, { upserts: [], removals: [{ id: "e", seq: 11 }] }, LIVE_FRAME);
    expect(s9.items.map((item) => item.id)).toEqual(["a", "b", "d"]);

    // Delete then reinsert in same delta
    const s10 = reducer.applyDelta(
      s9,
      {
        removals: [{ id: "b", seq: 12 }],
        upserts: [{ seq: 13, value: { id: "b", priority: 5, label: "b-reborn" } }],
      },
      RESPONSE_META,
    );
    expect(s10.items.map((item) => `${item.id}:${item.label}`)).toEqual([
      "b:b-reborn",
      "a:a",
      "d:d-same",
    ]);
  });

  test("preserves exact Map-insertion-order tie-breaking when compare returns 0", () => {
    const opt = createCollectionReducer(PartialOrderResource);
    const base = createBaselineCollectionReducer(PartialOrderResource);

    const snap: SyncCollectionSnapshot<TestItem, TestMeta> = {
      meta: { version: 1 },
      items: [
        { seq: 1, value: { id: "a", priority: 1, label: "a" } },
        { seq: 2, value: { id: "b", priority: 2, label: "b" } },
        { seq: 3, value: { id: "c", priority: 1, label: "c" } },
      ],
    };

    let optState = opt.applySnapshot(snap, RESPONSE_META);
    let baseState = base.applySnapshot(snap, RESPONSE_META);
    expect(optState.items).toEqual(baseState.items);

    const steps: SyncCollectionDelta<TestItem, TestMeta>[] = [
      // Update b's priority from 2 -> 1: in Map order b sits BETWEEN a and c!
      { upserts: [{ seq: 4, value: { id: "b", priority: 1, label: "b-moved" } }], removals: [] },
      // In-place update of b with same priority: stays between a and c.
      { upserts: [{ seq: 5, value: { id: "b", priority: 1, label: "b-inplace" } }], removals: [] },
      // Brand-new item d with priority 1: goes AFTER c.
      { upserts: [{ seq: 6, value: { id: "d", priority: 1, label: "d-new" } }], removals: [] },
      // Delete a and reinsert a with priority 1: moves a to the END after d!
      {
        removals: [{ id: "a", seq: 7 }],
        upserts: [{ seq: 8, value: { id: "a", priority: 1, label: "a-reborn" } }],
      },
    ];

    for (const delta of steps) {
      optState = opt.applyDelta(optState, delta, RESPONSE_META);
      baseState = base.applyDelta(baseState, delta, RESPONSE_META);
      expect(optState.items).toEqual(baseState.items);
      expect(Array.from(optState.byId.entries())).toEqual(Array.from(baseState.byId.entries()));
    }
    expect(optState.items.map((item) => item.id)).toEqual(["b", "c", "d", "a"]);
  });

  test("version overlay compaction preserves immutability and stale rejection over many deltas", () => {
    const reducer = createCollectionReducer(TotalOrderResource);
    const items = Array.from({ length: 200 }, (_, i) => ({
      seq: 1,
      value: { id: `id-${i}`, priority: i * 10, label: `v0-${i}` },
    }));
    let state = reducer.applySnapshot({ meta: { version: 0 }, items }, RESPONSE_META);
    const firstState = state;

    for (let step = 1; step <= 150; step += 1) {
      const idx = step % 200;
      state = reducer.applyLive(
        state,
        {
          upserts: [
            {
              seq: step + 1,
              value: { id: `id-${idx}`, priority: idx * 10 + 1, label: `v${step}` },
            },
          ],
          removals: [],
        },
        LIVE_FRAME,
      );
    }

    // Old snapshot state is untouched and still rejects seq=1
    expect(firstState.byId.get("id-1")?.label).toBe("v0-1");
    expect(
      reducer.applyDelta(
        firstState,
        {
          upserts: [{ seq: 1, value: { id: "id-1", priority: 0, label: "stale" } }],
          removals: [],
        },
        RESPONSE_META,
      ),
    ).toBe(firstState);

    // Latest state rejects stale seqs from before compaction
    expect(
      reducer.applyDelta(
        state,
        {
          upserts: [{ seq: 2, value: { id: "id-1", priority: 0, label: "stale-after-compact" } }],
          removals: [],
        },
        RESPONSE_META,
      ),
    ).toBe(state);
    expect(state.byId.get("id-1")?.label).toBe("v1");
  });

  test.each([
    { name: "total-order compare", resource: TotalOrderResource, priorityBuckets: 10_000 },
    {
      name: "partial-order compare (heavy ties)",
      resource: PartialOrderResource,
      priorityBuckets: 5,
    },
    { name: "unordered (no compare)", resource: UnorderedResource, priorityBuckets: 10 },
  ])("randomized differential equivalence vs baseline ($name)", ({ resource, priorityBuckets }) => {
    const rng = createPrng(0x5eed1234 + priorityBuckets);
    const opt = createCollectionReducer(resource);
    const base = createBaselineCollectionReducer(resource);

    const idPoolSize = 140;
    let seq = 0;
    let metaVersion = 1;
    let currentMeta: TestMeta = { version: metaVersion };

    const makeItem = (idNum: number): TestItem => ({
      id: `item-${idNum}`,
      priority: Math.floor(rng() * priorityBuckets),
      label: `lbl-${seq}`,
    });

    const initialItems: SyncCollectionSnapshot<TestItem, TestMeta>["items"] = [];
    for (let i = 0; i < 100; i += 1) {
      seq += 1;
      initialItems.push({ seq, value: makeItem(Math.floor(rng() * idPoolSize)) });
    }
    const initialSnap: SyncCollectionSnapshot<TestItem, TestMeta> = {
      meta: currentMeta,
      items: initialItems,
    };

    let optState = opt.applySnapshot(initialSnap, RESPONSE_META);
    let baseState = base.applySnapshot(initialSnap, RESPONSE_META);
    expect(optState.items).toEqual(baseState.items);
    expect(Array.from(optState.byId.entries())).toEqual(Array.from(baseState.byId.entries()));

    for (let step = 0; step < 250; step += 1) {
      const roll = rng();
      const removals: SyncCollectionDelta<TestItem, TestMeta>["removals"] = [];
      const upserts: SyncCollectionDelta<TestItem, TestMeta>["upserts"] = [];
      let deltaMeta: TestMeta | undefined;

      if (roll < 0.08) {
        // Empty or meta-only
        if (rng() < 0.5) {
          metaVersion += 1;
          currentMeta = { version: metaVersion };
          deltaMeta = currentMeta;
        }
      } else if (roll < 0.45) {
        // Single-item live upsert or removal (sometimes stale)
        const idNum = Math.floor(rng() * idPoolSize);
        const stale = rng() < 0.2;
        const useSeq = stale ? Math.max(1, seq - Math.floor(rng() * 50)) : (seq += 1);
        if (rng() < 0.35) {
          removals.push({ id: `item-${idNum}`, seq: useSeq });
        } else {
          upserts.push({ seq: useSeq, value: makeItem(idNum) });
        }
      } else if (roll < 0.9) {
        // Multi-item small delta (2..16 ops, including possible delete+reinsert and duplicates)
        const opCount = 2 + Math.floor(rng() * 15);
        for (let k = 0; k < opCount; k += 1) {
          const idNum = Math.floor(rng() * idPoolSize);
          const stale = rng() < 0.15;
          const useSeq = stale ? Math.max(1, seq - Math.floor(rng() * 80)) : (seq += 1);
          const sub = rng();
          if (sub < 0.3) {
            removals.push({ id: `item-${idNum}`, seq: useSeq });
          } else if (sub < 0.85) {
            upserts.push({ seq: useSeq, value: makeItem(idNum) });
          } else {
            // Delete + reinsert same id in one delta
            removals.push({ id: `item-${idNum}`, seq: useSeq });
            const reinsertSeq = rng() < 0.8 ? (seq += 1) : Math.max(1, useSeq - 1);
            upserts.push({ seq: reinsertSeq, value: makeItem(idNum) });
          }
        }
        if (rng() < 0.2) {
          metaVersion += 1;
          currentMeta = { version: metaVersion };
          deltaMeta = currentMeta;
        }
      } else {
        // Bulk delta (> 64 ops)
        const opCount = 70 + Math.floor(rng() * 30);
        for (let k = 0; k < opCount; k += 1) {
          const idNum = Math.floor(rng() * idPoolSize);
          const useSeq = (seq += 1);
          if (rng() < 0.3) removals.push({ id: `item-${idNum}`, seq: useSeq });
          else upserts.push({ seq: useSeq, value: makeItem(idNum) });
        }
      }

      const delta: SyncCollectionDelta<TestItem, TestMeta> =
        deltaMeta === undefined ? { upserts, removals } : { upserts, removals, meta: deltaMeta };

      const prevOpt = optState;
      const prevBase = baseState;
      optState =
        step % 2 === 0
          ? opt.applyDelta(optState, delta, RESPONSE_META)
          : opt.applyLive(optState, delta, LIVE_FRAME);
      baseState =
        step % 2 === 0
          ? base.applyDelta(baseState, delta, RESPONSE_META)
          : base.applyLive(baseState, delta, LIVE_FRAME);

      expect(optState === prevOpt).toBe(baseState === prevBase);
      expect(optState.meta).toBe(baseState.meta);
      expect(optState.items).toEqual(baseState.items);
      expect(Array.from(optState.byId.entries())).toEqual(Array.from(baseState.byId.entries()));
    }
  });
});

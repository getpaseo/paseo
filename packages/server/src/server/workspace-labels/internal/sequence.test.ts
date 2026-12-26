import type { WorkspaceLabelDefinition } from "@getpaseo/protocol/workspace-labels";
import { describe, expect, test } from "vitest";
import {
  WorkspaceLabelSequence,
  type WorkspaceLabelChange,
  type WorkspaceLabelCursor,
  type WorkspaceLabelSync,
} from "./sequence.js";

/**
 * Reference implementation preserving the original shift() + filter() semantics
 * for differential equivalence verification.
 */
class ReferenceWorkspaceLabelSequence {
  private headSeq = 0;
  private readonly journal: Array<{
    generation: string;
    seq: number;
    change: WorkspaceLabelChange;
  }> = [];

  constructor(
    private readonly generation: string,
    private readonly journalLimit = 256,
  ) {}

  publish(change: WorkspaceLabelChange): void {
    const entry = { generation: this.generation, seq: ++this.headSeq, change };
    this.journal.push(entry);
    if (this.journal.length > this.journalLimit) {
      this.journal.shift();
    }
  }

  synchronize(
    catalog: readonly WorkspaceLabelDefinition[],
    cursor?: WorkspaceLabelCursor,
  ): WorkspaceLabelSync {
    const oldestSeq = this.journal[0]?.seq ?? this.headSeq + 1;
    const canCatchUp =
      cursor?.generation === this.generation &&
      cursor.afterSeq <= this.headSeq &&
      cursor.afterSeq >= oldestSeq - 1;
    if (!canCatchUp) {
      return {
        labels: catalog.map((label) => ({ ...label })),
        sync: {
          mode: "snapshot",
          generation: this.generation,
          headSeq: this.headSeq,
          removals: [],
        },
      };
    }

    const changes = this.journal.filter((entry) => entry.seq > cursor.afterSeq);
    const upserts = new Map<string, WorkspaceLabelDefinition>();
    const removals = new Map<string, { name: string; seq: number }>();
    const existedAtCursor = new Set<string>();
    for (const entry of changes) {
      if (entry.change.kind === "remove") {
        const key = entry.change.name.toLowerCase();
        const wasCreatedDuringCatchUp = upserts.delete(key) && !existedAtCursor.has(key);
        if (!wasCreatedDuringCatchUp) {
          removals.set(key, { name: entry.change.name, seq: entry.seq });
          existedAtCursor.add(key);
        }
        continue;
      }
      if (entry.change.previousName) {
        const previousKey = entry.change.previousName.toLowerCase();
        const wasCreatedDuringCatchUp =
          upserts.delete(previousKey) && !existedAtCursor.has(previousKey);
        if (!wasCreatedDuringCatchUp) {
          removals.set(previousKey, {
            name: entry.change.previousName,
            seq: entry.seq,
          });
          existedAtCursor.add(previousKey);
        }
      }
      removals.delete(entry.change.label.name.toLowerCase());
      upserts.set(entry.change.label.name.toLowerCase(), entry.change.label);
    }
    return {
      labels: [...upserts.values()],
      sync: {
        mode: "changes",
        generation: this.generation,
        headSeq: this.headSeq,
        removals: [...removals.values()],
      },
    };
  }
}

const COLORS = ["red", "sky", "amber", "emerald", "violet", "teal"] as const;

function makeDeterministicChanges(count: number): WorkspaceLabelChange[] {
  const changes: WorkspaceLabelChange[] = [];
  for (let i = 0; i < count; i += 1) {
    const slot = i % 32;
    const color = COLORS[i % COLORS.length]!;
    const mode = i % 7;
    if (mode === 0 || mode === 1 || mode === 2) {
      changes.push({
        kind: "upsert",
        label: { name: `Label-${slot}`, color },
      });
    } else if (mode === 3) {
      // Rename to a different label name
      const nextSlot = (slot + 5) % 32;
      changes.push({
        kind: "upsert",
        label: { name: `Label-${nextSlot}`, color },
        previousName: `Label-${slot}`,
      });
    } else if (mode === 4) {
      // Case-only rename
      changes.push({
        kind: "upsert",
        label: { name: `LABEL-${slot}`, color },
        previousName: `Label-${slot}`,
      });
    } else if (mode === 5) {
      // Remove mixed-case
      changes.push({
        kind: "remove",
        name: i % 2 === 0 ? `label-${slot}` : `Label-${slot}`,
      });
    } else {
      // Upsert after potential remove / rename
      changes.push({
        kind: "upsert",
        label: { name: `Label-${slot}`, color },
      });
    }
  }
  return changes;
}

describe("WorkspaceLabelSequence", () => {
  test("matches reference implementation across 10,000 publishes and ring wraparounds", async () => {
    const journalLimit = 256;
    const sequence = new WorkspaceLabelSequence(journalLimit);
    const snapshotLabels: WorkspaceLabelDefinition[] = [{ name: "Snapshot", color: "sky" }];
    const readSnapshot = async () => [...snapshotLabels];

    const initial = await sequence.synchronize(readSnapshot);
    const generation = initial.sync.generation;
    const reference = new ReferenceWorkspaceLabelSequence(generation, journalLimit);

    const changes = makeDeterministicChanges(10_000);
    const checkpoints = new Set([1, 2, 10, 255, 256, 257, 512, 1000, 5000, 9999, 10_000]);

    for (let i = 0; i < changes.length; i += 1) {
      const change = changes[i]!;
      sequence.publish(change);
      reference.publish(change);

      const headSeq = i + 1;
      if (!checkpoints.has(headSeq)) continue;

      const oldestSeq = Math.max(1, headSeq - journalLimit + 1);
      const testAfterSeqs = [
        -1,
        0,
        oldestSeq - 2,
        oldestSeq - 1,
        oldestSeq,
        Math.floor((oldestSeq + headSeq) / 2),
        headSeq - 5,
        headSeq - 2,
        headSeq - 1,
        headSeq,
        headSeq + 1,
      ];

      for (const afterSeq of testAfterSeqs) {
        const cursor: WorkspaceLabelCursor = { generation, afterSeq };
        const actual = await sequence.synchronize(readSnapshot, cursor);
        const expected = reference.synchronize(snapshotLabels, cursor);
        expect(actual).toEqual(expected);
      }
    }
  });

  test("handles small ring wraparound boundaries, renames, and removes identically to reference", async () => {
    const journalLimit = 8;
    const sequence = new WorkspaceLabelSequence(journalLimit);
    const snapshotLabels: WorkspaceLabelDefinition[] = [{ name: "Fallback", color: "amber" }];
    const readSnapshot = async () => [...snapshotLabels];

    const initial = await sequence.synchronize(readSnapshot);
    const generation = initial.sync.generation;
    const reference = new ReferenceWorkspaceLabelSequence(generation, journalLimit);

    const scripted: WorkspaceLabelChange[] = [
      { kind: "upsert", label: { name: "Alpha", color: "red" } },
      { kind: "upsert", label: { name: "Beta", color: "sky" } },
      { kind: "upsert", label: { name: "Gamma", color: "amber" }, previousName: "Alpha" },
      { kind: "upsert", label: { name: "GAMMA", color: "emerald" }, previousName: "Gamma" },
      { kind: "remove", name: "gamma" },
      { kind: "remove", name: "External" },
      { kind: "upsert", label: { name: "External", color: "violet" } },
      { kind: "upsert", label: { name: "Delta", color: "teal" }, previousName: "Beta" },
      // Now wraps past journalLimit = 8
      { kind: "upsert", label: { name: "Beta", color: "red" }, previousName: "Delta" },
      { kind: "remove", name: "BETA" },
      { kind: "upsert", label: { name: "Omega", color: "sky" } },
      { kind: "upsert", label: { name: "OMEGA", color: "amber" }, previousName: "Omega" },
      { kind: "upsert", label: { name: "Zeta", color: "emerald" }, previousName: "OMEGA" },
      { kind: "remove", name: "zeta" },
      { kind: "upsert", label: { name: "Alpha", color: "violet" } },
      { kind: "upsert", label: { name: "Alpha", color: "teal" } },
    ];

    for (let i = 0; i < scripted.length; i += 1) {
      sequence.publish(scripted[i]!);
      reference.publish(scripted[i]!);
      const headSeq = i + 1;

      for (let afterSeq = 0; afterSeq <= headSeq + 1; afterSeq += 1) {
        const cursor: WorkspaceLabelCursor = { generation, afterSeq };
        const actual = await sequence.synchronize(readSnapshot, cursor);
        const expected = reference.synchronize(snapshotLabels, cursor);
        expect(actual).toEqual(expected);
      }
    }
  });

  test("short-circuits head cursor and single-delta cursors without calling readSnapshot", async () => {
    const sequence = new WorkspaceLabelSequence(4);
    const snapshotLabels = [{ name: "Snap", color: "red" as const }];
    let snapshotReads = 0;
    const readSnapshot = async () => {
      snapshotReads += 1;
      return [...snapshotLabels];
    };

    const initial = await sequence.synchronize(readSnapshot);
    const { generation } = initial.sync;

    // Head cursor at seq 0
    expect(await sequence.synchronize(readSnapshot, { generation, afterSeq: 0 })).toEqual({
      labels: [],
      sync: { mode: "changes", generation, headSeq: 0, removals: [] },
    });

    // Single upsert
    sequence.publish({ kind: "upsert", label: { name: "A", color: "red" } });
    expect(await sequence.synchronize(readSnapshot, { generation, afterSeq: 0 })).toEqual({
      labels: [{ name: "A", color: "red" }],
      sync: { mode: "changes", generation, headSeq: 1, removals: [] },
    });
    expect(await sequence.synchronize(readSnapshot, { generation, afterSeq: 1 })).toEqual({
      labels: [],
      sync: { mode: "changes", generation, headSeq: 1, removals: [] },
    });

    // Single rename (different key)
    sequence.publish({ kind: "upsert", label: { name: "B", color: "sky" }, previousName: "A" });
    expect(await sequence.synchronize(readSnapshot, { generation, afterSeq: 1 })).toEqual({
      labels: [{ name: "B", color: "sky" }],
      sync: { mode: "changes", generation, headSeq: 2, removals: [{ name: "A", seq: 2 }] },
    });

    // Single case-only rename (same key -> no removal)
    sequence.publish({ kind: "upsert", label: { name: "b", color: "amber" }, previousName: "B" });
    expect(await sequence.synchronize(readSnapshot, { generation, afterSeq: 2 })).toEqual({
      labels: [{ name: "b", color: "amber" }],
      sync: { mode: "changes", generation, headSeq: 3, removals: [] },
    });

    // Single remove
    sequence.publish({ kind: "remove", name: "b" });
    expect(await sequence.synchronize(readSnapshot, { generation, afterSeq: 3 })).toEqual({
      labels: [],
      sync: { mode: "changes", generation, headSeq: 4, removals: [{ name: "b", seq: 4 }] },
    });

    expect(snapshotReads).toBe(1);

    // Push one more to evict seq 1 -> afterSeq: 0 must now fall back to snapshot
    sequence.publish({ kind: "upsert", label: { name: "C", color: "emerald" } });
    const expired = await sequence.synchronize(readSnapshot, { generation, afterSeq: 0 });
    expect(expired).toEqual({
      labels: [{ name: "Snap", color: "red" }],
      sync: { mode: "snapshot", generation, headSeq: 5, removals: [] },
    });
  });

  test("supports journalLimit 0 and 1 edge cases", async () => {
    const snapshotLabels = [{ name: "Snap", color: "sky" as const }];
    const readSnapshot = async () => [...snapshotLabels];

    const zero = new WorkspaceLabelSequence(0);
    const zeroInit = await zero.synchronize(readSnapshot);
    zero.publish({ kind: "upsert", label: { name: "A", color: "red" } });
    expect(
      await zero.synchronize(readSnapshot, {
        generation: zeroInit.sync.generation,
        afterSeq: 1,
      }),
    ).toEqual({
      labels: [],
      sync: { mode: "changes", generation: zeroInit.sync.generation, headSeq: 1, removals: [] },
    });
    expect(
      (
        await zero.synchronize(readSnapshot, {
          generation: zeroInit.sync.generation,
          afterSeq: 0,
        })
      ).sync.mode,
    ).toBe("snapshot");

    const one = new WorkspaceLabelSequence(1);
    const oneInit = await one.synchronize(readSnapshot);
    one.publish({ kind: "upsert", label: { name: "A", color: "red" } });
    one.publish({ kind: "upsert", label: { name: "B", color: "sky" } });
    expect(
      await one.synchronize(readSnapshot, {
        generation: oneInit.sync.generation,
        afterSeq: 1,
      }),
    ).toEqual({
      labels: [{ name: "B", color: "sky" }],
      sync: { mode: "changes", generation: oneInit.sync.generation, headSeq: 2, removals: [] },
    });
    expect(
      (
        await one.synchronize(readSnapshot, {
          generation: oneInit.sync.generation,
          afterSeq: 0,
        })
      ).sync.mode,
    ).toBe("snapshot");
  });

  test("isolates failing subscribers while notifying remaining subscribers", () => {
    const sequence = new WorkspaceLabelSequence(2);
    const received: number[] = [];
    sequence.subscribe(() => {
      throw new Error("boom");
    });
    const unsub = sequence.subscribe((entry) => {
      received.push(entry.seq);
    });
    sequence.publish({ kind: "upsert", label: { name: "A", color: "red" } });
    sequence.publish({ kind: "upsert", label: { name: "B", color: "sky" } });
    sequence.publish({ kind: "upsert", label: { name: "C", color: "amber" } });
    unsub();
    sequence.publish({ kind: "upsert", label: { name: "D", color: "teal" } });
    expect(received).toEqual([1, 2, 3]);
  });
});

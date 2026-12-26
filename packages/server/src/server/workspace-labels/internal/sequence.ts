import { randomUUID } from "node:crypto";
import type { WorkspaceLabelDefinition } from "@getpaseo/protocol/workspace-labels";

export type WorkspaceLabelChange =
  | { kind: "upsert"; label: WorkspaceLabelDefinition; previousName?: string }
  | { kind: "remove"; name: string };

interface SequencedChange {
  generation: string;
  seq: number;
  change: WorkspaceLabelChange;
}

export interface WorkspaceLabelCursor {
  generation: string;
  afterSeq: number;
}

export interface WorkspaceLabelSync {
  labels: WorkspaceLabelDefinition[];
  sync: {
    mode: "snapshot" | "changes";
    generation: string;
    headSeq: number;
    removals: Array<{ name: string; seq: number }>;
  };
}

interface JournalSlot {
  seq: number;
  change: WorkspaceLabelChange;
  key: string | undefined;
  previousKey: string | undefined;
}

export class WorkspaceLabelSequence {
  private readonly generation = randomUUID();
  private headSeq = 0;
  private readonly journalCapacity: number;
  private readonly journal: JournalSlot[] = [];
  private journalHead = 0;
  private journalSize = 0;
  private readonly subscribers = new Set<(change: SequencedChange) => void>();

  constructor(journalLimit = 256) {
    this.journalCapacity = Math.max(0, Math.floor(journalLimit));
  }

  subscribe(listener: (change: SequencedChange) => void): () => void {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  publish(change: WorkspaceLabelChange): void {
    const seq = ++this.headSeq;
    if (this.journalCapacity > 0) {
      const slot: JournalSlot = { seq, change, key: undefined, previousKey: undefined };
      if (this.journalSize < this.journalCapacity) {
        this.journal[this.journalSize++] = slot;
      } else {
        this.journal[this.journalHead] = slot;
        this.journalHead += 1;
        if (this.journalHead === this.journalCapacity) {
          this.journalHead = 0;
        }
      }
    }
    if (this.subscribers.size > 0) {
      const entry: SequencedChange = {
        generation: this.generation,
        seq,
        change,
      };
      for (const subscriber of this.subscribers) {
        try {
          subscriber(entry);
        } catch {
          // Publication follows durable persistence and cannot fail the mutation.
        }
      }
    }
  }

  async synchronize(
    readSnapshot: () => Promise<WorkspaceLabelDefinition[]>,
    cursor?: WorkspaceLabelCursor,
  ): Promise<WorkspaceLabelSync> {
    const oldestSeq = this.headSeq - this.journalSize + 1;
    const canCatchUp =
      cursor?.generation === this.generation &&
      cursor.afterSeq <= this.headSeq &&
      cursor.afterSeq >= oldestSeq - 1;
    if (!canCatchUp) {
      return {
        labels: await readSnapshot(),
        sync: {
          mode: "snapshot",
          generation: this.generation,
          headSeq: this.headSeq,
          removals: [],
        },
      };
    }

    if (cursor.afterSeq === this.headSeq) {
      return {
        labels: [],
        sync: {
          mode: "changes",
          generation: this.generation,
          headSeq: this.headSeq,
          removals: [],
        },
      };
    }

    const afterSeq = Math.floor(cursor.afterSeq);
    const deltaCount = this.headSeq - afterSeq;
    const startIndex = (this.journalHead + (afterSeq - oldestSeq + 1)) % this.journalCapacity;

    if (deltaCount === 1) {
      return this.synchronizeSingle(this.journal[startIndex]!);
    }

    return this.compactDelta(startIndex, deltaCount);
  }

  private synchronizeSingle(slot: JournalSlot): WorkspaceLabelSync {
    const { change } = slot;
    if (change.kind === "remove") {
      return {
        labels: [],
        sync: {
          mode: "changes",
          generation: this.generation,
          headSeq: this.headSeq,
          removals: [{ name: change.name, seq: slot.seq }],
        },
      };
    }
    let removals: Array<{ name: string; seq: number }> = [];
    if (change.previousName) {
      const previousKey = (slot.previousKey ??= change.previousName.toLowerCase());
      const key = (slot.key ??= change.label.name.toLowerCase());
      if (previousKey !== key) {
        removals = [{ name: change.previousName, seq: slot.seq }];
      }
    }
    return {
      labels: [change.label],
      sync: {
        mode: "changes",
        generation: this.generation,
        headSeq: this.headSeq,
        removals,
      },
    };
  }

  private compactDelta(startIndex: number, deltaCount: number): WorkspaceLabelSync {
    const upserts = new Map<string, WorkspaceLabelDefinition>();
    const removals = new Map<string, { name: string; seq: number }>();
    // A catch-up delta is the net effect of every change after the cursor. A label that was
    // created and removed in the same window never reaches the client, so its removal is
    // dropped. An edit writes an upsert too, but when its definition existed before the cursor
    // (a recolour, a case change, or a rename) the client holds it, so a later removal must stay.
    const existedAtCursor = new Set<string>();
    let index = startIndex;
    for (let i = 0; i < deltaCount; i += 1) {
      const slot = this.journal[index]!;
      index += 1;
      if (index === this.journalCapacity) {
        index = 0;
      }
      const { change } = slot;
      if (change.kind === "remove") {
        const key = (slot.key ??= change.name.toLowerCase());
        const wasCreatedDuringCatchUp = upserts.delete(key) && !existedAtCursor.has(key);
        if (!wasCreatedDuringCatchUp) {
          removals.set(key, { name: change.name, seq: slot.seq });
          existedAtCursor.add(key);
        }
        continue;
      }
      if (change.previousName) {
        const previousKey = (slot.previousKey ??= change.previousName.toLowerCase());
        const wasCreatedDuringCatchUp =
          upserts.delete(previousKey) && !existedAtCursor.has(previousKey);
        if (!wasCreatedDuringCatchUp) {
          removals.set(previousKey, {
            name: change.previousName,
            seq: slot.seq,
          });
          existedAtCursor.add(previousKey);
        }
      }
      const key = (slot.key ??= change.label.name.toLowerCase());
      removals.delete(key);
      upserts.set(key, change.label);
    }
    return {
      labels: upserts.size === 0 ? [] : [...upserts.values()],
      sync: {
        mode: "changes",
        generation: this.generation,
        headSeq: this.headSeq,
        removals: removals.size === 0 ? [] : [...removals.values()],
      },
    };
  }
}

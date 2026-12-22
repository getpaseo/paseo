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

export class WorkspaceLabelSequence {
  private readonly generation = randomUUID();
  private headSeq = 0;
  private readonly journal: SequencedChange[] = [];
  private readonly subscribers = new Set<(change: SequencedChange) => void>();

  constructor(private readonly journalLimit = 256) {}

  subscribe(listener: (change: SequencedChange) => void): () => void {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  publish(change: WorkspaceLabelChange): void {
    const entry = { generation: this.generation, seq: ++this.headSeq, change };
    this.journal.push(entry);
    if (this.journal.length > this.journalLimit) this.journal.shift();
    for (const subscriber of this.subscribers) {
      try {
        subscriber(entry);
      } catch {
        // Publication follows durable persistence and cannot fail the mutation.
      }
    }
  }

  async synchronize(
    readSnapshot: () => Promise<WorkspaceLabelDefinition[]>,
    cursor?: WorkspaceLabelCursor,
  ): Promise<WorkspaceLabelSync> {
    const oldestSeq = this.journal[0]?.seq ?? this.headSeq + 1;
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

    const changes = this.journal.filter((entry) => entry.seq > cursor.afterSeq);
    const upserts = new Map<string, WorkspaceLabelDefinition>();
    const removals = new Map<string, { name: string; seq: number }>();
    // A catch-up delta is the net effect of every change after the cursor. A label that was
    // created and removed in the same window never reaches the client, so its removal is
    // dropped. An edit writes an upsert too, but when its definition existed before the cursor
    // (a recolour, a case change, or a rename) the client holds it, so a later removal must stay.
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

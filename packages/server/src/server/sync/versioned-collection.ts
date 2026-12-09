export interface VersionedValue<T> {
  seq: number;
  value: T;
}

export interface VersionedRemoval {
  id: string;
  seq: number;
}

export type CollectionSnapshotReason = "no_cursor" | "cursor_expired";

/** Callers may name extra snapshot reasons, such as a changed epoch they detected themselves. */
export interface CollectionRead<T, TReason extends string = never> {
  mode: "changes" | "snapshot";
  reason?: TReason | CollectionSnapshotReason;
  headSeq: number;
  values: VersionedValue<T>[];
  removals: VersionedRemoval[];
}

/** What one `replaceAll` changed, so callers can publish it without scanning again. */
export interface CollectionChanges<T> {
  upserts: VersionedValue<T>[];
  removals: VersionedRemoval[];
  headSeq: number;
}

export type PublishedChange<T> =
  | { kind: "upsert"; seq: number; value: T }
  | { kind: "remove"; seq: number; id: string };

interface StoredValue<T> extends VersionedValue<T> {
  id: string;
  fingerprint: string | undefined;
  seen: number;
  prev: StoredValue<T> | null;
  next: StoredValue<T> | null;
}

interface StoredTombstone {
  id: string;
  seq: number;
  prev: StoredTombstone | null;
  next: StoredTombstone | null;
}

interface VersionedCollectionOptions<T> {
  getId(value: T): string;
  fingerprint?(value: T): string;
  isSameValue?(previous: T, next: T): boolean;
  maxTombstones?: number;
}

/** Owns latest-state sequencing for one keyed collection: values, tombstones and a head sequence. */
export class VersionedCollection<T> {
  private readonly valuesById = new Map<string, StoredValue<T>>();
  private readonly tombstonesById = new Map<string, StoredTombstone>();
  private valuesHead: StoredValue<T> | null = null;
  private valuesTail: StoredValue<T> | null = null;
  private tombstonesHead: StoredTombstone | null = null;
  private tombstonesTail: StoredTombstone | null = null;
  private readonly getId: (value: T) => string;
  private readonly fingerprint: (value: T) => string;
  private readonly isSameValue?: (previous: T, next: T) => boolean;
  private readonly maxTombstones: number;
  private expiredThroughSeq = 0;
  private nextSeq = 0;
  private replaceAllMark = 0;

  constructor(options: VersionedCollectionOptions<T>) {
    this.getId = options.getId;
    this.fingerprint = options.fingerprint ?? ((value) => JSON.stringify(value));
    this.isSameValue = options.isSameValue;
    this.maxTombstones = options.maxTombstones ?? 5_000;
  }

  get headSeq(): number {
    return this.nextSeq;
  }

  sequenceFor(id: string): number | null {
    return this.valuesById.get(id)?.seq ?? this.tombstonesById.get(id)?.seq ?? null;
  }

  replace(value: T): Extract<PublishedChange<T>, { kind: "upsert" }> | null {
    return this.replaceWithId(this.getId(value), value);
  }

  remove(id: string): Extract<PublishedChange<T>, { kind: "remove" }> | null {
    const previous = this.valuesById.get(id);
    if (!previous) return null;
    return this.removeNode(previous);
  }

  replaceAll(values: Iterable<T>): CollectionChanges<T> {
    const mark = ++this.replaceAllMark;
    let retainedCount = 0;
    const upserts: VersionedValue<T>[] = [];
    const removals: VersionedRemoval[] = [];
    const isSameValue = this.isSameValue;

    for (const value of values) {
      const id = this.getId(value);
      const previous = this.valuesById.get(id);
      if (previous !== undefined) {
        if (previous.seen !== mark) {
          previous.seen = mark;
          retainedCount += 1;
        }
        if (isSameValue ? isSameValue(previous.value, value) : previous.value === value) {
          continue;
        }
        const previousFingerprint = (previous.fingerprint ??= this.fingerprint(previous.value));
        const fingerprint = this.fingerprint(value);
        if (previousFingerprint === fingerprint) continue;

        const seq = this.advance();
        previous.seq = seq;
        previous.fingerprint = fingerprint;
        previous.value = value;
        this.moveValueToTail(previous);
        upserts.push({ seq, value });
        continue;
      }

      const seq = this.advance();
      const node: StoredValue<T> = {
        id,
        seq,
        fingerprint: undefined,
        seen: mark,
        value,
        prev: null,
        next: null,
      };
      this.appendValue(node);
      this.valuesById.set(id, node);
      retainedCount += 1;

      const tombstone = this.tombstonesById.get(id);
      if (tombstone) {
        this.unlinkTombstone(tombstone);
        this.tombstonesById.delete(id);
      }
      upserts.push({ seq, value });
    }

    if (retainedCount < this.valuesById.size) {
      for (const node of this.valuesById.values()) {
        if (node.seen === mark) continue;
        const change = this.removeNode(node);
        removals.push({ id: change.id, seq: change.seq });
      }
    }
    return { upserts, removals, headSeq: this.headSeq };
  }

  readSnapshot<TReason extends string = never>(
    reason: NoInfer<TReason> | CollectionSnapshotReason = "no_cursor",
  ): CollectionRead<T, TReason> {
    return {
      mode: "snapshot",
      reason,
      headSeq: this.headSeq,
      values: this.valuesAfter(0),
      removals: [],
    };
  }

  readAfter(afterSeq: number): CollectionRead<T> {
    if (afterSeq < this.expiredThroughSeq || afterSeq > this.headSeq) {
      return this.readSnapshot("cursor_expired");
    }
    return {
      mode: "changes",
      headSeq: this.headSeq,
      values: this.valuesAfter(afterSeq),
      removals: this.removalsAfter(afterSeq),
    };
  }

  private replaceWithId(
    id: string,
    value: T,
  ): Extract<PublishedChange<T>, { kind: "upsert" }> | null {
    const previous = this.valuesById.get(id);
    if (previous !== undefined) {
      if (this.isSameValue ? this.isSameValue(previous.value, value) : previous.value === value) {
        return null;
      }
      const previousFingerprint = (previous.fingerprint ??= this.fingerprint(previous.value));
      const fingerprint = this.fingerprint(value);
      if (previousFingerprint === fingerprint) return null;

      const seq = this.advance();
      previous.seq = seq;
      previous.fingerprint = fingerprint;
      previous.value = value;
      this.moveValueToTail(previous);
      return { kind: "upsert", seq, value };
    }

    const seq = this.advance();
    const node: StoredValue<T> = {
      id,
      seq,
      fingerprint: undefined,
      seen: 0,
      value,
      prev: null,
      next: null,
    };
    this.appendValue(node);
    this.valuesById.set(id, node);

    const tombstone = this.tombstonesById.get(id);
    if (tombstone) {
      this.unlinkTombstone(tombstone);
      this.tombstonesById.delete(id);
    }
    return { kind: "upsert", seq, value };
  }

  private removeNode(node: StoredValue<T>): Extract<PublishedChange<T>, { kind: "remove" }> {
    const { id } = node;
    this.unlinkValue(node);
    this.valuesById.delete(id);

    const seq = this.advance();
    const tombstone: StoredTombstone = { id, seq, prev: null, next: null };
    this.appendTombstone(tombstone);
    this.tombstonesById.set(id, tombstone);
    this.trimTombstones();
    return { kind: "remove", seq, id };
  }

  private advance(): number {
    this.nextSeq += 1;
    return this.nextSeq;
  }

  private appendValue(node: StoredValue<T>): void {
    const tail = this.valuesTail;
    node.prev = tail;
    node.next = null;
    if (tail) {
      tail.next = node;
    } else {
      this.valuesHead = node;
    }
    this.valuesTail = node;
  }

  private unlinkValue(node: StoredValue<T>): void {
    const { prev, next } = node;
    if (prev) {
      prev.next = next;
    } else {
      this.valuesHead = next;
    }
    if (next) {
      next.prev = prev;
    } else {
      this.valuesTail = prev;
    }
    node.prev = null;
    node.next = null;
  }

  private moveValueToTail(node: StoredValue<T>): void {
    if (node === this.valuesTail) return;
    this.unlinkValue(node);
    this.appendValue(node);
  }

  private appendTombstone(node: StoredTombstone): void {
    const tail = this.tombstonesTail;
    node.prev = tail;
    node.next = null;
    if (tail) {
      tail.next = node;
    } else {
      this.tombstonesHead = node;
    }
    this.tombstonesTail = node;
  }

  private unlinkTombstone(node: StoredTombstone): void {
    const { prev, next } = node;
    if (prev) {
      prev.next = next;
    } else {
      this.tombstonesHead = next;
    }
    if (next) {
      next.prev = prev;
    } else {
      this.tombstonesTail = prev;
    }
    node.prev = null;
    node.next = null;
  }

  private valuesAfter(afterSeq: number): VersionedValue<T>[] {
    const head = this.valuesHead;
    if (!head) return [];
    const values: VersionedValue<T>[] = [];
    if (head.seq > afterSeq) {
      for (let node: StoredValue<T> | null = head; node !== null; node = node.next) {
        values.push({ seq: node.seq, value: node.value });
      }
      return values;
    }
    for (
      let node: StoredValue<T> | null = this.valuesTail;
      node !== null && node.seq > afterSeq;
      node = node.prev
    ) {
      values.push({ seq: node.seq, value: node.value });
    }
    if (values.length > 1) values.reverse();
    return values;
  }

  private removalsAfter(afterSeq: number): VersionedRemoval[] {
    const head = this.tombstonesHead;
    if (!head) return [];
    const removals: VersionedRemoval[] = [];
    if (head.seq > afterSeq) {
      for (let node: StoredTombstone | null = head; node !== null; node = node.next) {
        removals.push({ id: node.id, seq: node.seq });
      }
      return removals;
    }
    for (
      let node: StoredTombstone | null = this.tombstonesTail;
      node !== null && node.seq > afterSeq;
      node = node.prev
    ) {
      removals.push({ id: node.id, seq: node.seq });
    }
    if (removals.length > 1) removals.reverse();
    return removals;
  }

  private trimTombstones(): void {
    while (this.tombstonesById.size > this.maxTombstones) {
      const oldest = this.tombstonesHead;
      if (!oldest) return;
      this.unlinkTombstone(oldest);
      this.tombstonesById.delete(oldest.id);
      this.expiredThroughSeq = Math.max(this.expiredThroughSeq, oldest.seq);
    }
  }
}

import { randomUUID } from "node:crypto";
import {
  defineSyncStream,
  type SyncCursor,
  type SyncPageRequest,
  type SyncUpdatePayload,
} from "@getpaseo/protocol/sync/descriptor";
import type { SyncBackend, SyncLiveFrame, SyncReadResult } from "../handler.js";

// A chat-timeline-shaped stream for proving the sync primitive: an append log of rows that page
// backwards, rows that change after they land (tool calls), and rewinds that retire a range.

export interface TimelineRow {
  /** Position in the timeline; never changes. */
  seq: number;
  id: string;
  text: string;
  /** Sequence of the row's latest change. */
  updatedSeq: number;
}

/** A rewind at `seq` removed every row with `fromSeq <= row.seq < seq`. */
export interface TimelineRetirement {
  fromSeq: number;
  seq: number;
}

export interface TimelineSnapshot {
  rows: TimelineRow[];
}

export interface TimelineDelta {
  rows: TimelineRow[];
  retirements: TimelineRetirement[];
}

export type TimelineEvent = { kind: "row"; row: TimelineRow } | { kind: "retire"; fromSeq: number };

export const TestTimeline = defineSyncStream<
  "test.timeline",
  { agentId: string },
  TimelineSnapshot,
  TimelineDelta,
  TimelineEvent
>({ prefix: "test.timeline", key: ({ agentId }) => agentId });

export interface TimelineChanges extends TimelineDelta {
  headSeq: number;
  hasNewer: boolean;
}

/** Where a timeline lives. The epoch belongs to the storage, so it survives a restart. */
export interface TimelineStore {
  readonly epoch: string;
  headSeq(): number;
  append(id: string, text: string): TimelineRow;
  update(id: string, text: string): TimelineRow;
  retire(fromSeq: number): TimelineRetirement;
  /** The newest `limit` live rows older than `before`, oldest first. */
  page(options: { before?: number; limit: number }): { rows: TimelineRow[]; hasOlder: boolean };
  /** Changes after `afterSeq` in sequence order, at most `limit` of them. */
  changesAfter(afterSeq: number, limit: number): TimelineChanges;
  close(): void;
}

export function createMemoryTimelineStore(): TimelineStore {
  const epoch = randomUUID();
  let head = 0;
  const rows = new Map<string, TimelineRow & { retiredSeq?: number }>();
  const retirements: TimelineRetirement[] = [];
  const liveRows = () =>
    Array.from(rows.values())
      .filter((row) => row.retiredSeq === undefined)
      .map(({ retiredSeq: _retired, ...row }) => row);

  return {
    epoch,
    headSeq: () => head,
    append(id, text) {
      head += 1;
      const row = { seq: head, id, text, updatedSeq: head };
      rows.set(id, row);
      return { ...row };
    },
    update(id, text) {
      const existing = rows.get(id);
      if (!existing || existing.retiredSeq !== undefined) throw new Error(`No live row ${id}`);
      head += 1;
      const row = { seq: existing.seq, id, text, updatedSeq: head };
      rows.set(id, row);
      return { ...row };
    },
    retire(fromSeq) {
      head += 1;
      for (const row of rows.values()) {
        if (row.retiredSeq === undefined && row.seq >= fromSeq) row.retiredSeq = head;
      }
      const retirement = { fromSeq, seq: head };
      retirements.push(retirement);
      return { ...retirement };
    },
    page({ before, limit }) {
      const older = liveRows()
        .filter((row) => before === undefined || row.seq < before)
        .sort((left, right) => left.seq - right.seq);
      return { rows: older.slice(-limit), hasOlder: older.length > limit };
    },
    changesAfter(afterSeq, limit) {
      return mergeChanges({
        rows: liveRows().filter((row) => row.updatedSeq > afterSeq),
        retirements: retirements.filter((retirement) => retirement.seq > afterSeq),
        limit,
        headSeq: head,
      });
    },
    close() {},
  };
}

/** Merges row changes and retirements into one page in sequence order. */
export function mergeChanges(input: {
  rows: TimelineRow[];
  retirements: TimelineRetirement[];
  limit: number;
  headSeq: number;
}): TimelineChanges {
  const changes = [
    ...input.rows.map((row) => ({ seq: row.updatedSeq, row })),
    ...input.retirements.map((retirement) => ({ seq: retirement.seq, retirement })),
  ].sort((left, right) => left.seq - right.seq);
  const page = changes.slice(0, input.limit);
  const hasNewer = changes.length > input.limit;
  return {
    rows: page.flatMap((change) => ("row" in change ? [change.row] : [])),
    retirements: page.flatMap((change) => ("retirement" in change ? [change.retirement] : [])),
    headSeq: hasNewer ? page[page.length - 1]!.seq : input.headSeq,
    hasNewer,
  };
}

export type TimelineBackend = SyncBackend<
  { agentId: string },
  TimelineSnapshot,
  TimelineDelta,
  TimelineEvent,
  SyncPageRequest
> & {
  append(id: string, text: string): TimelineRow;
  update(id: string, text: string): TimelineRow;
  retire(fromSeq: number): TimelineRetirement;
};

const DEFAULT_PAGE_SIZE = 100;

/** Serves one stored timeline: tail, `before` and `after` pages, and live rows and rewinds. */
export function createTimelineBackend(store: TimelineStore): TimelineBackend {
  const subscribers = new Set<(frame: SyncLiveFrame<TimelineEvent>) => void>();
  const publish = (seq: number, event: TimelineEvent) => {
    for (const emit of Array.from(subscribers)) emit({ epoch: store.epoch, seq, event });
  };

  return {
    async read(_args, cursor, page) {
      const limit = page?.limit ?? DEFAULT_PAGE_SIZE;
      const meta = { epoch: store.epoch, headSeq: store.headSeq() };
      if (page?.direction === "before") {
        const older = store.page({ before: page.cursor, limit });
        return tailResult(meta, older, undefined);
      }
      if (cursor?.epoch === store.epoch && cursor.afterSeq <= meta.headSeq) {
        const changes = store.changesAfter(cursor.afterSeq, limit);
        return {
          mode: "changes",
          epoch: store.epoch,
          headSeq: changes.headSeq,
          ...(changes.hasNewer ? { hasNewer: true } : {}),
          delta: { rows: changes.rows, retirements: changes.retirements },
        };
      }
      return tailResult(meta, store.page({ limit }), snapshotReason(store.epoch, cursor));
    },
    subscribe(_args, emit) {
      subscribers.add(emit);
      return () => {
        subscribers.delete(emit);
      };
    },
    append(id, text) {
      const row = store.append(id, text);
      publish(row.updatedSeq, { kind: "row", row });
      return row;
    },
    update(id, text) {
      const row = store.update(id, text);
      publish(row.updatedSeq, { kind: "row", row });
      return row;
    },
    retire(fromSeq) {
      const retirement = store.retire(fromSeq);
      publish(retirement.seq, { kind: "retire", fromSeq });
      return retirement;
    },
  };
}

function snapshotReason(
  epoch: string,
  cursor: SyncCursor | undefined,
): "no_cursor" | "epoch_changed" | "cursor_expired" {
  if (!cursor) return "no_cursor";
  return cursor.epoch === epoch ? "cursor_expired" : "epoch_changed";
}

function tailResult(
  meta: { epoch: string; headSeq: number },
  page: { rows: TimelineRow[]; hasOlder: boolean },
  reason: "no_cursor" | "epoch_changed" | "cursor_expired" | undefined,
): SyncReadResult<TimelineSnapshot, TimelineDelta> {
  return {
    mode: "snapshot",
    ...meta,
    ...(reason ? { reason } : {}),
    ...(page.rows[0] ? { startSeq: page.rows[0].seq } : {}),
    hasOlder: page.hasOlder,
    snapshot: { rows: page.rows },
  };
}

export interface TimelineState {
  rows: TimelineRow[];
}

/** How a client folds the test timeline. Shaped like the client's `SyncReducer`. */
export const timelineReducer = {
  applySnapshot: (snapshot: TimelineSnapshot): TimelineState => ({ rows: sortRows(snapshot.rows) }),
  applyDelta: (state: TimelineState, delta: TimelineDelta): TimelineState =>
    upsertRows(retireRows(state, delta.retirements), delta.rows),
  applyLive: (
    state: TimelineState,
    event: TimelineEvent,
    frame: SyncUpdatePayload<TimelineEvent>,
  ): TimelineState =>
    event.kind === "row"
      ? upsertRows(state, [event.row])
      : retireRows(state, [{ fromSeq: event.fromSeq, seq: frame.seq }]),
  applyOlderPage: (state: TimelineState, page: TimelineSnapshot): TimelineState =>
    upsertRows(state, page.rows),
};

function retireRows(state: TimelineState, retirements: TimelineRetirement[]): TimelineState {
  if (retirements.length === 0) return state;
  return {
    rows: state.rows.filter(
      (row) => !retirements.some(({ fromSeq, seq }) => row.seq >= fromSeq && row.seq < seq),
    ),
  };
}

function upsertRows(state: TimelineState, rows: TimelineRow[]): TimelineState {
  if (rows.length === 0) return state;
  const byId = new Map(state.rows.map((row) => [row.id, row]));
  for (const row of rows) {
    const current = byId.get(row.id);
    if (!current || current.updatedSeq < row.updatedSeq) byId.set(row.id, row);
  }
  return { rows: sortRows(Array.from(byId.values())) };
}

function sortRows(rows: TimelineRow[]): TimelineRow[] {
  return [...rows].sort((left, right) => left.seq - right.seq);
}

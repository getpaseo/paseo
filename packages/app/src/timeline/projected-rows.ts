import equal from "fast-deep-equal";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import {
  finalizeActiveThoughts,
  findProviderSwitchInsertionIndex,
  hasUserMessageContent,
  hydrateStreamState,
  isAgentToolCallItem,
  isMatchingPendingProviderSwitch,
  getStreamItemLatestTimestamp,
  mergeAgentToolCallItem,
  streamTimelineItemIdentity,
  upsertUserMessageAcrossStream,
  type StreamItem,
  type TimelinePosition,
  type UserMessageItem,
} from "@/types/stream";

/**
 * Upserts whole page rows into the chat. Every page direction goes through here after coverage
 * gating accepts the page; rows already held are updated in place rather than extended.
 */

export interface TimelineSeqRange {
  startSeq: number;
  endSeq: number;
}

export interface TimelineUnit {
  seq: number;
  seqEnd: number;
  sourceSeqRanges: TimelineSeqRange[];
  event: AgentStreamEventPayload;
  timestamp: Date;
}

type PositionedItem = StreamItem & { timelineCursor: TimelinePosition };

export interface ProjectedRow {
  item: PositionedItem;
  sourceSeqRanges: TimelineSeqRange[];
}

export interface MaterializeTimelineUnitsInput {
  units: readonly TimelineUnit[];
  epoch: string;
  reservedItemIds: ReadonlySet<string>;
  precedingHistory: readonly StreamItem[];
}

export function isPositioned(item: StreamItem): item is PositionedItem {
  return item.timelineCursor !== undefined;
}

export function hydrateTimelineUnits(
  { units, epoch, reservedItemIds, precedingHistory }: MaterializeTimelineUnitsInput,
  { anchored }: { anchored: boolean },
): PositionedItem[] {
  return hydrateStreamState(
    units.map(({ event, timestamp, seq, seqEnd }) => ({
      event,
      timestamp,
      timelineCursor: { epoch, seq: seqEnd, anchorSeq: seq },
      anchored,
    })),
    { source: "canonical", reservedItemIds, precedingHistory },
  ).filter(isPositioned);
}

export function materializeProjectedUnits(input: MaterializeTimelineUnitsInput): ProjectedRow[] {
  const byStart = new Map<number, TimelineUnit[]>();
  const byEnd = new Map<number, TimelineUnit[]>();
  for (const unit of input.units) {
    pushMapList(byStart, unit.seq, unit);
    pushMapList(byEnd, unit.seqEnd, unit);
  }
  return hydrateTimelineUnits(input, { anchored: true }).map((item) => {
    const { seq, anchorSeq } = item.timelineCursor;
    // A compaction joins the unit that starts it and the unit that completes it.
    const ranges: TimelineSeqRange[] = [];
    for (const unit of byStart.get(anchorSeq) ?? []) ranges.push(...unit.sourceSeqRanges);
    for (const unit of byEnd.get(seq) ?? []) {
      if (unit.seq !== anchorSeq) ranges.push(...unit.sourceSeqRanges);
    }
    return { item, sourceSeqRanges: ranges };
  });
}

export interface UpsertProjectedRowsInput {
  tail: StreamItem[];
  head: StreamItem[];
  rows: readonly ProjectedRow[];
  loadedEndSeq: number;
  isLoaded: (anchorSeq: number) => boolean;
}

export interface ReconcileReplacementRowsInput {
  mounted: readonly StreamItem[];
  rows: readonly ProjectedRow[];
  loadedEndSeq: number;
}

interface MountedIndex {
  items: Array<StreamItem | null>;
  initialTailLength: number;
  byAnchor: Map<string, number[]>;
  byIdentity: Map<string, number[]>;
  byTodoId: Map<string, number>;
  loadedTasks: Set<string>;
  switches: number[];
  /** Positioned text/compaction rows sorted by anchorSeq for O(log M) fragment lookup. */
  fragments: Array<{ index: number; epoch: string; seq: number; anchorSeq: number }>;
  tailUserSlots: number[];
  headUserSlots: number[];
}

function buildMountedIndex(tail: readonly StreamItem[], head: readonly StreamItem[]): MountedIndex {
  const items: Array<StreamItem | null> = [...tail, ...head];
  const byAnchor = new Map<string, number[]>();
  const byIdentity = new Map<string, number[]>();
  const byTodoId = new Map<string, number>();
  const loadedTasks = new Set<string>();
  const switches: number[] = [];
  const fragments: MountedIndex["fragments"] = [];
  const tailUserSlots: number[] = [];
  const headUserSlots: number[] = [];
  let fragmentsSorted = true;
  let prevAnchorSeq = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const key = anchorKey(item);
    if (key) pushMapList(byAnchor, key, i);
    const id = streamTimelineItemIdentity(item);
    if (id !== null) pushMapList(byIdentity, id, i);
    if (item.kind === "todo_list") {
      byTodoId.set(item.id, i);
      if (key) loadedTasks.add(key);
    } else if (item.kind === "user_message") {
      (i < tail.length ? tailUserSlots : headUserSlots).push(i);
    } else if (item.kind === "provider_switch") {
      switches.push(i);
    }
    if (isPositioned(item) && (isText(item) || item.kind === "compaction")) {
      const { epoch, seq, anchorSeq } = item.timelineCursor;
      if (anchorSeq < prevAnchorSeq) fragmentsSorted = false;
      prevAnchorSeq = anchorSeq;
      fragments.push({ index: i, epoch, seq, anchorSeq });
    }
  }
  if (!fragmentsSorted) fragments.sort((a, b) => a.anchorSeq - b.anchorSeq);
  return {
    items,
    initialTailLength: tail.length,
    byAnchor,
    byIdentity,
    byTodoId,
    loadedTasks,
    switches,
    fragments,
    tailUserSlots,
    headUserSlots,
  };
}

/**
 * Reconciles a replacement page's non-prompt rows against mounted rows so they keep mounted IDs
 * and newer state; `replaceWithCanonicalStream` owns two-lane prompt matching and retention.
 */
export function reconcileReplacementRows({
  mounted: mountedRows,
  rows: incomingRows,
  loadedEndSeq,
}: ReconcileReplacementRowsInput): StreamItem[] {
  if (mountedRows.length === 0) return incomingRows.map((row) => row.item);
  const mounted = buildMountedIndex(mountedRows, []);
  const relocated: PositionedItem[] = [];
  const isLoaded = () => true;
  return incomingRows.map((row) => {
    if (row.item.kind === "user_message") return row.item;
    return replaceMatchingRow(mounted, relocated, row, { loadedEndSeq, isLoaded }) ?? row.item;
  });
}

export function upsertProjectedRows(input: UpsertProjectedRowsInput) {
  const mounted = buildMountedIndex(input.tail, input.head);
  const toInsert: PositionedItem[] = [];
  const rows: StreamItem[] = [];
  const acknowledged = new Set<string>();
  for (const row of input.rows) {
    const { item } = row;
    if (item.kind === "user_message") {
      const prompt = upsertPrompt(mounted, toInsert, item, input);
      if (prompt?.acknowledged) acknowledged.add(prompt.acknowledged);
      if (prompt) rows.push(prompt.item);
      continue;
    }
    const existing = replaceMatchingRow(mounted, toInsert, row, input);
    rows.push(existing ?? item);
    if (existing || !input.isLoaded(item.timelineCursor.anchorSeq)) continue;
    // The chat derived this update's task rows with more history before it than the page has.
    if (item.kind === "todo_list" && mounted.loadedTasks.has(anchorKey(item)!)) continue;
    toInsert.push(item);
  }
  const { tail: mergedTail, head } = mergeMountedAndInserted(mounted, toInsert, input.loadedEndSeq);
  const tail = finalizeActiveThoughts(mergedTail);
  return {
    tail: hasSameItems(tail, input.tail) ? input.tail : tail,
    head: hasSameItems(head, input.head) ? input.head : head,
    rows,
    acknowledgedClientMessageIds: [...acknowledged],
  };
}

function liveMountedPrompts(mounted: MountedIndex, slots: number[]): UserMessageItem[] {
  const users: UserMessageItem[] = [];
  for (const slot of slots) {
    const item = mounted.items[slot];
    if (item?.kind === "user_message") users.push(item);
  }
  return users;
}

function upsertPrompt(
  mounted: MountedIndex,
  toInsert: PositionedItem[],
  prompt: UserMessageItem & PositionedItem,
  input: UpsertProjectedRowsInput,
): { item: StreamItem; acknowledged?: string } | null {
  if (mounted.tailUserSlots.length > 0 || mounted.headUserSlots.length > 0) {
    const { location } = upsertUserMessageAcrossStream({
      tail: liveMountedPrompts(mounted, mounted.tailUserSlots),
      head: liveMountedPrompts(mounted, mounted.headUserSlots),
      message: prompt,
      insert: "none",
      presentation: "existing",
    });
    if (location) {
      const slots = location.lane === "tail" ? mounted.tailUserSlots : mounted.headUserSlots;
      const slot = slots[location.index];
      if (!writeSlot(mounted.items, slot, location.message, toInsert)) {
        slots.splice(location.index, 1);
      }
      return { item: location.message, acknowledged: location.message.clientMessageId };
    }
  }
  for (const slot of mounted.byAnchor.get(anchorKey(prompt)!) ?? []) {
    const loaded = mounted.items[slot];
    if (loaded?.kind === "user_message") return { item: loaded };
  }
  if (!hasUserMessageContent(prompt)) return null;
  if (input.isLoaded(prompt.timelineCursor.anchorSeq)) toInsert.push(prompt);
  return { item: prompt };
}

function replaceMatchingRow(
  mounted: MountedIndex,
  toInsert: PositionedItem[],
  row: ProjectedRow,
  { loadedEndSeq, isLoaded }: Pick<UpsertProjectedRowsInput, "loadedEndSeq" | "isLoaded">,
): StreamItem | null {
  const matches = findMatchingSlots(mounted, row, loadedEndSeq);
  if (matches.length === 0) return null;
  const firstIndex = matches[0];
  const firstItem = mounted.items[firstIndex]!;
  let newest = firstItem;
  for (let i = 1; i < matches.length; i += 1) {
    const candidate = mounted.items[matches[i]]!;
    if (latestSeq(candidate) > latestSeq(newest)) newest = candidate;
  }
  const merged = mergeRow(firstItem, newest, row.item, isLoaded);
  for (let i = 1; i < matches.length; i += 1) mounted.items[matches[i]] = null;
  writeSlot(mounted.items, firstIndex, merged, toInsert);
  return merged;
}

function collectTodoSlots(
  mounted: MountedIndex,
  item: Extract<StreamItem, { kind: "todo_list" }>,
  key: string,
  slots: Set<number>,
): void {
  const byId = mounted.byTodoId.get(item.id);
  if (byId !== undefined && mounted.items[byId]?.kind === "todo_list") slots.add(byId);
  for (const slot of mounted.byAnchor.get(key) ?? []) {
    const existing = mounted.items[slot];
    if (existing?.kind === "todo_list" && equal(existing.activity, item.activity)) slots.add(slot);
  }
}

function findMatchingSlots(
  mounted: MountedIndex,
  row: ProjectedRow,
  loadedEndSeq: number,
): number[] {
  const { item } = row;
  const slots = new Set<number>();
  const key = anchorKey(item)!;
  if (item.kind === "todo_list") {
    collectTodoSlots(mounted, item, key, slots);
    return slots.size <= 1 ? [...slots] : [...slots].sort((a, b) => a - b);
  }
  const addIfLive = (slot: number) => {
    if (mounted.items[slot]?.kind === item.kind) slots.add(slot);
  };
  for (const slot of mounted.byAnchor.get(key) ?? []) addIfLive(slot);
  if ((isText(item) || item.kind === "compaction") && mounted.fragments.length > 0) {
    collectFragmentSlots(mounted, row, addIfLive);
  }
  const identity = streamTimelineItemIdentity(item);
  if (identity !== null) {
    for (const slot of mounted.byIdentity.get(identity) ?? []) addIfLive(slot);
  }
  if (item.kind === "provider_switch" && item.timelineCursor.anchorSeq > loadedEndSeq) {
    for (const slot of mounted.switches) {
      const existing = mounted.items[slot];
      if (existing && isMatchingPendingProviderSwitch(existing, item)) slots.add(slot);
    }
  }
  return slots.size <= 1 ? [...slots] : [...slots].sort((a, b) => a - b);
}

function collectFragmentSlots(
  mounted: MountedIndex,
  { item, sourceSeqRanges }: ProjectedRow,
  addIfLive: (slot: number) => void,
): void {
  let maxEnd = Number.NEGATIVE_INFINITY;
  for (const r of sourceSeqRanges) if (r.endSeq > maxEnd) maxEnd = r.endSeq;
  const { epoch, anchorSeq } = item.timelineCursor;
  // Binary search for first fragment with anchorSeq > item.anchorSeq.
  const { fragments } = mounted;
  let lo = 0;
  let hi = fragments.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (fragments[mid].anchorSeq <= anchorSeq) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < fragments.length && fragments[i].anchorSeq <= maxEnd; i += 1) {
    const frag = fragments[i];
    if (
      frag.epoch === epoch &&
      sourceSeqRanges.some((r) => r.startSeq <= frag.seq && frag.seq <= r.endSeq)
    ) {
      addIfLive(frag.index);
    }
  }
}

/** Returns true if updated in place, false if cleared and queued for relocated insertion. */
function writeSlot(
  items: Array<StreamItem | null>,
  index: number,
  next: StreamItem,
  toInsert: PositionedItem[],
): boolean {
  const previous = items[index];
  if (!isPositioned(next) || (previous && anchorKey(previous) === anchorKey(next))) {
    items[index] = next;
    return true;
  }
  items[index] = null;
  toInsert.push(next);
  return false;
}

function ensureSortedByAnchor(items: PositionedItem[]): void {
  for (let i = 1; i < items.length; i += 1) {
    if (items[i].timelineCursor.anchorSeq < items[i - 1].timelineCursor.anchorSeq) {
      items.sort((a, b) => a.timelineCursor.anchorSeq - b.timelineCursor.anchorSeq);
      return;
    }
  }
}

/** Merges surviving mounted items and newly placed rows in one O(M + K) pass. */
function mergeMountedAndInserted(
  mounted: MountedIndex,
  toInsert: PositionedItem[],
  loadedEndSeq: number,
): { tail: StreamItem[]; head: StreamItem[] } {
  const { items, initialTailLength } = mounted;
  if (toInsert.length === 0) {
    const tail = items
      .slice(0, initialTailLength)
      .filter((item): item is StreamItem => item !== null);
    const head = items.slice(initialTailLength).filter((item): item is StreamItem => item !== null);
    return { tail, head };
  }
  ensureSortedByAnchor(toInsert);
  const epoch = toInsert[0].timelineCursor.epoch;
  const lastEpochSlot = items.findLastIndex((item) => item?.timelineCursor?.epoch === epoch);

  const out: StreamItem[] = [];
  let tailLength = 0;
  let ins = 0;
  const emitInserted = (item: PositionedItem) => {
    out.push(item);
    // Whatever precedes a history row is history too, so live rows before it settle into the tail.
    tailLength = out.length;
  };
  const flushWithinLoadedEnd = () => {
    while (ins < toInsert.length && toInsert[ins].timelineCursor.anchorSeq <= loadedEndSeq) {
      emitInserted(toInsert[ins]);
      ins += 1;
    }
  };

  if (lastEpochSlot < 0) flushWithinLoadedEnd();
  for (let i = 0; i < items.length; i += 1) {
    const existing = items[i];
    if (!existing) continue;
    const cur = existing.timelineCursor;
    if (cur?.epoch === epoch) {
      while (ins < toInsert.length && toInsert[ins].timelineCursor.anchorSeq < cur.anchorSeq) {
        emitInserted(toInsert[ins]);
        ins += 1;
      }
    }
    out.push(existing);
    if (i < initialTailLength) tailLength = out.length;
    if (i === lastEpochSlot) flushWithinLoadedEnd();
  }
  while (ins < toInsert.length) {
    const item = toInsert[ins];
    ins += 1;
    if (item.kind === "provider_switch") {
      const at = findProviderSwitchInsertionIndex(out);
      out.splice(at, 0, item);
      tailLength = Math.max(tailLength, at) + 1;
    } else {
      emitInserted(item);
    }
  }
  return { tail: out.slice(0, tailLength), head: out.slice(tailLength) };
}

function mergeRow(
  mounted: StreamItem,
  newest: StreamItem,
  incoming: PositionedItem,
  isLoaded: (anchorSeq: number) => boolean,
): StreamItem {
  const current = newest.timelineCursor;
  const next = incoming.timelineCursor;
  if (current?.epoch !== next.epoch) return adoptMountedRow(mounted, incoming, next);

  const startsEarlier = next.anchorSeq < current.anchorSeq && isLoaded(next.anchorSeq);
  const anchorSeq = startsEarlier ? next.anchorSeq : current.anchorSeq;
  const existingSeq = latestSeq(newest);
  // Live text built from deltas can miss some; the page's text at the same seq is complete.
  const incomingWins =
    next.seq !== existingSeq
      ? next.seq > existingSeq
      : isText(newest) && isText(incoming) && newest.text !== incoming.text;
  if (!incomingWins && !startsEarlier && newest === mounted) return mounted;
  const [base, overlay] = incomingWins ? [newest, incoming] : [incoming, newest];
  const complete =
    isAgentToolCallItem(base) && isAgentToolCallItem(overlay)
      ? mergeAgentToolCallItem(base, overlay.payload.data, getStreamItemLatestTimestamp(overlay))
      : overlay;
  return adoptMountedRow(mounted, complete, { ...(incomingWins ? next : current), anchorSeq });
}

function adoptMountedRow(
  mounted: StreamItem,
  row: StreamItem,
  timelineCursor: TimelinePosition,
): StreamItem {
  const turnId = row.turnId ?? mounted.turnId;
  const turnMetrics = row.turnMetrics ?? (mounted.turnId === turnId && mounted.turnMetrics);
  const adopted: StreamItem = {
    ...row,
    id: mounted.id,
    timelineCursor,
    ...(turnId ? { turnId } : {}),
    ...(turnMetrics ? { turnMetrics } : {}),
  };
  if (adopted.kind === "thought" && mounted.kind === "thought") adopted.status = mounted.status;
  if (adopted.kind === "assistant_message" && mounted.kind === "assistant_message") {
    adopted.messageId ??= mounted.messageId;
  }
  return adopted;
}

function pushMapList<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

const isText = (
  item: StreamItem,
): item is Extract<StreamItem, { kind: "assistant_message" | "thought" }> =>
  item.kind === "assistant_message" || item.kind === "thought";
const latestSeq = (item: StreamItem) => item.timelineCursor?.seq ?? Number.NEGATIVE_INFINITY;
const anchorKey = ({ timelineCursor }: StreamItem) =>
  timelineCursor ? `${timelineCursor.epoch}:${timelineCursor.anchorSeq}` : null;
const hasSameItems = (left: readonly StreamItem[], right: readonly StreamItem[]) =>
  left.length === right.length && left.every((item, index) => item === right[index]);

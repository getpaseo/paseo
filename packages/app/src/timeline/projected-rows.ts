import equal from "fast-deep-equal";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import {
  finalizeActiveThoughts,
  hydrateStreamState,
  isAgentToolCallItem,
  isMatchingPendingProviderSwitch,
  isUnreconciledLocalUserMessage,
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
  preceding: readonly StreamItem[];
}

export function isPositioned(item: StreamItem): item is PositionedItem {
  return item.timelineCursor !== undefined;
}

export function hydrateTimelineUnits(
  { units, epoch, reservedItemIds, preceding }: MaterializeTimelineUnitsInput,
  { anchored }: { anchored: boolean },
): PositionedItem[] {
  const hydrated = hydrateStreamState(
    units.map(({ event, timestamp, seq, seqEnd }) => ({
      event,
      timestamp,
      timelineCursor: { epoch, seq: seqEnd, anchorSeq: seq },
      anchored,
    })),
    { source: "canonical", reservedItemIds, preceding },
  );
  return hydrated.filter(isPositioned).filter((item) => !preceding.includes(item));
}

export function materializeProjectedUnits(input: MaterializeTimelineUnitsInput): ProjectedRow[] {
  return hydrateTimelineUnits(input, { anchored: true }).map((item) => {
    const { seq, anchorSeq } = item.timelineCursor;
    // A compaction joins the unit that starts it and the unit that completes it.
    const sourceSeqRanges = input.units
      .filter((unit) => unit.seq === anchorSeq || unit.seqEnd === seq)
      .flatMap((unit) => unit.sourceSeqRanges);
    return { item, sourceSeqRanges };
  });
}

export interface UpsertProjectedRowsInput {
  tail: StreamItem[];
  head: StreamItem[];
  rows: readonly ProjectedRow[];
  loadedEndSeq: number;
  isLoaded: (anchorSeq: number) => boolean;
}

interface Lanes {
  items: StreamItem[];
  tailLength: number;
}

export function upsertProjectedRows(input: UpsertProjectedRowsInput) {
  const lanes: Lanes = { items: [...input.tail, ...input.head], tailLength: input.tail.length };
  const loadedTasks = new Set(
    lanes.items.filter((item) => item.kind === "todo_list").map(anchorKey),
  );
  const rows: StreamItem[] = [];
  const acknowledged = new Set<string>();
  for (const row of input.rows) {
    const { item } = row;
    if (item.kind === "user_message") {
      const prompt = upsertPrompt(lanes, item, input);
      if (prompt?.acknowledged) acknowledged.add(prompt.acknowledged);
      if (prompt) rows.push(prompt.item);
      continue;
    }
    const existing = replaceMatchingRow(lanes, row, input);
    rows.push(existing ?? item);
    if (existing || !input.isLoaded(item.timelineCursor.anchorSeq)) continue;
    // The chat derived this update's task rows with more history before it than the page has.
    if (item.kind === "todo_list" && loadedTasks.has(anchorKey(item))) continue;
    placeRow(lanes, item, input.loadedEndSeq);
  }

  const tail = finalizeActiveThoughts(lanes.items.slice(0, lanes.tailLength));
  const head = lanes.items.slice(lanes.tailLength);
  return {
    tail: hasSameItems(tail, input.tail) ? input.tail : tail,
    head: hasSameItems(head, input.head) ? input.head : head,
    rows,
    acknowledgedClientMessageIds: [...acknowledged],
  };
}

function upsertPrompt(
  lanes: Lanes,
  prompt: UserMessageItem & PositionedItem,
  input: UpsertProjectedRowsInput,
): { item: StreamItem; acknowledged?: string } | null {
  const { location } = upsertUserMessageAcrossStream({
    tail: lanes.items.slice(0, lanes.tailLength),
    head: lanes.items.slice(lanes.tailLength),
    message: prompt,
    insert: "none",
    presentation: "existing",
  });
  if (location) {
    const index = location.lane === "tail" ? location.index : lanes.tailLength + location.index;
    writeRow(lanes, index, location.message, input.loadedEndSeq);
    return { item: location.message, acknowledged: location.message.clientMessageId };
  }
  const loaded = lanes.items.find(
    (item) => item.kind === "user_message" && anchorKey(item) === anchorKey(prompt),
  );
  if (loaded) return { item: loaded };
  if (!prompt.text && !prompt.images?.length) {
    return prompt.clientMessageId ? { item: prompt } : null;
  }
  if (input.isLoaded(prompt.timelineCursor.anchorSeq)) placeRow(lanes, prompt, input.loadedEndSeq);
  return { item: prompt };
}

function replaceMatchingRow(
  lanes: Lanes,
  row: ProjectedRow,
  { loadedEndSeq, isLoaded }: UpsertProjectedRowsInput,
): StreamItem | null {
  const matches = [...lanes.items.entries()].filter(([, existing]) =>
    isSameRow(existing, row, loadedEndSeq),
  );
  if (matches.length === 0) return null;
  const [index, mounted] = matches[0];
  const newest = matches.reduce((a, b) => (latestSeq(b[1]) > latestSeq(a[1]) ? b : a))[1];
  const merged = mergeRow(mounted, newest, row.item, isLoaded);
  for (const [dup] of matches.slice(1).toReversed()) {
    lanes.items.splice(dup, 1);
    if (dup < lanes.tailLength) lanes.tailLength -= 1;
  }
  writeRow(lanes, index, merged, loadedEndSeq);
  return merged;
}

function isSameRow(existing: StreamItem, row: ProjectedRow, loadedEndSeq: number): boolean {
  const { item } = row;
  if (existing.kind !== item.kind) return false;
  if (item.kind === "todo_list" && existing.kind === "todo_list") {
    // One update can add several task rows, so its position alone does not tell them apart.
    return (
      existing.id === item.id ||
      (anchorKey(existing) === anchorKey(item) && equal(existing.activity, item.activity))
    );
  }
  if (isPositioned(existing)) {
    const { epoch, seq, anchorSeq } = existing.timelineCursor;
    const isFragment =
      (isText(item) || item.kind === "compaction") &&
      epoch === item.timelineCursor.epoch &&
      anchorSeq > item.timelineCursor.anchorSeq &&
      row.sourceSeqRanges.some((r) => r.startSeq <= seq && seq <= r.endSeq);
    if (anchorKey(existing) === anchorKey(item) || isFragment) return true;
  }
  const identity = streamTimelineItemIdentity(item);
  if (identity !== null) return streamTimelineItemIdentity(existing) === identity;
  return (
    item.kind === "provider_switch" &&
    item.timelineCursor.anchorSeq > loadedEndSeq &&
    isMatchingPendingProviderSwitch(existing, item)
  );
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
      ? mergeAgentToolCallItem(base, overlay.payload.data, overlay.timestamp)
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

function writeRow(lanes: Lanes, index: number, next: StreamItem, loadedEndSeq: number): void {
  const previous = lanes.items[index];
  if (!isPositioned(next) || (previous && anchorKey(previous) === anchorKey(next))) {
    lanes.items[index] = next;
    return;
  }
  lanes.items.splice(index, 1);
  if (index < lanes.tailLength) lanes.tailLength -= 1;
  placeRow(lanes, next, loadedEndSeq);
}

function placeRow(lanes: Lanes, item: PositionedItem, loadedEndSeq: number): void {
  const { epoch, anchorSeq } = item.timelineCursor;
  const { items } = lanes;
  let index = items.findIndex(
    ({ timelineCursor: c }) => c?.epoch === epoch && c.anchorSeq > anchorSeq,
  );
  if (index < 0 && anchorSeq <= loadedEndSeq) {
    index = items.findLastIndex(({ timelineCursor: c }) => c?.epoch === epoch) + 1;
  }
  if (index < 0) {
    index = items.length;
    // The prompt that asked for the switch is shown before the host records either.
    while (item.kind === "provider_switch" && index > 0) {
      const prev = items[index - 1];
      if (prev.kind !== "user_message" || !isUnreconciledLocalUserMessage(prev)) break;
      index -= 1;
    }
  }
  lanes.items.splice(index, 0, item);
  // Whatever precedes a history row is history too, so live rows before it settle into the tail.
  lanes.tailLength = Math.max(lanes.tailLength, index) + 1;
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

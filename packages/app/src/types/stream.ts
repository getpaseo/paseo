import type { AgentMessage } from "@getpaseo/protocol/agent-message";
import type {
  AgentMetric,
  AgentProvider,
  AgentTimelineItem,
  JsonValue,
  ProviderSwitchContextSummary,
  ToolCallDetail,
  ToolCallImage,
  UploadedImage,
  UserMessageAuthor,
  McpToolIdentity,
} from "@getpaseo/protocol/agent-types";
import { timelineItemIdentity } from "@getpaseo/protocol/timeline-identity";
import { continuesAssistantReply } from "@getpaseo/protocol/timeline-turn";
import type { AgentAttachment, AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import type { AttachmentMetadata } from "@/attachments/types";
import type { OverviewSummary } from "@/tool-calls/detail-level/overview/model";
import { stampCompletedTurnMetrics } from "@/timeline/turn-metrics";
import { extractTaskEntriesFromToolCall } from "../utils/tool-call-parsers";

/**
 * Simple hash function for deterministic ID generation
 */

function simpleHash(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i += 1) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash |= 0; // Convert to 32bit integer
  }
  return Math.abs(hash).toString(36);
}

/**
 * Generate a simple unique ID (timestamp + random)
 */
export function generateMessageId(): string {
  return `msg_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
}

function createTimelineId(prefix: string, text: string, timestamp: Date): string {
  return `${prefix}_${timestamp.getTime()}_${simpleHash(text)}`;
}

function createUniqueTimelineId(
  state: StreamItem[],
  prefix: string,
  text: string,
  timestamp: Date,
): string {
  const base = createTimelineId(prefix, text, timestamp);
  // We only ever append new timeline items, and we incorporate the current
  // length as a monotonic suffix, so uniqueness is guaranteed without an O(n)
  // collision scan (important for large hydration snapshots).
  const suffixSeed = state.length;
  return `${base}_${suffixSeed.toString(36)}`;
}

/** Rows can start with the same text in the same millisecond; the start the daemon named differs. */
function createTextRowId(
  state: StreamItem[],
  prefix: "assistant" | "thought",
  text: string,
  timestamp: Date,
  position: StreamEventPosition,
): string {
  if (!position.anchored) return createUniqueTimelineId(state, prefix, text, timestamp);
  const { epoch, anchorSeq } = position.timelineCursor;
  return `${prefix}_${epoch}_${anchorSeq}`;
}

function createAssistantItemId(
  state: StreamItem[],
  messageId: string | undefined,
  text: string,
  timestamp: Date,
  options: StreamUpdateOptions,
  hydratedIds?: ReadonlySet<string>,
): string {
  const { reservedItemIds } = options;
  if (!messageId) {
    return createTextRowId(state, "assistant", text, timestamp, options);
  }

  const isOccupied = (id: string) =>
    reservedItemIds?.has(id) === true ||
    (hydratedIds?.has(id) ?? state.some((item) => item.id === id));
  if (!isOccupied(messageId)) {
    return messageId;
  }

  const segmentId = `${messageId}:segment:${timestamp.getTime().toString(36)}`;
  if (!isOccupied(segmentId)) {
    return segmentId;
  }

  let suffix = 1;
  while (isOccupied(`${segmentId}:${suffix.toString(36)}`)) {
    suffix += 1;
  }
  return `${segmentId}:${suffix.toString(36)}`;
}

export type StreamItem = { turnMetrics?: AgentMetric[] } & (
  | UserMessageItem
  | AssistantMessageItem
  | ThoughtItem
  | ToolCallItem
  | TodoListItem
  | NotificationItem
  | CompactionItem
  | ProviderSwitchItem
  | PluginTimelineStreamItem
  | TurnSummaryItem
);

export interface ProviderSwitchItem {
  kind: "provider_switch";
  id: string;
  /** Present only while optimistically shown for an in-flight provider switch submission. */
  pendingClientMessageId?: string;
  timelineCursor?: TimelinePosition;
  turnId?: string;
  timestamp: Date;
  fromProvider: AgentProvider;
  toProvider: AgentProvider;
  fromModel?: string | null;
  toModel?: string | null;
  fromSessionId?: string | null;
  toSessionId?: string | null;
  context?: ProviderSwitchContextSummary;
}

export function createPendingProviderSwitchItem(params: {
  clientMessageId: string;
  fromProvider: AgentProvider;
  toProvider: AgentProvider;
  fromModel?: string | null;
  toModel?: string | null;
  timestamp: Date;
}): ProviderSwitchItem {
  return {
    kind: "provider_switch",
    id: `provider_switch:pending:${params.clientMessageId}`,
    pendingClientMessageId: params.clientMessageId,
    timestamp: params.timestamp,
    fromProvider: params.fromProvider,
    toProvider: params.toProvider,
    ...(params.fromModel !== undefined ? { fromModel: params.fromModel } : {}),
    ...(params.toModel !== undefined ? { toModel: params.toModel } : {}),
  };
}

export interface DaemonUploadedImageAttachment extends UploadedImage {
  storageType: "daemon-upload";
}

export type UserMessageImageAttachment = AttachmentMetadata | DaemonUploadedImageAttachment;

export function toDaemonUploadedImageAttachments(
  images: readonly UploadedImage[] | undefined,
): DaemonUploadedImageAttachment[] | undefined {
  if (!images || images.length === 0) {
    return undefined;
  }
  return images.map((image) => ({
    ...image,
    storageType: "daemon-upload" as const,
  }));
}

/** Who wrote a prompt as the screen names them: its stamp, or the account's profile as it is now. */
export interface ResolvedAuthor {
  accountId: string;
  label: string;
  avatarRevision: string | null;
}

export interface UserMessageItem {
  /** Attribution added by presentation for received agent messages. */
  sender?: AgentMessage["sender"];
  kind: "user_message";
  id: string;
  clientMessageId?: string;
  messageId?: string;
  turnId?: string;
  timelineCursor?: TimelinePosition;
  text: string;
  timestamp: Date;
  images?: UserMessageImageAttachment[];
  attachments?: AgentAttachment[];
  /** The account that sent the prompt, as the host stamped it. Absent without accounts. */
  author?: UserMessageAuthor;
}

export interface UserMessageInput {
  id?: string;
  clientMessageId?: string;
  messageId?: string;
  turnId?: string;
  timelineCursor?: TimelinePosition;
  text: string;
  timestamp: Date;
  images?: UserMessageImageAttachment[];
  attachments?: AgentAttachment[];
  author?: UserMessageAuthor;
}

export function createUserMessage(input: UserMessageInput): UserMessageItem {
  const id = input.id ?? input.clientMessageId ?? input.messageId;
  if (!id) {
    throw new Error("User message identity is required");
  }
  return {
    kind: "user_message",
    id,
    ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}),
    ...(input.messageId ? { messageId: input.messageId } : {}),
    ...(input.turnId ? { turnId: input.turnId } : {}),
    ...(input.timelineCursor ? { timelineCursor: input.timelineCursor } : {}),
    text: input.text,
    timestamp: input.timestamp,
    ...(input.images && input.images.length > 0 ? { images: input.images } : {}),
    ...(input.attachments && input.attachments.length > 0
      ? { attachments: input.attachments }
      : {}),
    ...(input.author ? { author: input.author } : {}),
  };
}

export function isUnreconciledLocalUserMessage(message: UserMessageItem): boolean {
  return (
    message.clientMessageId !== undefined &&
    message.messageId === undefined &&
    message.timelineCursor === undefined
  );
}

/** Shown ahead of the daemon: a sent prompt, or the provider switch that goes with it. */
export function isAwaitingDaemonRow(item: StreamItem): boolean {
  if (item.kind === "user_message") return isUnreconciledLocalUserMessage(item);
  return (
    item.kind === "provider_switch" &&
    item.pendingClientMessageId !== undefined &&
    item.timelineCursor === undefined
  );
}

export function appendSubmittedUserMessage(input: {
  tail: StreamItem[];
  head: StreamItem[];
  message: UserMessageItem;
  providerSwitch?: ProviderSwitchItem;
}): { tail: StreamItem[]; head: StreamItem[] } {
  const clientMessageId = input.message.clientMessageId;
  if (!clientMessageId) {
    throw new Error("Submitted user message requires client identity");
  }
  const alreadyExists = [...input.tail, ...input.head].some(
    (item) => item.kind === "user_message" && item.clientMessageId === clientMessageId,
  );
  if (alreadyExists) {
    throw new Error(`Submitted user message already exists: ${clientMessageId}`);
  }
  const appended: StreamItem[] = input.providerSwitch
    ? [input.providerSwitch, input.message]
    : [input.message];
  return input.head.length > 0
    ? { tail: input.tail, head: [...input.head, ...appended] }
    : { tail: [...input.tail, ...appended], head: input.head };
}

export function removeSubmittedUserMessage(input: {
  tail: StreamItem[];
  head: StreamItem[];
  clientMessageId: string;
}): { tail: StreamItem[]; head: StreamItem[] } {
  const remove = (items: StreamItem[]) => {
    const next = items.filter((item) => {
      if (
        item.kind === "provider_switch" &&
        item.pendingClientMessageId === input.clientMessageId &&
        item.timelineCursor === undefined
      ) {
        return false;
      }
      return (
        item.kind !== "user_message" ||
        item.clientMessageId !== input.clientMessageId ||
        !isUnreconciledLocalUserMessage(item)
      );
    });
    return next.length === items.length ? items : next;
  };
  return { tail: remove(input.tail), head: remove(input.head) };
}

// COMPAT(userMessageClientId): added in v0.2.0, remove after 2027-01-20 once the
// supported daemon floor emits clientMessageId on submitted user messages. Until then a
// locally submitted row (clientMessageId, no messageId) and its canonical twin from an
// old daemon (messageId, no clientMessageId) share no identifier, so canonical ingestion
// may match an explicit local candidate by the id supplied over the wire or by text.
function matchesLegacyCanonicalUserMessage(
  submitted: UserMessageItem,
  canonical: UserMessageItem,
): boolean {
  if (submitted.clientMessageId === undefined || submitted.messageId !== undefined) return false;
  if (canonical.messageId === undefined) return false;
  return canonical.messageId === submitted.clientMessageId || canonical.text === submitted.text;
}

type UserMessageMatchPolicy = "canonical-incoming" | "handoff";

function matchesUserMessage(
  existing: UserMessageItem,
  incoming: UserMessageItem,
  policy: UserMessageMatchPolicy,
): boolean {
  if (existing.clientMessageId && incoming.clientMessageId) {
    return existing.clientMessageId === incoming.clientMessageId;
  }
  if (existing.messageId && incoming.messageId) {
    return existing.messageId === incoming.messageId;
  }
  if (matchesLegacyCanonicalUserMessage(existing, incoming)) return true;
  return policy === "handoff" && matchesLegacyCanonicalUserMessage(incoming, existing);
}

export function upsertUserMessage(
  items: StreamItem[],
  incoming: UserMessageItem,
  insertAt = items.length,
): StreamItem[] {
  return produceUserMessage(items, incoming, insertAt, "existing").items;
}

type UserMessagePresentationPolicy = "existing" | "incoming";

interface UserMessageProductionResult {
  items: StreamItem[];
  index: number;
  message: UserMessageItem;
  matched: boolean;
}

function areUserMessagesEqual(existing: UserMessageItem, merged: UserMessageItem): boolean {
  return (
    existing.id === merged.id &&
    existing.clientMessageId === merged.clientMessageId &&
    existing.messageId === merged.messageId &&
    existing.turnId === merged.turnId &&
    existing.timelineCursor === merged.timelineCursor &&
    existing.text === merged.text &&
    existing.timestamp === merged.timestamp &&
    existing.images === merged.images &&
    existing.attachments === merged.attachments &&
    existing.author === merged.author
  );
}

function produceUserMessage(
  items: StreamItem[],
  incoming: UserMessageItem,
  insertAt: number | null,
  presentationPolicy: UserMessagePresentationPolicy,
  matchPolicy: UserMessageMatchPolicy = "canonical-incoming",
): UserMessageProductionResult {
  const index = items.findIndex(
    (item) => item.kind === "user_message" && matchesUserMessage(item, incoming, matchPolicy),
  );
  if (index < 0) {
    if (insertAt === null) {
      return { items, index: -1, message: incoming, matched: false };
    }
    return {
      items:
        insertAt === items.length
          ? [...items, incoming]
          : [...items.slice(0, insertAt), incoming, ...items.slice(insertAt)],
      index: insertAt,
      message: incoming,
      matched: false,
    };
  }

  const existing = items[index];
  if (!existing || existing.kind !== "user_message") {
    throw new Error("User message upsert matched a non-user row");
  }
  const merged = mergeUserMessage(existing, incoming, presentationPolicy);
  if (areUserMessagesEqual(existing, merged)) {
    return { items, index, message: existing, matched: true };
  }
  const next = [...items];
  next[index] = merged;
  return { items: next, index, message: merged, matched: true };
}

function mergeUserMessage(
  existing: UserMessageItem,
  incoming: UserMessageItem,
  presentationPolicy: UserMessagePresentationPolicy,
): UserMessageItem {
  const presentation = presentationPolicy === "incoming" ? incoming : existing;
  const fallback = presentationPolicy === "incoming" ? existing : incoming;
  return createUserMessage({
    ...presentation,
    images: presentation.images ?? fallback.images,
    author: presentation.author ?? fallback.author,
    clientMessageId: incoming.clientMessageId ?? existing.clientMessageId,
    messageId: incoming.messageId ?? existing.messageId,
    turnId: incoming.turnId ?? existing.turnId,
    ...advanceTimelinePosition(existing.timelineCursor, incoming.timelineCursor),
  });
}

export interface UserMessageStreamUpsertInput {
  tail: StreamItem[];
  head: StreamItem[];
  message: UserMessageItem;
  insert: "tail" | "head" | "prepend-tail" | "none";
  presentation: UserMessagePresentationPolicy;
  matchPolicy?: UserMessageMatchPolicy;
}

export interface UserMessageStreamUpsertResult extends ApplyStreamEventResult {
  location: {
    lane: "tail" | "head";
    index: number;
    message: UserMessageItem;
    matched: boolean;
  } | null;
}

export function upsertUserMessageAcrossStream(
  input: UserMessageStreamUpsertInput,
): UserMessageStreamUpsertResult {
  const tailResult = produceUserMessage(
    input.tail,
    input.message,
    null,
    input.presentation,
    input.matchPolicy,
  );
  if (tailResult.matched) {
    return {
      tail: tailResult.items,
      head: input.head,
      changedTail: tailResult.items !== input.tail,
      changedHead: false,
      location: {
        lane: "tail",
        index: tailResult.index,
        message: tailResult.message,
        matched: true,
      },
    };
  }
  const headResult = produceUserMessage(
    input.head,
    input.message,
    null,
    input.presentation,
    input.matchPolicy,
  );
  if (headResult.matched) {
    return {
      tail: input.tail,
      head: headResult.items,
      changedTail: false,
      changedHead: headResult.items !== input.head,
      location: {
        lane: "head",
        index: headResult.index,
        message: headResult.message,
        matched: true,
      },
    };
  }
  if (input.insert === "none") {
    return {
      tail: input.tail,
      head: input.head,
      changedTail: false,
      changedHead: false,
      location: null,
    };
  }
  if (input.insert === "head") {
    const inserted = produceUserMessage(
      input.head,
      input.message,
      input.head.length,
      input.presentation,
      input.matchPolicy,
    );
    return {
      tail: input.tail,
      head: inserted.items,
      changedTail: false,
      changedHead: true,
      location: {
        lane: "head",
        index: inserted.index,
        message: inserted.message,
        matched: false,
      },
    };
  }
  const inserted = produceUserMessage(
    input.tail,
    input.message,
    input.insert === "prepend-tail" ? 0 : input.tail.length,
    input.presentation,
    input.matchPolicy,
  );
  return {
    tail: inserted.items,
    head: input.head,
    changedTail: true,
    changedHead: false,
    location: {
      lane: "tail",
      index: inserted.index,
      message: inserted.message,
      matched: false,
    },
  };
}

function indexTailPrompt(index: Map<string, number[]>, key: string, position: number): void {
  const positions = index.get(key);
  if (positions) positions.push(position);
  else index.set(key, [position]);
}

export interface CanonicalUserMessageIndex {
  readonly removedCount: number;
  take(
    incoming: UserMessageItem,
    presentation?: UserMessagePresentationPolicy,
  ): { index: number; message: UserMessageItem } | null;
  compact<T extends StreamItem>(items: T[]): T[];
}

export function createCanonicalUserMessageIndex(
  items: readonly StreamItem[],
): CanonicalUserMessageIndex {
  let hasAny = false;
  let hasEmptyClientIdLegacy = false;
  let byClientId: Map<string, number[]> | undefined;
  let byMessageId: Map<string, number[]> | undefined;
  let noClientByMessageId: Map<string, number[]> | undefined;
  let legacyByClientId: Map<string, number[]> | undefined;
  let legacyByText: Map<string, number[]> | undefined;

  // Index from right to left so the lowest unconsumed index is always at the end.
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!item || item.kind !== "user_message") continue;
    hasAny = true;
    if (item.clientMessageId) {
      byClientId ??= new Map();
      indexTailPrompt(byClientId, item.clientMessageId, i);
    }
    if (item.messageId) {
      byMessageId ??= new Map();
      indexTailPrompt(byMessageId, item.messageId, i);
      if (!item.clientMessageId) {
        noClientByMessageId ??= new Map();
        indexTailPrompt(noClientByMessageId, item.messageId, i);
      }
    } else if (item.clientMessageId !== undefined && item.messageId === undefined) {
      if (item.clientMessageId === "") {
        hasEmptyClientIdLegacy = true;
      }
      legacyByClientId ??= new Map();
      legacyByText ??= new Map();
      indexTailPrompt(legacyByClientId, item.clientMessageId, i);
      indexTailPrompt(legacyByText, item.text, i);
    }
  }

  let removed: Uint8Array | null = null;
  let removedCount = 0;

  const firstAvailable = (positions: number[] | undefined): number => {
    if (!positions) return Infinity;
    for (let cursor = positions.length - 1; cursor >= 0; cursor -= 1) {
      const position = positions[cursor]!;
      if (!removed || removed[position] === 0) {
        return position;
      }
      positions.pop();
    }
    return Infinity;
  };

  const scanFallbackPosition = (incoming: UserMessageItem): number => {
    for (let i = 0; i < items.length; i += 1) {
      if (removed && removed[i] === 1) continue;
      const candidate = items[i];
      if (
        candidate &&
        candidate.kind === "user_message" &&
        matchesUserMessage(candidate, incoming, "canonical-incoming")
      ) {
        return i;
      }
    }
    return Infinity;
  };

  const findMatchPosition = (incoming: UserMessageItem): number => {
    if (incoming.clientMessageId) {
      if (hasEmptyClientIdLegacy && incoming.messageId !== undefined) {
        return scanFallbackPosition(incoming);
      }
      let position = firstAvailable(byClientId?.get(incoming.clientMessageId));
      if (incoming.messageId) {
        const candidate = firstAvailable(noClientByMessageId?.get(incoming.messageId));
        if (candidate < position) position = candidate;
      }
      return position;
    }

    let position = incoming.messageId
      ? firstAvailable(byMessageId?.get(incoming.messageId))
      : Infinity;
    if (incoming.messageId !== undefined) {
      const legacyIdPos = firstAvailable(legacyByClientId?.get(incoming.messageId));
      if (legacyIdPos < position) position = legacyIdPos;
      const legacyTextPos = firstAvailable(legacyByText?.get(incoming.text));
      if (legacyTextPos < position) position = legacyTextPos;
    }
    return position;
  };

  return {
    get removedCount() {
      return removedCount;
    },
    take(incoming, presentation = "existing") {
      if (!hasAny) return null;
      const position = findMatchPosition(incoming);
      if (position === Infinity) return null;
      const existing = items[position];
      if (!existing || existing.kind !== "user_message") {
        throw new Error("User message upsert matched a non-user row");
      }
      if (!removed) {
        removed = new Uint8Array(items.length);
      }
      removed[position] = 1;
      removedCount += 1;
      const merged = mergeUserMessage(existing, incoming, presentation);
      return {
        index: position,
        message: areUserMessagesEqual(existing, merged) ? existing : merged,
      };
    },
    compact<T extends StreamItem>(currentItems: T[]): T[] {
      if (removedCount === 0 || !removed) {
        return currentItems;
      }
      const next: T[] = [];
      for (let i = 0; i < currentItems.length; i += 1) {
        if (removed[i] === 0) {
          next.push(currentItems[i]!);
        }
      }
      return next;
    },
  };
}

function isCanonicalRow(item: StreamItem): boolean {
  return item.kind !== "user_message" || !isUnreconciledLocalUserMessage(item);
}

function isOvertakenByLaterCanonicalWork(items: readonly StreamItem[], index: number): boolean {
  if (index >= items.length - 1) return false;
  const previous = index > 0 ? items[index - 1] : undefined;
  for (let i = index + 1; i < items.length; i += 1) {
    const after = items[i];
    if (!isCanonicalRow(after)) continue;
    if (!previous) return true;
    if (after.kind === "user_message") return true;
    if (previous.turnId && after.turnId && after.turnId !== previous.turnId) return true;
  }
  return false;
}

function reconcileLiveUserMessage(
  tail: StreamItem[],
  message: UserMessageItem,
  insertWhenUnmatched: boolean,
): Pick<UserMessageProductionResult, "items" | "message" | "matched"> {
  const produced = produceUserMessage(
    tail,
    message,
    insertWhenUnmatched ? tail.length : null,
    "existing",
  );
  if (!produced.matched || !isOvertakenByLaterCanonicalWork(produced.items, produced.index)) {
    return produced;
  }
  const preceding = [
    ...produced.items.slice(0, produced.index),
    ...produced.items.slice(produced.index + 1),
  ];
  return {
    items: [...preceding, produced.message],
    message: produced.message,
    matched: true,
  };
}

function placeCanonicalUserMessageAtTail(
  tail: StreamItem[],
  message: UserMessageItem,
  insertWhenUnmatched: boolean,
): Pick<UserMessageProductionResult, "items" | "message" | "matched"> {
  const produced = produceUserMessage(tail, message, null, "existing");
  if (!produced.matched && !insertWhenUnmatched) {
    return produced;
  }
  const preceding = produced.matched
    ? [...produced.items.slice(0, produced.index), ...produced.items.slice(produced.index + 1)]
    : produced.items;
  return {
    items: [...preceding, produced.message],
    message: produced.message,
    matched: produced.matched,
  };
}

export interface CanonicalStreamReplacementInput {
  canonical: StreamItem[];
  previousTail: StreamItem[];
  previousHead: StreamItem[];
  sendingClientMessageIds: readonly string[];
  preserveContinuity: boolean;
  canonicalCoverage: { epoch: string; endSeq: number | null };
}

export interface CanonicalStreamReplacementResult {
  tail: StreamItem[];
  head: StreamItem[];
  acknowledgedClientMessageIds: string[];
}

function isAfterCanonicalCoverage(
  position: TimelinePosition,
  coverage: CanonicalStreamReplacementInput["canonicalCoverage"],
): boolean {
  return (
    position.epoch === coverage.epoch &&
    (coverage.endSeq === null || position.seq > coverage.endSeq)
  );
}

/**
 * The start that a completion at `end` closes: the nearest earlier compaction, if it is still
 * loading and in the completion's turn. Older unmatched starts stay open; their attempt was
 * interrupted. Without a turn id on both rows, a prompt between them is the turn boundary.
 * A start older than `contiguousFromSeq` also stays open: unloaded history can hold the real one.
 */
function findMatchingLoadingCompactionIndex(
  items: readonly StreamItem[],
  {
    turnId,
    end = items.length,
    contiguousFromSeq = 0,
  }: { turnId: string | undefined; end?: number; contiguousFromSeq?: number },
): number {
  let crossedPrompt = false;
  for (let index = end - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === "user_message") {
      // A prompt steered into the completion's own turn is not a boundary.
      crossedPrompt ||= turnId === undefined || item.turnId !== turnId;
    } else if (item.kind === "compaction") {
      if (item.status !== "loading") return -1;
      if (item.timelineCursor && item.timelineCursor.anchorSeq < contiguousFromSeq) return -1;
      const sameTurn = item.turnId && turnId ? item.turnId === turnId : !crossedPrompt;
      return sameTurn ? index : -1;
    }
  }
  return -1;
}

function completeCompaction(
  start: CompactionItem,
  completion: Pick<CompactionItem, "trigger" | "preTokens" | "timelineCursor">,
): CompactionItem {
  return {
    ...start,
    ...advanceTimelinePosition(start.timelineCursor, completion.timelineCursor),
    status: "completed",
    trigger: completion.trigger ?? start.trigger,
    preTokens: completion.preTokens ?? start.preTokens,
  };
}

interface TimelineLanes {
  tail: StreamItem[];
  head: StreamItem[];
}

interface LoadedTimeline {
  epoch: string;
  /** Contiguous runs of loaded history. */
  ranges: readonly { startSeq: number; endSeq: number }[];
}

function positionInEpoch(item: StreamItem, epoch: string): TimelinePosition | undefined {
  return item.timelineCursor?.epoch === epoch ? item.timelineCursor : undefined;
}

// A later page can deliver the start of an already joined compaction again.
function dropRepeatedCompactionStarts(lanes: TimelineLanes, epoch: string): TimelineLanes {
  const joinedStarts = new Set<number>();
  for (const item of [...lanes.tail, ...lanes.head]) {
    const position = positionInEpoch(item, epoch);
    if (item.kind === "compaction" && item.status === "completed" && position) {
      joinedStarts.add(position.anchorSeq);
    }
  }
  const isRepeated = (item: StreamItem) => {
    const position = positionInEpoch(item, epoch);
    if (item.kind !== "compaction" || item.status !== "loading" || !position) return false;
    return joinedStarts.has(position.anchorSeq);
  };
  if (!lanes.tail.some(isRepeated) && !lanes.head.some(isRepeated)) return lanes;
  return {
    tail: lanes.tail.filter((item) => !isRepeated(item)),
    head: lanes.head.filter((item) => !isRepeated(item)),
  };
}

// Unloaded history between two ranges can hold the real start, so a pair never spans it.
function isLoadedTogether(
  start: StreamItem,
  completion: TimelinePosition,
  loaded: LoadedTimeline,
): boolean {
  const position = positionInEpoch(start, loaded.epoch);
  if (!position) return false;
  return loaded.ranges.some(
    (range) => range.startSeq <= position.anchorSeq && completion.seq <= range.endSeq,
  );
}

/**
 * Joins compactions whose start and completion were reduced apart, such as on two history pages.
 *
 * A completion still needs its start while it is anchored at its own seq. Joining moves the anchor
 * back to the start, so another pass changes nothing. A row without a position is left alone:
 * nothing says whether it already has its start.
 */
export function reconcileSplitCompactions(
  lanes: TimelineLanes,
  loaded: LoadedTimeline,
): TimelineLanes {
  const current = dropRepeatedCompactionStarts(lanes, loaded.epoch);
  const rows = [...current.tail, ...current.head];
  let tailLength = current.tail.length;
  let joined = false;
  for (let index = 0; index < rows.length; index += 1) {
    const completion = rows[index];
    if (completion.kind !== "compaction" || completion.status !== "completed") continue;
    const position = positionInEpoch(completion, loaded.epoch);
    if (!position || position.anchorSeq !== position.seq) continue;
    const startIndex = findMatchingLoadingCompactionIndex(rows, {
      turnId: completion.turnId,
      end: index,
    });
    const start = rows[startIndex];
    if (start?.kind !== "compaction" || !isLoadedTogether(start, position, loaded)) continue;

    rows[startIndex] = completeCompaction(start, completion);
    rows.splice(index, 1);
    if (index < tailLength) tailLength -= 1;
    index -= 1;
    joined = true;
  }

  if (!joined) return current;
  return { tail: rows.slice(0, tailLength), head: rows.slice(tailLength) };
}

function mergeRetainedLifecycleItem(
  tail: StreamItem[],
  retainedHead: readonly StreamItem[],
  headIndex: number,
): StreamItem[] | null {
  const retained = retainedHead[headIndex];
  if (retained.kind === "plugin") {
    return replaceTimelineIdentityItem(tail, retained);
  }
  if (!retained.timelineCursor) {
    return null;
  }
  if (isAgentToolCallItem(retained)) {
    const identity = agentToolCallIdentity({
      callId: retained.payload.data.callId,
      turnId: retained.turnId,
    });
    const tailIndex = findExistingTimelineIdentityIndex(tail, identity);
    const existing = tail[tailIndex];
    if (tailIndex < 0 || !existing || !isAgentToolCallItem(existing)) {
      return null;
    }
    const next = [...tail];
    next[tailIndex] = mergeAgentToolCallItem(
      existing,
      retained.payload.data,
      retained.timestamp,
      retained.timelineCursor,
    );
    return next;
  }
  if (retained.kind === "todo_list") {
    const tailIndex = tail.length - 1;
    const existing = tail[tailIndex];
    if (!existing || existing.kind !== "todo_list" || existing.provider !== retained.provider) {
      return null;
    }
    const next = [...tail];
    next[tailIndex] = {
      ...existing,
      ...advanceTimelinePosition(existing.timelineCursor, retained.timelineCursor),
      timestamp: retained.timestamp,
      items: retained.items,
    };
    return next;
  }
  if (retained.kind === "compaction" && retained.status === "completed") {
    // Retained rows ahead of the completion, such as a new prompt, bound the search too.
    const rows = [...tail, ...retainedHead.slice(0, headIndex)];
    const tailIndex = findMatchingLoadingCompactionIndex(rows, { turnId: retained.turnId });
    const existing = tail[tailIndex];
    if (existing?.kind !== "compaction") {
      return null;
    }
    const next = [...tail];
    next[tailIndex] = completeCompaction(existing, retained);
    return next;
  }
  return null;
}

function replaceTimelineIdentityItem(
  items: StreamItem[],
  retained: PluginTimelineStreamItem,
): StreamItem[] | null {
  const identity = streamTimelineItemIdentity(retained);
  if (identity === null) return null;
  const index = findExistingTimelineIdentityIndex(items, identity);
  const existing = items[index];
  if (index < 0 || !existing || existing.kind !== "plugin") return null;
  const next = [...items];
  next[index] = {
    ...retained,
    ...advanceTimelinePosition(existing.timelineCursor, retained.timelineCursor),
  };
  return next;
}

function reconcileReplacementHeadAgainstTail(
  tail: StreamItem[],
  retainedHead: StreamItem[],
): { tail: StreamItem[]; head: StreamItem[] } {
  let reconciledTail = tail;
  const reconciledHeadIndexes = new Set<number>();
  for (const headIndex of retainedHead.keys()) {
    const nextTail = mergeRetainedLifecycleItem(reconciledTail, retainedHead, headIndex);
    if (!nextTail) {
      continue;
    }
    reconciledTail = nextTail;
    reconciledHeadIndexes.add(headIndex);
  }

  const tailIds = new Set(reconciledTail.map((item) => item.id));
  return {
    tail: reconciledTail,
    head: retainedHead.filter(
      (item, index) =>
        !reconciledHeadIndexes.has(index) &&
        (item.kind === "assistant_message" || !tailIds.has(item.id)),
    ),
  };
}

/** Whether a prompt has text or images to show on its own. */
export function hasUserMessageContent(item: Pick<UserMessageItem, "text" | "images">): boolean {
  return Boolean(item.text || item.images?.length);
}

/** Insertion index for a committed provider switch: directly above trailing unacknowledged prompts. */
export function findProviderSwitchInsertionIndex(items: readonly StreamItem[]): number {
  let insertAt = items.length;
  while (insertAt > 0) {
    const candidate = items[insertAt - 1];
    if (candidate?.kind === "user_message" && isUnreconciledLocalUserMessage(candidate)) {
      insertAt -= 1;
      continue;
    }
    break;
  }
  return insertAt;
}

function hasConflictingProviderMessageId(
  live: AssistantMessageItem,
  canonical: AssistantMessageItem,
): boolean {
  return live.messageId !== undefined && live.messageId !== canonical.messageId;
}

function selectRetainedReplacementHead(
  currentHead: StreamItem[],
  preserveContinuity: boolean,
  sendingClientMessageIds: ReadonlySet<string>,
  canonicalCoverage: CanonicalStreamReplacementInput["canonicalCoverage"],
): StreamItem[] {
  if (!preserveContinuity) {
    return currentHead.filter(
      (item) =>
        item.kind === "user_message" &&
        item.clientMessageId !== undefined &&
        sendingClientMessageIds.has(item.clientMessageId),
    );
  }
  return currentHead.filter(
    (item) =>
      !item.timelineCursor || isAfterCanonicalCoverage(item.timelineCursor, canonicalCoverage),
  );
}

function preserveReplacementHead(
  tail: StreamItem[],
  currentHead: StreamItem[],
  preserveContinuity: boolean,
  sendingClientMessageIds: ReadonlySet<string>,
  canonicalCoverage: CanonicalStreamReplacementInput["canonicalCoverage"],
): CanonicalStreamReplacementResult {
  const retainedHead = selectRetainedReplacementHead(
    currentHead,
    preserveContinuity,
    sendingClientMessageIds,
    canonicalCoverage,
  );
  const { tail: reconciledTail, head: unreconciledHead } = reconcileReplacementHeadAgainstTail(
    tail,
    retainedHead,
  );
  const liveAssistant = unreconciledHead[0];
  const tailAssistant = reconciledTail.at(-1);
  if (
    liveAssistant?.kind !== "assistant_message" ||
    tailAssistant?.kind !== "assistant_message" ||
    hasConflictingProviderMessageId(liveAssistant, tailAssistant)
  ) {
    return { tail: reconciledTail, head: unreconciledHead, acknowledgedClientMessageIds: [] };
  }

  const hasNewerCursor =
    liveAssistant.timelineCursor !== undefined &&
    tailAssistant.timelineCursor !== undefined &&
    liveAssistant.timelineCursor.epoch === tailAssistant.timelineCursor.epoch &&
    liveAssistant.timelineCursor.seq > tailAssistant.timelineCursor.seq;
  const hasMatchingProviderMessageId =
    liveAssistant.messageId !== undefined && liveAssistant.messageId === tailAssistant.messageId;
  const hasIdlessTextContinuation =
    liveAssistant.messageId === undefined &&
    tailAssistant.messageId === undefined &&
    liveAssistant.text.startsWith(tailAssistant.text);
  const isNewerContinuation =
    hasNewerCursor && (hasMatchingProviderMessageId || hasIdlessTextContinuation);
  if (isNewerContinuation) {
    const text = liveAssistant.text.startsWith(tailAssistant.text)
      ? liveAssistant.text
      : `${tailAssistant.text}${liveAssistant.text}`;
    const head = [
      {
        ...liveAssistant,
        text,
        ...advanceTimelinePosition(tailAssistant.timelineCursor, liveAssistant.timelineCursor),
      },
      ...unreconciledHead.slice(1),
    ];
    return {
      tail: reconciledTail.slice(0, -1),
      head,
      acknowledgedClientMessageIds: [],
    };
  }
  if (hasNewerCursor || !liveAssistant.text.startsWith(tailAssistant.text)) {
    return { tail: reconciledTail, head: unreconciledHead, acknowledgedClientMessageIds: [] };
  }

  const head = [
    {
      ...liveAssistant,
      text: tailAssistant.text,
      ...(liveAssistant.timelineCursor
        ? advanceTimelinePosition(tailAssistant.timelineCursor, liveAssistant.timelineCursor)
        : {}),
    },
    ...unreconciledHead.slice(1),
  ];
  return {
    tail: reconciledTail.slice(0, -1),
    head,
    acknowledgedClientMessageIds: [],
  };
}

/** Whether `committed` is the daemon's record of the switch `existing` shows optimistically. */
export function isMatchingPendingProviderSwitch(
  existing: StreamItem,
  committed: Pick<ProviderSwitchItem, "fromProvider" | "toProvider">,
): existing is ProviderSwitchItem {
  return (
    existing.kind === "provider_switch" &&
    existing.pendingClientMessageId !== undefined &&
    existing.timelineCursor === undefined &&
    existing.fromProvider === committed.fromProvider &&
    existing.toProvider === committed.toProvider
  );
}

function collectPendingProviderSwitches(
  tail: readonly StreamItem[],
  head: readonly StreamItem[],
): Map<string, ProviderSwitchItem> {
  const byClientId = new Map<string, ProviderSwitchItem>();
  for (const item of [...tail, ...head]) {
    if (
      item.kind === "provider_switch" &&
      item.pendingClientMessageId &&
      isAwaitingDaemonRow(item)
    ) {
      byClientId.set(item.pendingClientMessageId, item);
    }
  }
  return byClientId;
}

function appendPendingProviderSwitchIfUncommitted(
  nextTail: StreamItem[],
  local: UserMessageItem,
  pendingSwitchesByClientId: ReadonlyMap<string, ProviderSwitchItem>,
): void {
  const pendingSwitch = local.clientMessageId
    ? pendingSwitchesByClientId.get(local.clientMessageId)
    : undefined;
  if (!pendingSwitch) return;
  const lastCanonical = nextTail.at(-1);
  const alreadyCommittedAtTail =
    lastCanonical?.kind === "provider_switch" &&
    isMatchingPendingProviderSwitch(pendingSwitch, lastCanonical);
  if (!alreadyCommittedAtTail) {
    nextTail.push(pendingSwitch);
  }
}

export function replaceWithCanonicalStream(
  input: CanonicalStreamReplacementInput,
): CanonicalStreamReplacementResult {
  const sendingClientMessageIds = new Set(input.sendingClientMessageIds);
  const pendingSwitchesByClientId = collectPendingProviderSwitches(
    input.previousTail,
    input.previousHead,
  );
  const tailMessages = input.previousTail.filter(
    (item): item is UserMessageItem =>
      item.kind === "user_message" && item.clientMessageId !== undefined,
  );
  const tailIndex = createCanonicalUserMessageIndex(tailMessages);
  const headIndex = createCanonicalUserMessageIndex(input.previousHead);
  const nextTail: StreamItem[] = [];
  const acknowledgedClientMessageIds = new Set<string>();

  for (const item of input.canonical) {
    if (item.kind !== "user_message") {
      nextTail.push(item);
      continue;
    }

    const tailResult = tailIndex.take(item);
    if (tailResult) {
      nextTail.push(tailResult.message);
      if (tailResult.message.clientMessageId) {
        acknowledgedClientMessageIds.add(tailResult.message.clientMessageId);
      }
      continue;
    }

    const headResult = headIndex.take(item);
    if (headResult) {
      nextTail.push(headResult.message);
      if (headResult.message.clientMessageId) {
        acknowledgedClientMessageIds.add(headResult.message.clientMessageId);
      }
      continue;
    }

    if (hasUserMessageContent(item)) nextTail.push(item);
  }

  const retainedTailMessages: UserMessageItem[] = [];
  for (const local of tailIndex.compact(tailMessages)) {
    const preserveLocal = input.preserveContinuity
      ? isUnreconciledLocalUserMessage(local)
      : local.clientMessageId !== undefined && sendingClientMessageIds.has(local.clientMessageId);
    if (preserveLocal) {
      appendPendingProviderSwitchIfUncommitted(nextTail, local, pendingSwitchesByClientId);
      nextTail.push(local);
    } else if (
      input.preserveContinuity &&
      local.timelineCursor &&
      isAfterCanonicalCoverage(local.timelineCursor, input.canonicalCoverage)
    ) {
      retainedTailMessages.push(local);
    }
  }
  const nextHead = [...retainedTailMessages, ...headIndex.compact(input.previousHead)];

  const replacement = preserveReplacementHead(
    nextTail,
    nextHead,
    input.preserveContinuity,
    sendingClientMessageIds,
    input.canonicalCoverage,
  );
  return {
    ...replacement,
    acknowledgedClientMessageIds: [...acknowledgedClientMessageIds],
  };
}

export interface AssistantMessageItem {
  kind: "assistant_message";
  id: string;
  messageId?: string;
  turnId?: string;
  timelineCursor?: TimelinePosition;
  text: string;
  timestamp: Date;
}

export interface TimelinePosition {
  epoch: string;
  /** The latest seq that changed this row. */
  seq: number;
  /** The seq the row started at. Updates never move it; rewinds retire rows by it. */
  anchorSeq: number;
}

/**
 * The position of a row after an update: it moves to the update's seq and stays anchored where it
 * started. Without an incoming position the row keeps the one it has.
 */
export function advanceTimelinePosition(
  existing: TimelinePosition | undefined,
  incoming: TimelinePosition | undefined,
): { timelineCursor?: TimelinePosition } {
  if (!incoming) return existing ? { timelineCursor: existing } : {};
  if (!existing || existing.epoch !== incoming.epoch) return { timelineCursor: incoming };
  const anchorSeq = Math.min(existing.anchorSeq, incoming.anchorSeq);
  if (existing.seq === incoming.seq && existing.anchorSeq === anchorSeq) {
    return { timelineCursor: existing };
  }
  return { timelineCursor: { ...incoming, anchorSeq } };
}

export type ThoughtStatus = "loading" | "ready";

export interface ThoughtItem {
  kind: "thought";
  id: string;
  timelineCursor?: TimelinePosition;
  turnId?: string;
  text: string;
  timestamp: Date;
  status: ThoughtStatus;
}

export type OrchestratorToolCallStatus = "executing" | "completed" | "failed";
export type AgentToolCallStatus = "running" | "completed" | "failed" | "canceled";

interface OrchestratorToolCallData {
  toolCallId: string;
  toolName: string;
  arguments: unknown;
  result?: unknown;
  error?: unknown;
  status: OrchestratorToolCallStatus;
}

export interface AgentToolCallData {
  agentMessage?: AgentMessage;
  provider: AgentProvider;
  callId: string;
  name: string;
  mcp?: McpToolIdentity;
  status: AgentToolCallStatus;
  error: unknown;
  detail: ToolCallDetail;
  images?: ToolCallImage[];
  metadata?: Record<string, unknown>;
}

export type ToolCallPayload =
  | { source: "agent"; data: AgentToolCallData }
  | { source: "orchestrator"; data: OrchestratorToolCallData };

export interface ToolCallItem {
  kind: "tool_call";
  id: string;
  timelineCursor?: TimelinePosition;
  turnId?: string;
  timestamp: Date;
  payload: ToolCallPayload;
}

export type AgentToolCallItem = ToolCallItem & {
  payload: { source: "agent"; data: AgentToolCallData };
};

/** Find and scrolling address a plugin row by the source it replaces. */
export function getStreamItemMessageId(item: StreamItem): string {
  if (item.kind === "plugin") return item.source?.id ?? item.id;
  return item.id;
}

export function isAgentToolCallItem(item: StreamItem): item is AgentToolCallItem {
  return item.kind === "tool_call" && item.payload.source === "agent";
}

/** The incoming agent message presented as a user bubble. */
export function getIncomingAgentMessage(item: StreamItem): AgentMessage | null {
  const message = isAgentToolCallItem(item) ? item.payload.data.agentMessage : undefined;
  return message?.event === "message" ? message : null;
}

/** The assistant reply a row shows: the row itself, or the reply a timeline plugin replaced. */
export function getAssistantReply(
  item: StreamItem | null | undefined,
): AssistantMessageItem | null {
  if (item?.kind === "assistant_message") return item;
  if (item?.kind === "plugin" && item.source?.kind === "assistant_message") return item.source;
  return null;
}

type NotificationLevel = "info" | "warning" | "error";

export interface NotificationItem {
  kind: "notification";
  sourceType: "error" | "notification";
  id: string;
  timelineCursor?: TimelinePosition;
  turnId?: string;
  timestamp: Date;
  level: NotificationLevel;
  message: string;
}

export interface CompactionItem {
  kind: "compaction";
  id: string;
  timelineCursor?: TimelinePosition;
  turnId?: string;
  timestamp: Date;
  status: "loading" | "completed";
  trigger?: "auto" | "manual";
  preTokens?: number;
}

export interface PluginTimelineStreamItem {
  kind: "plugin";
  id: string;
  /**
   * The row a timeline transformer replaced; set only by projection. Turn folding, timing, and the
   * turn footer read the replaced row through it, so a transformed reply keeps its copy, fork,
   * duration, and stats.
   */
  source?: StreamItem;
  timelineCursor?: TimelinePosition;
  turnId?: string;
  timestamp: Date;
  pluginId: string;
  pluginItemId: string;
  itemKind: string;
  version: number;
  data: JsonValue;
}

/**
 * The row a folded turn leaves between its host and its reply, standing in for the work it
 * hides. Turn collapse produces it from the loaded rows; it is never stored.
 */
export interface TurnSummaryItem {
  kind: "turn_summary";
  id: string;
  timelineCursor?: TimelinePosition;
  turnId?: string;
  timestamp: Date;
  /**
   * Stable disclosure key for this turn (`turn:<turnId>` when known, else the reply's message id),
   * invariant whether or not the turn's prompt is loaded yet.
   */
  hostId: string;
  expanded: boolean;
  /** True when this turn sits at the start of loaded history and older rows exist above it. */
  isPartial?: boolean;
  tools: OverviewSummary;
}

export interface TodoEntry {
  text: string;
  completed: boolean;
  id?: string;
  status?: "pending" | "in_progress" | "completed";
  activeForm?: string;
}

export type TaskActivity =
  | { type: "created"; count: number }
  | { type: "added" | "started" | "completed"; task: string };

export interface TodoListItem {
  kind: "todo_list";
  id: string;
  timelineCursor?: TimelinePosition;
  turnId?: string;
  timestamp: Date;
  provider: AgentProvider;
  items: TodoEntry[];
  activity: TaskActivity;
}

export type StreamUpdateSource = "live" | "canonical";

/**
 * Where an event sits in the timeline. When `anchored`, the daemon named the row it belongs to, so
 * `timelineCursor.anchorSeq` decides which row its text extends. Otherwise the row is inferred from
 * what precedes the text.
 */
export type StreamEventPosition =
  | { timelineCursor?: TimelinePosition; anchored?: false }
  | { timelineCursor: TimelinePosition; anchored: true };

type StreamUpdateOptions = StreamEventPosition & {
  source?: StreamUpdateSource;
  reservedItemIds?: ReadonlySet<string>;
  /** Oldest seq loaded without a gap up to this event. */
  contiguousFromSeq?: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeChunk(text: string): { chunk: string; hasContent: boolean } {
  if (!text) {
    return { chunk: "", hasContent: false };
  }
  const chunk = text.replace(/\r/g, "");
  if (!chunk) {
    return { chunk: "", hasContent: false };
  }
  return { chunk, hasContent: /\S/.test(chunk) };
}

function markThoughtReady(item: ThoughtItem): ThoughtItem {
  if (item.status === "ready") {
    return item;
  }
  return {
    ...item,
    status: "ready",
  };
}

export function handoffCreatedAgentUserMessageToStream(params: {
  tail: StreamItem[];
  head: StreamItem[];
  message: UserMessageItem;
}): ApplyStreamEventResult {
  return upsertUserMessageAcrossStream({
    ...params,
    insert: "tail",
    presentation: "incoming",
    matchPolicy: "handoff",
  });
}

function appendUserMessage(
  state: StreamItem[],
  text: string,
  timestamp: Date,
  keepEmpty: boolean,
  messageId?: string,
  clientMessageId?: string,
  timelineCursor?: TimelinePosition,
  turnId?: string,
  images?: UserMessageImageAttachment[],
  author?: UserMessageAuthor,
): StreamItem[] {
  const { chunk, hasContent } = normalizeChunk(text);
  const hasImages = Boolean(images && images.length > 0);
  if (!hasContent && !hasImages && !(keepEmpty && clientMessageId)) {
    return state;
  }

  const chunkSeed = chunk.trim() || chunk || images?.[0]?.id || "image";
  const nextItem = createUserMessage({
    id: clientMessageId || messageId || createUniqueTimelineId(state, "user", chunkSeed, timestamp),
    clientMessageId,
    messageId,
    timelineCursor,
    turnId,
    text: chunk,
    images,
    author,
    timestamp,
  });
  return upsertUserMessage(state, nextItem);
}

function anchoredRowKey(kind: StreamableKind, cursor: TimelinePosition): string {
  return `${kind}:${cursor.epoch}:${cursor.anchorSeq}`;
}

function findAnchoredRowIndex(
  items: readonly StreamItem[],
  kind: StreamableKind,
  cursor: TimelinePosition,
  history?: HistoryIndex,
): number {
  if (history) return history.anchoredPositions.get(anchoredRowKey(kind, cursor)) ?? -1;
  return items.findLastIndex(
    (item) =>
      item.kind === kind &&
      item.timelineCursor?.epoch === cursor.epoch &&
      item.timelineCursor.anchorSeq === cursor.anchorSeq,
  );
}

function findContinuedAssistantIndex(
  items: StreamItem[],
  messageId: string,
  turnId: string | undefined,
): number {
  let index = items.length - 1;
  // Skip notices recorded mid-stream, but never cross a user_message boundary.
  while (items[index]?.kind === "notification" || items[index]?.kind === "plugin") {
    index -= 1;
  }
  const candidate = items[index];
  return index < items.length - 1 &&
    candidate?.kind === "assistant_message" &&
    candidate.messageId === messageId &&
    candidate.turnId === turnId
    ? index
    : -1;
}

/** Whether a row belongs to the reply before it, by the rule the daemon merges its rows with. */
function continuesReply(
  last: StreamItem | undefined,
  messageId: string | undefined,
  turnId: string | undefined,
): last is AssistantMessageItem {
  return last?.kind === "assistant_message" && continuesAssistantReply(last, { turnId, messageId });
}

function findExtendableAssistantIndex(
  state: StreamItem[],
  messageId: string | undefined,
  turnId: string | undefined,
  options: StreamUpdateOptions,
  history?: HistoryIndex,
): number {
  if (options.anchored) {
    return findAnchoredRowIndex(state, "assistant_message", options.timelineCursor, history);
  }
  const lastIndex = state.length - 1;
  if (continuesReply(state[lastIndex], messageId, turnId)) return lastIndex;
  if (options.source === "canonical" || messageId === undefined) return -1;
  return findContinuedAssistantIndex(state, messageId, turnId);
}

function appendAssistantMessage(
  state: StreamItem[],
  text: string,
  timestamp: Date,
  messageId: string | undefined,
  turnId: string | undefined,
  options: StreamUpdateOptions,
  history?: HistoryIndex,
): StreamItem[] {
  const { timelineCursor } = options;
  const { chunk, hasContent } = normalizeChunk(text);
  if (!chunk) {
    return state;
  }

  const index = findExtendableAssistantIndex(state, messageId, turnId, options, history);
  const previous = state[index];
  if (previous?.kind === "assistant_message") {
    const updated: AssistantMessageItem = {
      ...previous,
      text: `${previous.text}${chunk}`,
      timestamp,
      ...advanceTimelinePosition(previous.timelineCursor, timelineCursor),
    };
    return writeTimelineRow(state, updated, turnId, history, index);
  }

  if (!hasContent) {
    return state;
  }

  const idSeed = chunk.trim() || chunk;
  const entryId = createAssistantItemId(state, messageId, idSeed, timestamp, options, history?.ids);
  const item: AssistantMessageItem = {
    kind: "assistant_message",
    id: entryId,
    ...(messageId ? { messageId } : {}),
    ...(timelineCursor ? { timelineCursor } : {}),
    text: chunk,
    timestamp,
  };
  return writeTimelineRow(state, item, turnId, history);
}

function continuesThoughtChunk(
  last: StreamItem | undefined,
  turnId: string | undefined,
  cursor: TimelinePosition | undefined,
): last is ThoughtItem {
  if (last?.kind !== "thought" || last.turnId !== turnId) return false;
  const previous = last.timelineCursor;
  if (!previous || !cursor) return true;
  // An invisible event (such as an empty todo) still splits daemon reasoning rows.
  return previous.epoch === cursor.epoch && previous.seq + 1 === cursor.anchorSeq;
}

function findExtendableThoughtIndex(
  state: StreamItem[],
  turnId: string | undefined,
  options: StreamUpdateOptions,
  history?: HistoryIndex,
): number {
  if (options.anchored) {
    return findAnchoredRowIndex(state, "thought", options.timelineCursor, history);
  }
  const lastIndex = state.length - 1;
  return continuesThoughtChunk(state[lastIndex], turnId, options.timelineCursor) ? lastIndex : -1;
}

function appendThought(
  state: StreamItem[],
  text: string,
  timestamp: Date,
  turnId: string | undefined,
  options: StreamUpdateOptions,
  history?: HistoryIndex,
): StreamItem[] {
  const { timelineCursor } = options;
  const { chunk, hasContent } = normalizeChunk(text);
  const index = findExtendableThoughtIndex(state, turnId, options, history);
  const previous = state[index];
  if (previous?.kind === "thought") {
    const next = [...state];
    next[index] = {
      ...previous,
      ...advanceTimelinePosition(previous.timelineCursor, timelineCursor),
      text: `${previous.text}${chunk}`,
      timestamp,
      status: "loading",
    };
    return next;
  }

  if (!hasContent) {
    return state;
  }

  const idSeed = chunk.trim() || chunk;
  const item: ThoughtItem = {
    kind: "thought",
    id: createTextRowId(state, "thought", idSeed, timestamp, options),
    ...(timelineCursor ? { timelineCursor } : {}),
    text: chunk,
    timestamp,
    status: "loading",
  };
  return [...state, item];
}

export function finalizeActiveThoughts(state: StreamItem[], active?: StreamItem): StreamItem[] {
  let next = state;
  for (let index = 0; index < state.length; index++) {
    const entry = state[index];
    if (entry === active || entry.kind !== "thought") continue;
    if (entry.status === "ready") continue;
    if (next === state) next = state.slice();
    next[index] = markThoughtReady(entry);
  }
  return next;
}

// Stream items are replaced, never mutated, so an item's identity never changes. Looking an item
// up scans every earlier row; without the cache each scan rebuilt every row's identity string.
const streamItemIdentities = new WeakMap<StreamItem, string>();

export function streamTimelineItemIdentity(item: StreamItem): string | null {
  if (item.kind !== "plugin" && !isAgentToolCallItem(item)) return null;
  const cached = streamItemIdentities.get(item);
  if (cached !== undefined) return cached;
  const identity =
    item.kind === "plugin"
      ? `${item.pluginId}/${item.pluginItemId}`
      : agentToolCallIdentity({ callId: item.payload.data.callId, turnId: item.turnId });
  streamItemIdentities.set(item, identity);
  return identity;
}

interface AgentToolCallIdentityInput {
  callId: string;
  turnId?: string;
}

function agentToolCallIdentity(input: AgentToolCallIdentityInput): string {
  if (!input.turnId) return input.callId;
  return `turn:${encodeURIComponent(input.turnId)}/${encodeURIComponent(input.callId)}`;
}

function findExistingTimelineIdentityIndex(state: StreamItem[], identity: string): number {
  return state.findIndex((entry) => streamTimelineItemIdentity(entry) === identity);
}

function hasNonEmptyObject(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length > 0;
}

function mergeUnknownValue(existing: unknown, incoming: unknown): unknown {
  if (incoming === null) {
    return existing;
  }

  if (!hasNonEmptyObject(incoming) && hasNonEmptyObject(existing)) {
    return existing;
  }

  return incoming;
}

function hasSameIncomingFields<T extends Record<string, unknown>>(
  existing: T,
  incoming: T,
): boolean {
  return Object.entries(incoming).every(([key, value]) => existing[key] === value);
}

function mergeToolCallMetadata(
  existing: Record<string, unknown> | undefined,
  incoming: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!incoming) {
    return existing;
  }

  if (!existing) {
    return incoming;
  }

  if (hasSameIncomingFields(existing, incoming)) {
    return existing;
  }

  return { ...existing, ...incoming };
}

export function mergeToolCallDetail(
  existing: ToolCallDetail,
  incoming: ToolCallDetail,
): ToolCallDetail {
  if (existing.type === "unknown" && incoming.type !== "unknown") {
    return incoming;
  }

  if (incoming.type === "unknown" && existing.type !== "unknown") {
    return existing;
  }

  if (existing.type === "unknown" && incoming.type === "unknown") {
    const input = mergeUnknownValue(existing.input, incoming.input);
    const output = mergeUnknownValue(existing.output, incoming.output);
    if (input === existing.input && output === existing.output) {
      return existing;
    }

    return {
      type: "unknown",
      input,
      output,
    };
  }

  if (existing.type === incoming.type) {
    if (hasSameIncomingFields(existing, incoming)) {
      return existing;
    }

    return { ...existing, ...incoming } as ToolCallDetail;
  }

  return incoming;
}

function inputFromUnknownDetail(detail: ToolCallDetail): unknown {
  return detail.type === "unknown" ? detail.input : null;
}

function mergeAgentToolCallStatus(
  existing: AgentToolCallStatus,
  incoming: AgentToolCallStatus,
): AgentToolCallStatus {
  if (existing === "failed" || incoming === "failed") {
    return "failed";
  }
  if (existing === "canceled") {
    return "canceled";
  }
  if (incoming === "canceled") {
    return existing === "completed" ? "completed" : "canceled";
  }
  if (existing === "completed" || incoming === "completed") {
    return "completed";
  }
  return "running";
}

function areToolCallImagesEqual(
  existing: readonly ToolCallImage[] | undefined,
  incoming: readonly ToolCallImage[] | undefined,
): boolean {
  if (existing === incoming) {
    return true;
  }
  if (!existing || !incoming || existing.length !== incoming.length) {
    return false;
  }
  for (let i = 0; i < existing.length; i += 1) {
    const prev = existing[i]!;
    const next = incoming[i]!;
    if (prev.source !== next.source || prev.mimeType !== next.mimeType || prev.alt !== next.alt) {
      return false;
    }
  }
  return true;
}

function mergeToolCallImages(
  existing: ToolCallImage[] | undefined,
  incoming: ToolCallImage[] | undefined,
): ToolCallImage[] | undefined {
  if (incoming === undefined) {
    return existing;
  }
  if (existing !== undefined && areToolCallImagesEqual(existing, incoming)) {
    return existing;
  }
  return incoming;
}

export function mergeAgentToolCallItem(
  existing: AgentToolCallItem,
  data: AgentToolCallData,
  timestamp: Date,
  timelineCursor?: TimelinePosition,
): AgentToolCallItem {
  const mergedStatus = mergeAgentToolCallStatus(existing.payload.data.status, data.status);
  const mergedError =
    mergedStatus === "failed"
      ? (data.error ?? existing.payload.data.error ?? { message: "Tool call failed" })
      : null;
  const mergedMetadata = mergeToolCallMetadata(existing.payload.data.metadata, data.metadata);
  const mergedDetail = mergeToolCallDetail(existing.payload.data.detail, data.detail);
  const mergedImages = mergeToolCallImages(existing.payload.data.images, data.images);
  const { images: _incomingImages, ...restData } = data;

  return {
    ...existing,
    ...advanceTimelinePosition(existing.timelineCursor, timelineCursor),
    timestamp,
    payload: {
      source: "agent",
      data: {
        ...existing.payload.data,
        ...restData,
        status: mergedStatus,
        error: mergedError,
        detail: mergedDetail,
        metadata: mergedMetadata,
        ...(mergedImages !== undefined ? { images: mergedImages } : {}),
      },
    },
  };
}

function isUnchangedAgentToolCall(existing: AgentToolCallItem, merged: AgentToolCallItem): boolean {
  const before = existing.payload.data;
  const after = merged.payload.data;
  return (
    after.provider === before.provider &&
    after.callId === before.callId &&
    after.name === before.name &&
    after.mcp?.server === before.mcp?.server &&
    after.mcp?.tool === before.mcp?.tool &&
    after.status === before.status &&
    after.error === before.error &&
    after.detail === before.detail &&
    after.images === before.images &&
    after.metadata === before.metadata &&
    merged.timelineCursor === existing.timelineCursor
  );
}

interface HistoryIndex {
  toolPositions: Map<string, number>;
  anchoredPositions: Map<string, number>;
  ids?: Set<string>;
}

function registerAnchoredPosition(index: HistoryIndex, item: StreamItem, position: number): void {
  if (isStreamableKind(item.kind) && item.timelineCursor) {
    index.anchoredPositions.set(anchoredRowKey(item.kind, item.timelineCursor), position);
  }
}

function createHistoryIndex(items: StreamItem[]): HistoryIndex {
  const index: HistoryIndex = { toolPositions: new Map(), anchoredPositions: new Map() };
  for (const [position, item] of items.entries()) {
    const identity = streamTimelineItemIdentity(item);
    if (identity !== null && !index.toolPositions.has(identity)) {
      index.toolPositions.set(identity, position);
    }
    registerAnchoredPosition(index, item, position);
  }
  return index;
}

/** Returns the index if an event reduced through the ordinary reducer left its positions valid. */
function reuseHistoryIndex(
  index: HistoryIndex | null,
  event: AgentStreamEventPayload,
  previousLength: number,
  items: StreamItem[],
): HistoryIndex | null {
  if (!index || event.type !== "timeline") return null;
  const appended = items.length === previousLength + 1;
  // Reasoning extends the last thought or appends one, and a new user row appends.
  // A reconciled user row may change ID.
  if (event.item.type !== "reasoning" && !(event.item.type === "user_message" && appended)) {
    return null;
  }
  if (appended) {
    const item = items[previousLength]!;
    index.ids?.add(item.id);
    registerAnchoredPosition(index, item, previousLength);
  }
  return index;
}

interface AppendAgentToolCallInput {
  state: StreamItem[];
  hydrationIndex?: HistoryIndex;
  data: AgentToolCallData;
  timestamp: Date;
  turnId?: string;
  timelineCursor?: TimelinePosition;
}

function appendAgentToolCall(input: AppendAgentToolCallInput): StreamItem[] {
  const { state, data, timestamp, turnId, timelineCursor, hydrationIndex } = input;
  const identity = agentToolCallIdentity({ callId: data.callId, turnId });
  const existingIndex = hydrationIndex
    ? (hydrationIndex.toolPositions.get(identity) ?? -1)
    : findExistingTimelineIdentityIndex(state, identity);

  if (existingIndex >= 0) {
    const existing = state[existingIndex];
    if (!existing || !isAgentToolCallItem(existing)) {
      return state;
    }
    const merged = mergeAgentToolCallItem(existing, data, timestamp, timelineCursor);

    if (isUnchangedAgentToolCall(existing, merged)) {
      return state;
    }

    return writeTimelineRow(state, merged, turnId, hydrationIndex, existingIndex);
  }

  const item: ToolCallItem = {
    kind: "tool_call",
    id: `agent_tool_${identity}`,
    ...(timelineCursor ? { timelineCursor } : {}),

    timestamp,
    payload: {
      source: "agent",
      data: {
        ...data,
        error: data.status === "failed" ? data.error : null,
      },
    },
  };

  return writeTimelineRow(state, item, turnId, hydrationIndex);
}

// Only a hydration batch owns its array. Replacements retain the row ID and identity.
function writeTimelineRow(
  state: StreamItem[],
  row: AssistantMessageItem | ToolCallItem,
  turnId: string | undefined,
  history: HistoryIndex | undefined,
  position = state.length,
): StreamItem[] {
  const next = history ? state : [...state];
  const item = turnId && row.turnId !== turnId ? { ...row, turnId } : row;
  if (history && position === state.length) {
    history.ids?.add(item.id);
    const identity = streamTimelineItemIdentity(item);
    if (identity !== null) history.toolPositions.set(identity, position);
    registerAnchoredPosition(history, item, position);
  }
  next[position] = item;
  return next;
}

function appendNotification(state: StreamItem[], entry: NotificationItem): StreamItem[] {
  const index = state.findIndex((existing) => existing.id === entry.id);
  if (index >= 0) {
    const next = [...state];
    next[index] = entry;
    return next;
  }
  return [...state, entry];
}

function appendPluginTimelineItem(
  state: StreamItem[],
  item: Extract<AgentTimelineItem, { type: "plugin" }>,
  timestamp: Date,
  timelineCursor?: TimelinePosition,
  turnId?: string,
): StreamItem[] {
  const identity = timelineItemIdentity(item);
  if (identity === null) return state;
  const nextItem: PluginTimelineStreamItem = {
    kind: "plugin",
    id: identity,
    pluginId: item.pluginId,
    pluginItemId: item.id,
    itemKind: item.kind,
    version: item.version,
    data: item.data,
    timestamp,
    ...(timelineCursor ? { timelineCursor } : {}),
  };
  const existingIndex = findExistingTimelineIdentityIndex(state, identity);
  if (existingIndex < 0) return [...state, nextItem];
  const existing = state[existingIndex];
  if (!existing || existing.kind !== "plugin") return state;
  const next = [...state];
  next[existingIndex] = {
    ...nextItem,
    ...(existing.turnId === turnId && existing.turnMetrics
      ? { turnMetrics: existing.turnMetrics }
      : {}),
    id: existing.id,
    ...advanceTimelinePosition(existing.timelineCursor, timelineCursor),
  };
  return next;
}

function appendTodoList(
  state: StreamItem[],
  provider: AgentProvider,
  items: TodoEntry[],
  timestamp: Date,
  timelineCursor?: TimelinePosition,
): StreamItem[] {
  const normalizedItems = items.map((item) => ({
    text: item.text,
    completed: item.completed,
    ...(item.id ? { id: item.id } : {}),
    ...(item.status ? { status: item.status } : {}),
    ...(item.activeForm ? { activeForm: item.activeForm } : {}),
  }));

  const previousIndex = state.findLastIndex(
    (item) => item.kind === "todo_list" && item.provider === provider,
  );
  const previous = state[previousIndex];
  const previousItems = previous?.kind === "todo_list" ? previous.items : [];
  const activities = deriveTaskActivities(previousItems, normalizedItems);

  if (activities.length === 0) {
    if (!previous || previous.kind !== "todo_list") return state;
    const next = [...state];
    next[previousIndex] = {
      ...previous,
      ...advanceTimelinePosition(previous.timelineCursor, timelineCursor),
      items: normalizedItems,
      timestamp,
    };
    return next;
  }

  const lastItem = state[state.length - 1];
  if (
    activities.length === 1 &&
    activities[0]?.type === "added" &&
    lastItem?.kind === "todo_list" &&
    lastItem.provider === provider &&
    lastItem.activity.type === "created" &&
    normalizedItems.every((item) => taskStatus(item) === "pending")
  ) {
    const next = [...state];
    next[next.length - 1] = {
      ...lastItem,
      ...advanceTimelinePosition(lastItem.timelineCursor, timelineCursor),
      items: normalizedItems,
      activity: { type: "created", count: normalizedItems.length },
      timestamp,
    };
    return next;
  }

  const next = [...state];
  for (const activity of activities) {
    const idSeed = `${provider}:${JSON.stringify(activity)}:${JSON.stringify(normalizedItems)}`;
    next.push({
      kind: "todo_list",
      id: createUniqueTimelineId(next, "todo", idSeed, timestamp),
      ...(timelineCursor ? { timelineCursor } : {}),
      timestamp,
      provider,
      items: normalizedItems,
      activity,
    });
  }
  return next;
}

function taskStatus(task: TodoEntry): NonNullable<TodoEntry["status"]> {
  if (task.completed || task.status === "completed") return "completed";
  return task.status === "in_progress" ? "in_progress" : "pending";
}

function taskKey(task: TodoEntry, index: number): string {
  return task.id ?? `${index}:${task.text}`;
}

function deriveTaskActivities(
  previous: readonly TodoEntry[],
  current: readonly TodoEntry[],
): TaskActivity[] {
  if (previous.length === 0) {
    return current.length > 0 ? [{ type: "created", count: current.length }] : [];
  }

  const previousByKey = new Map(previous.map((task, index) => [taskKey(task, index), task]));
  const activities: TaskActivity[] = [];
  for (const [index, task] of current.entries()) {
    const prior = previousByKey.get(taskKey(task, index));
    if (!prior) {
      activities.push({ type: "added", task: task.text });
      continue;
    }
    const before = taskStatus(prior);
    const after = taskStatus(task);
    if (before === after) continue;
    if (after === "completed") {
      activities.push({ type: "completed", task: task.text });
    } else if (after === "in_progress") {
      activities.push({ type: "started", task: task.text });
    }
  }
  return activities;
}

function reduceTimelineToolCall(
  state: StreamItem[],
  event: Extract<AgentStreamEventPayload, { type: "timeline" }>,
  item: Extract<
    Extract<AgentStreamEventPayload, { type: "timeline" }>["item"],
    { type: "tool_call" }
  >,
  timestamp: Date,
  timelineCursor?: TimelinePosition,
  hydrationIndex?: HistoryIndex,
): StreamItem[] {
  const normalizedToolName = item.name
    .trim()
    .replace(/[.\s-]+/g, "_")
    .toLowerCase();
  if (
    event.provider === "claude" &&
    (normalizedToolName === "todowrite" || normalizedToolName === "todo_write")
  ) {
    const tasks = extractTaskEntriesFromToolCall(item.name, inputFromUnknownDetail(item.detail));
    if (!tasks) {
      return state;
    }
    return appendTodoList(
      state,
      event.provider,
      tasks.map((entry) => ({ text: entry.text, completed: entry.completed })),
      timestamp,
      timelineCursor,
    );
  }

  if (
    event.provider === "claude" &&
    (normalizedToolName === "taskcreate" ||
      normalizedToolName === "taskupdate" ||
      normalizedToolName === "tasklist")
  ) {
    return state;
  }

  const tasks = extractTaskEntriesFromToolCall(item.name, inputFromUnknownDetail(item.detail));
  if (tasks) {
    return appendTodoList(
      state,
      event.provider,
      tasks.map((entry) => ({ text: entry.text, completed: entry.completed })),
      timestamp,
      timelineCursor,
    );
  }

  return appendAgentToolCall({
    state,
    hydrationIndex,
    data: {
      provider: event.provider,
      callId: item.callId,
      name: item.name,
      status: item.status,
      error: item.error,
      detail: item.detail,
      metadata: item.metadata,
      ...(item.images !== undefined ? { images: item.images } : {}),
      ...(item.mcp ? { mcp: item.mcp } : {}),
      ...(item.agentMessage ? { agentMessage: item.agentMessage } : {}),
    },
    timestamp,
    timelineCursor,
    turnId: event.turnId,
  });
}

function reduceTimelineCompaction(
  state: StreamItem[],
  item: Extract<
    Extract<AgentStreamEventPayload, { type: "timeline" }>["item"],
    { type: "compaction" }
  >,
  timestamp: Date,
  timelineCursor?: TimelinePosition,
  turnId?: string,
  contiguousFromSeq?: number,
): StreamItem[] {
  if (item.status === "completed") {
    const loadingIdx = findMatchingLoadingCompactionIndex(state, { turnId, contiguousFromSeq });
    const existing = state[loadingIdx];
    if (existing?.kind === "compaction") {
      const completion = { trigger: item.trigger, preTokens: item.preTokens, timelineCursor };
      const updated = completeCompaction(existing, completion);
      return [...state.slice(0, loadingIdx), updated, ...state.slice(loadingIdx + 1)];
    }
  }
  const compaction: CompactionItem = {
    kind: "compaction",
    id: createUniqueTimelineId(state, "compaction", item.status, timestamp),
    ...(timelineCursor ? { timelineCursor } : {}),
    timestamp,
    status: item.status,
    trigger: item.trigger,
    preTokens: item.preTokens,
  };
  return [...state, compaction];
}

function reduceTimelineProviderSwitch(
  state: StreamItem[],
  item: Extract<AgentTimelineItem, { type: "provider_switch" }>,
  timestamp: Date,
  timelineCursor?: TimelinePosition,
): StreamItem[] {
  const switchId =
    timelineCursor !== undefined
      ? `provider_switch:${timelineCursor.epoch}:${timelineCursor.anchorSeq}`
      : createUniqueTimelineId(
          state,
          "provider_switch",
          `${item.fromProvider}->${item.toProvider}`,
          timestamp,
        );
  const alreadyPresent = state.some(
    (existing) =>
      existing.kind === "provider_switch" &&
      (existing.id === switchId ||
        (timelineCursor !== undefined &&
          existing.timelineCursor !== undefined &&
          existing.timelineCursor.epoch === timelineCursor.epoch &&
          existing.timelineCursor.anchorSeq === timelineCursor.anchorSeq)),
  );
  if (alreadyPresent) {
    return state;
  }

  // Reconcile an optimistic pending marker in place, keeping its stable id so the mounted
  // row never unmounts, remounts, or shifts position when the daemon commits the switch.
  const pendingIndex = state.findIndex((existing) =>
    isMatchingPendingProviderSwitch(existing, item),
  );
  if (pendingIndex >= 0) {
    const existing = state[pendingIndex] as ProviderSwitchItem;
    const upgraded: ProviderSwitchItem = {
      kind: "provider_switch",
      id: existing.id,
      ...(timelineCursor ? { timelineCursor } : {}),
      timestamp,
      fromProvider: item.fromProvider,
      toProvider: item.toProvider,
      ...(item.fromModel !== undefined ? { fromModel: item.fromModel } : {}),
      ...(item.toModel !== undefined ? { toModel: item.toModel } : {}),
      ...(item.fromSessionId !== undefined ? { fromSessionId: item.fromSessionId } : {}),
      ...(item.toSessionId !== undefined ? { toSessionId: item.toSessionId } : {}),
      context: item.context,
    };
    return [...state.slice(0, pendingIndex), upgraded, ...state.slice(pendingIndex + 1)];
  }

  const marker: ProviderSwitchItem = {
    kind: "provider_switch",
    id: switchId,
    ...(timelineCursor ? { timelineCursor } : {}),
    timestamp,
    fromProvider: item.fromProvider,
    toProvider: item.toProvider,
    ...(item.fromModel !== undefined ? { fromModel: item.fromModel } : {}),
    ...(item.toModel !== undefined ? { toModel: item.toModel } : {}),
    ...(item.fromSessionId !== undefined ? { fromSessionId: item.fromSessionId } : {}),
    ...(item.toSessionId !== undefined ? { toSessionId: item.toSessionId } : {}),
    context: item.context,
  };

  // Defense in depth: if an unanchored optimistic user message is already at the tail,
  // place the committed switch marker directly above it so the marker never paints below it.
  const insertAt = findProviderSwitchInsertionIndex(state);
  return [...state.slice(0, insertAt), marker, ...state.slice(insertAt)];
}

function reduceTimelineEvent(
  state: StreamItem[],
  event: Extract<AgentStreamEventPayload, { type: "timeline" }>,
  timestamp: Date,
  options: StreamUpdateOptions,
  index?: HistoryIndex,
): StreamItem[] {
  const item = event.item;
  const { source = "live", timelineCursor, contiguousFromSeq } = options;
  switch (item.type) {
    case "user_message":
      return appendUserMessage(
        state,
        item.text,
        timestamp,
        // A page row without content still says that the host recorded the submission.
        source === "canonical",
        item.messageId,
        item.clientMessageId,
        timelineCursor,
        event.turnId,
        toDaemonUploadedImageAttachments(item.images),
        item.author,
      );
    case "assistant_message":
      if (index) index.ids ??= new Set(state.map((row) => row.id));
      return appendAssistantMessage(
        state,
        item.text,
        timestamp,
        item.messageId,
        event.turnId,
        options,
        index,
      );
    case "reasoning":
      return appendThought(state, item.text, timestamp, event.turnId, options, index);
    case "tool_call":
      return reduceTimelineToolCall(state, event, item, timestamp, timelineCursor, index);
    case "todo": {
      const items: TodoEntry[] = (item.items ?? []).map((todo) => ({
        text: todo.text,
        completed: todo.completed,
        id: todo.id,
        status: todo.status,
        activeForm: todo.activeForm,
      }));
      return appendTodoList(state, event.provider, items, timestamp, timelineCursor);
    }
    case "error": {
      const notification: NotificationItem = {
        kind: "notification",
        sourceType: "error",
        id: createUniqueTimelineId(state, "error", item.message ?? "", timestamp),
        ...(timelineCursor ? { timelineCursor } : {}),
        timestamp,
        level: "error",
        message: item.message ?? "Unknown error",
      };
      return appendNotification(state, notification);
    }
    case "notification": {
      const notification: NotificationItem = {
        kind: "notification",
        sourceType: "notification",
        id: createUniqueTimelineId(state, "notification", item.message, timestamp),
        ...(timelineCursor ? { timelineCursor } : {}),
        timestamp,
        level: item.level,
        message: item.message,
      };
      return appendNotification(state, notification);
    }
    case "compaction":
      return reduceTimelineCompaction(
        state,
        item,
        timestamp,
        timelineCursor,
        event.turnId,
        contiguousFromSeq,
      );
    case "provider_switch":
      return reduceTimelineProviderSwitch(state, item, timestamp, timelineCursor);
    case "plugin":
      return appendPluginTimelineItem(state, item, timestamp, timelineCursor, event.turnId);
    default:
      return state;
  }
}

/**
 * Reduce a single AgentManager stream event into the UI timeline
 */
export function reduceStreamUpdate(
  state: StreamItem[],
  event: AgentStreamEventPayload,
  timestamp: Date,
  options?: StreamUpdateOptions,
): StreamItem[] {
  return reduceEvent(state, event, timestamp, options);
}

function reduceTimelineUpdate(
  state: StreamItem[],
  event: Extract<AgentStreamEventPayload, { type: "timeline" }>,
  timestamp: Date,
  options?: StreamUpdateOptions,
  history?: { index: HistoryIndex | null },
): StreamItem[] {
  if (history && (event.item.type === "tool_call" || event.item.type === "assistant_message")) {
    history.index ??= createHistoryIndex(state);
  }
  const index = history?.index;
  const previousLength = state.length;
  // During hydration only a trailing run of reasoning can still be loading.
  // Check before an indexed append changes the tail.
  const last = state[state.length - 1];
  const needsFinalization = !index || last?.kind === "thought";
  const updated = applyTimelineTurnId(
    state,
    reduceTimelineEvent(state, event, timestamp, options ?? {}, index ?? undefined),
    event,
  );
  // Stamping and finalizing replace rows without changing positions or IDs.
  if (history && updated !== state) {
    history.index = reuseHistoryIndex(history.index, event, previousLength, updated);
  }
  const stamped = event.turnMetrics?.length
    ? stampCompletedTurnMetrics(updated, event.turnMetrics, event.turnId)
    : updated;
  return event.item.type === "reasoning" || !needsFinalization
    ? stamped
    : finalizeActiveThoughts(stamped);
}

function reduceEvent(
  state: StreamItem[],
  event: AgentStreamEventPayload,
  timestamp: Date,
  options?: StreamUpdateOptions,
  history?: { index: HistoryIndex | null },
): StreamItem[] {
  switch (event.type) {
    case "timeline": {
      return reduceTimelineUpdate(state, event, timestamp, options, history);
    }
    case "turn_completed":
      return stampCompletedTurnMetrics(finalizeActiveThoughts(state), event.metrics, event.turnId);
    case "thread_started":
    case "turn_started":
    case "turn_failed":
    case "turn_canceled":
    case "permission_requested":
    case "permission_resolved":
    case "attention_required":
      return finalizeActiveThoughts(state);
    default:
      return state;
  }
}

function applyTimelineTurnId(
  previous: StreamItem[],
  items: StreamItem[],
  event: Extract<AgentStreamEventPayload, { type: "timeline" }>,
): StreamItem[] {
  if (!event.turnId || items === previous) return items;
  // Assign membership only to rows written by this event, before finalizing
  // unrelated reasoning rows. Late lifecycle updates can replace an earlier row.
  const needsTurnId = (item: StreamItem, index: number) =>
    item !== previous[index] && item.turnId !== event.turnId;
  // Rows written by this event usually carry the turn already; then there is nothing to copy.
  if (!items.some(needsTurnId)) return items;
  return items.map((item, index) =>
    needsTurnId(item, index) ? ({ ...item, turnId: event.turnId } as StreamItem) : item,
  );
}

/** The loaded rows before a batch that reduction can continue or diff against. */
function selectHydrationContext(
  precedingHistory: readonly StreamItem[],
  firstCursor: TimelinePosition | undefined,
): StreamItem[] {
  if (precedingHistory.length === 0 || !firstCursor) return [];
  const isBeforeBatch = ({ timelineCursor: c }: StreamItem) =>
    c?.epoch === firstCursor.epoch && c.seq < firstCursor.anchorSeq;
  const last = precedingHistory.findLastIndex(isBeforeBatch);
  const lastTodo = precedingHistory.findLastIndex(
    (item) => item.kind === "todo_list" && isBeforeBatch(item),
  );
  return precedingHistory.filter((_, index) => index === last || index === lastTodo);
}

/**
 * Hydrate stream state from a batch of AgentManager stream events
 */
export function hydrateStreamState(
  events: Array<StreamEventPosition & { event: AgentStreamEventPayload; timestamp: Date }>,
  options: Pick<StreamUpdateOptions, "source" | "reservedItemIds"> & {
    /** Loaded history before the batch that reduction may continue or diff against. */
    precedingHistory?: readonly StreamItem[];
  } = {},
): StreamItem[] {
  const { precedingHistory = [], ...updateOptions } = options;
  const context = selectHydrationContext(precedingHistory, events[0]?.timelineCursor);
  const contextSeqs = context.map((item) => item.timelineCursor?.seq);
  const history = { index: null };
  // The batch writes into its own array, never into the caller's rows.
  let hydrated: StreamItem[] = [...context];
  for (const { event, timestamp, ...position } of events) {
    hydrated = reduceEvent(hydrated, event, timestamp, { ...updateOptions, ...position }, history);
  }
  const batchRows =
    context.length === 0
      ? hydrated
      : hydrated.filter(
          (item, index) =>
            index >= context.length || item.timelineCursor?.seq !== contextSeqs[index],
        );
  return finalizeActiveThoughts(batchRows);
}

/**
 * Streamable item kinds - items that can be incrementally streamed
 * and should be buffered in the head before committing to tail.
 */
type StreamableKind = "assistant_message" | "thought";

const STREAMABLE_KINDS = new Set<StreamItem["kind"]>(["assistant_message", "thought"]);

function isStreamableKind(kind: StreamItem["kind"]): kind is StreamableKind {
  return STREAMABLE_KINDS.has(kind);
}

const STREAM_COMPLETION_EVENTS = new Set<AgentStreamEventPayload["type"]>([
  "turn_completed",
  "turn_failed",
  "turn_canceled",
]);

function applyCompletionToTail(
  tail: StreamItem[],
  event: AgentStreamEventPayload,
  timestamp: Date,
  source: StreamUpdateSource,
): StreamItem[] {
  const finalized = finalizeActiveThoughts(tail);
  return reduceStreamUpdate(finalized, event, timestamp, { source });
}

/**
 * Determine what kind of StreamItem an event would produce
 */
function getEventItemKind(event: AgentStreamEventPayload): StreamItem["kind"] | null {
  if (event.type !== "timeline") {
    return null;
  }
  switch (event.item.type) {
    case "reasoning":
      return "thought";
    case "todo":
      return "todo_list";
    case "error":
      return "notification";
    default:
      return event.item.type;
  }
}

function getIncomingAssistantMessageId(event: AgentStreamEventPayload): string | undefined {
  if (event.type !== "timeline" || event.item.type !== "assistant_message") {
    return undefined;
  }
  return event.item.messageId;
}

/**
 * Finalize head items before flushing to tail.
 * Marks thoughts as "ready" since they're no longer being streamed.
 */
function finalizeHeadItems(head: StreamItem[]): StreamItem[] {
  return head.map((item) => {
    if (item.kind === "thought" && item.status !== "ready") {
      return markThoughtReady(item);
    }
    return item;
  });
}

function getActiveAssistantHeadIndex(head: StreamItem[]): number {
  for (let index = head.length - 1; index >= 0; index -= 1) {
    if (head[index]?.kind === "assistant_message") {
      return index;
    }
  }
  return -1;
}

function getTailResumeIndex(params: {
  incomingKind: StreamItem["kind"] | null;
  event: AgentStreamEventPayload;
  nextHead: StreamItem[];
  tail: StreamItem[];
  options: StreamUpdateOptions;
}): number {
  const { incomingKind, event, nextHead, tail, options } = params;
  if (nextHead.length !== 0 || event.type !== "timeline") return -1;
  if (incomingKind === "thought") {
    // To infer the row, both need a position: nothing else says that a settled thought goes on.
    const canInfer = tail.at(-1)?.timelineCursor && options.timelineCursor;
    if (!options.anchored && !canInfer) return -1;
    return findExtendableThoughtIndex(tail, event.turnId, options);
  }
  if (incomingKind !== "assistant_message") return -1;
  const messageId = getIncomingAssistantMessageId(event);
  return findExtendableAssistantIndex(tail, messageId, event.turnId, options);
}

/**
 * Flush head items to tail, avoiding duplicates.
 */
export function flushHeadToTail(tail: StreamItem[], head: StreamItem[]): StreamItem[] {
  if (head.length === 0) {
    return tail;
  }

  const finalized = finalizeHeadItems(head);
  const tailIds = new Set(tail.map((item) => item.id));
  const newItems = finalized.filter((item) => !tailIds.has(item.id));

  if (newItems.length === 0) {
    return tail;
  }
  return [...tail, ...newItems];
}

/**
 * Determine if the head should be flushed based on incoming event kind.
 * Flush when a different streamable lane starts, including a new identified assistant message.
 */
function shouldFlushHead(input: {
  head: StreamItem[];
  incomingKind: StreamItem["kind"] | null;
  event: AgentStreamEventPayload;
  options: StreamUpdateOptions;
}): boolean {
  const { head, incomingKind, event, options } = input;
  if (head.length === 0) {
    return false;
  }

  // A permission decision ends reasoning without writing a timeline row.
  if (incomingKind === null) {
    const endsOnPermission =
      event.type === "permission_requested" || event.type === "permission_resolved";
    return endsOnPermission && head.at(-1)?.kind === "thought";
  }

  // If incoming is not streamable, flush current head
  if (!isStreamableKind(incomingKind)) {
    return true;
  }

  if (options.anchored) {
    return findAnchoredRowIndex(head, incomingKind, options.timelineCursor) < 0;
  }

  // Find the last streamable item in head (skip trailing non-streamable items,
  // but flush immediately when a user_message has closed the previous visual turn).
  let lastStreamable: StreamItem | undefined;
  for (let i = head.length - 1; i >= 0; i--) {
    if (head[i].kind === "user_message") {
      return true;
    }
    if (isStreamableKind(head[i].kind)) {
      lastStreamable = head[i];
      break;
    }
  }

  if (!lastStreamable) {
    return true;
  }

  // If incoming kind is different from current head's streamable kind, flush
  if (lastStreamable.kind !== incomingKind) {
    return true;
  }

  if (incomingKind === "thought" && event.type === "timeline") {
    return lastStreamable.turnId !== event.turnId;
  }
  if (incomingKind === "assistant_message" && event.type === "timeline") {
    return !continuesReply(lastStreamable, getIncomingAssistantMessageId(event), event.turnId);
  }

  return false;
}

export interface ApplyStreamEventResult {
  tail: StreamItem[];
  head: StreamItem[];
  changedTail: boolean;
  changedHead: boolean;
  acknowledgedClientMessageIds?: string[];
}

function buildCanonicalUserMessage(params: {
  tail: StreamItem[];
  head: StreamItem[];
  item: Extract<
    Extract<AgentStreamEventPayload, { type: "timeline" }>["item"],
    { type: "user_message" }
  >;
  turnId?: string;
  timestamp: Date;
  timelineCursor?: TimelinePosition;
}): { canonical: UserMessageItem; hasContent: boolean } {
  const { tail, head, item, turnId, timestamp, timelineCursor } = params;
  const normalized = normalizeChunk(item.text);
  const images = toDaemonUploadedImageAttachments(item.images);
  const hasContent = normalized.hasContent || Boolean(images?.length);
  const fallbackKey = normalized.chunk.trim() || images?.[0]?.id || "image";
  const canonical = createUserMessage({
    id:
      item.clientMessageId ||
      item.messageId ||
      createUniqueTimelineId([...tail, ...head], "user", fallbackKey, timestamp),
    messageId: item.messageId,
    clientMessageId: item.clientMessageId,
    turnId,
    timelineCursor,
    text: normalized.chunk,
    images,
    author: item.author,
    timestamp,
  });
  return { canonical, hasContent };
}

function applyCanonicalUserMessageEvent(params: {
  tail: StreamItem[];
  head: StreamItem[];
  event: AgentStreamEventPayload;
  timestamp: Date;
  source: StreamUpdateSource;
  timelineCursor?: TimelinePosition;
  unmatchedInsert?: "tail" | "head";
}): ApplyStreamEventResult | null {
  const { tail, head, event, timestamp, source, timelineCursor, unmatchedInsert = "tail" } = params;
  if (event.type !== "timeline" || event.item.type !== "user_message") return null;

  const { canonical, hasContent } = buildCanonicalUserMessage({
    tail,
    head,
    item: event.item,
    turnId: event.turnId,
    timestamp,
    timelineCursor,
  });

  if (unmatchedInsert === "head") {
    const reconciled = upsertUserMessageAcrossStream({
      tail,
      head,
      message: canonical,
      insert: hasContent ? "head" : "none",
      presentation: "existing",
    });
    const matchedClientMessageId = reconciled.location?.matched
      ? reconciled.location.message.clientMessageId
      : undefined;
    return {
      tail: reconciled.tail,
      head: reconciled.head,
      changedTail: reconciled.changedTail,
      changedHead: reconciled.changedHead,
      acknowledgedClientMessageIds: matchedClientMessageId ? [matchedClientMessageId] : [],
    };
  }

  const flushedTail = head.length > 0 ? flushHeadToTail(tail, head) : tail;
  const flushedHead = head.length > 0 ? [] : head;
  // Catch-up pages ("canonical") place the prompt at its authoritative sequence position;
  // live acknowledgment updates a matched prompt in place unless another turn overtook it.
  const reconciled =
    source === "canonical"
      ? placeCanonicalUserMessageAtTail(flushedTail, canonical, hasContent)
      : reconcileLiveUserMessage(flushedTail, canonical, hasContent);
  const matchedClientMessageId = reconciled.matched
    ? reconciled.message.clientMessageId
    : undefined;
  return {
    tail: reconciled.items,
    head: flushedHead,
    changedTail: flushedTail !== tail || reconciled.items !== flushedTail,
    changedHead: flushedHead !== head,
    acknowledgedClientMessageIds: matchedClientMessageId ? [matchedClientMessageId] : [],
  };
}

function isRowMounted(items: readonly StreamItem[], { epoch, anchorSeq }: TimelinePosition) {
  return items.some(
    ({ timelineCursor }) =>
      timelineCursor?.epoch === epoch && timelineCursor.anchorSeq === anchorSeq,
  );
}

/**
 * Apply a stream event using head/tail model.
 *
 * - Tail: committed history (rarely changes during streaming)
 * - Head: active streaming items (frequently updated)
 *
 * Both use the same reduceStreamUpdate function. The difference is:
 * - Streamable items (assistant_message, thought) go to head
 * - Non-streamable items flush head to tail first, then go to tail
 * - Turn completion events flush head to tail
 */
export function applyStreamEvent(
  params: StreamEventPosition & {
    tail: StreamItem[];
    head: StreamItem[];
    event: AgentStreamEventPayload;
    timestamp: Date;
    source?: StreamUpdateSource;
    contiguousFromSeq?: number;
    /** Whether the history around a seq is loaded. Without it, all of it is. */
    isSeqLoaded?: (seq: number) => boolean;
    unmatchedUserMessageInsert?: "tail" | "head";
  },
): ApplyStreamEventResult {
  const { tail, head, event, timestamp, timelineCursor } = params;
  const source = params.source ?? "live";
  const position: StreamEventPosition = params.anchored
    ? { timelineCursor: params.timelineCursor, anchored: true }
    : { timelineCursor };
  const options: StreamUpdateOptions = { source, ...position };
  // The page that holds an unloaded row brings its current version. Shown now, the update would
  // read as new work at the end of the chat.
  if (
    position.anchored &&
    position.timelineCursor.anchorSeq < position.timelineCursor.seq &&
    params.isSeqLoaded?.(position.timelineCursor.anchorSeq) === false &&
    !isRowMounted([...tail, ...head], position.timelineCursor)
  ) {
    return { tail, head, changedTail: false, changedHead: false };
  }
  const canonicalUserResult = applyCanonicalUserMessageEvent({
    tail,
    head,
    event,
    timestamp,
    source,
    timelineCursor,
    unmatchedInsert: params.unmatchedUserMessageInsert,
  });
  if (canonicalUserResult) return canonicalUserResult;
  let nextTail = tail;
  let nextHead = head;
  let changedTail = false;
  let changedHead = false;
  const flushHead = () => {
    if (nextHead.length === 0) {
      return;
    }
    const flushed = flushHeadToTail(nextTail, nextHead);
    if (flushed !== nextTail) {
      nextTail = flushed;
      changedTail = true;
    }
    nextHead = [];
    changedHead = true;
  };

  // Handle turn completion events - flush everything
  if (STREAM_COMPLETION_EVENTS.has(event.type)) {
    flushHead();
    const finalized = applyCompletionToTail(nextTail, event, timestamp, source);
    if (finalized !== nextTail) {
      nextTail = finalized;
      changedTail = true;
    }
    return { tail: nextTail, head: nextHead, changedTail, changedHead };
  }

  const incomingKind = getEventItemKind(event);

  // Check if we need to flush head before processing this event
  if (
    shouldFlushHead({
      head: nextHead,
      incomingKind,
      event,
      options,
    })
  ) {
    flushHead();
  }

  const resumeIndex = getTailResumeIndex({
    incomingKind,
    event,
    nextHead,
    tail: nextTail,
    options,
  });
  if (resumeIndex >= 0) {
    // Move any steers with the reply so the reply stays above them as it streams.
    nextHead = nextTail.slice(resumeIndex);
    nextTail = nextTail.slice(0, resumeIndex);
    changedTail = true;
    changedHead = true;
  }

  // For streamable kinds, apply to head
  if (incomingKind !== null && isStreamableKind(incomingKind)) {
    const reservedItemIds =
      incomingKind === "assistant_message" && getActiveAssistantHeadIndex(nextHead) < 0
        ? new Set(nextTail.map((item) => item.id))
        : undefined;
    const reduced = reduceStreamUpdate(nextHead, event, timestamp, {
      ...options,
      reservedItemIds,
    });
    if (reduced !== nextHead) {
      nextHead = reduced;
      changedHead = true;
    }
    return { tail: nextTail, head: nextHead, changedTail, changedHead };
  }

  // For non-streamable kinds or non-timeline events, apply to tail
  const reduced = reduceStreamUpdate(nextTail, event, timestamp, {
    ...options,
    contiguousFromSeq: params.contiguousFromSeq,
  });
  if (reduced !== nextTail) {
    nextTail = reduced;
    changedTail = true;
  }

  return { tail: nextTail, head: nextHead, changedTail, changedHead };
}

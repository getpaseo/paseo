import type { AgentMessage } from "@getpaseo/protocol/agent-message";
import type {
  AgentMetric,
  AgentProvider,
  AgentTimelineItem,
  JsonValue,
  ProviderSwitchContextSummary,
  ToolCallDetail,
  UploadedImage,
  UserMessageAuthor,
  McpToolIdentity,
} from "@getpaseo/protocol/agent-types";
import { timelineItemIdentity } from "@getpaseo/protocol/timeline-identity";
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

function createAssistantItemId(
  state: StreamItem[],
  messageId: string | undefined,
  text: string,
  timestamp: Date,
  reservedItemIds?: ReadonlySet<string>,
  hydratedIds?: ReadonlySet<string>,
): string {
  if (!messageId) {
    return createUniqueTimelineId(state, "assistant", text, timestamp);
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
      items: [...items.slice(0, insertAt), incoming, ...items.slice(insertAt)],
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
  if (merged === existing) return { items, index, message: existing, matched: true };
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
  const merged = createUserMessage({
    ...presentation,
    images: presentation.images ?? fallback.images,
    author: presentation.author ?? fallback.author,
    clientMessageId: incoming.clientMessageId ?? existing.clientMessageId,
    messageId: incoming.messageId ?? existing.messageId,
    turnId: incoming.turnId ?? existing.turnId,
    ...advanceTimelinePosition(existing.timelineCursor, incoming.timelineCursor),
  });
  if (areUserMessagesEqual(existing, merged)) {
    return existing;
  }
  return merged;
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

function indexTailPrompt(index: Map<string, number[]>, key: string, position: number): void {
  const positions = index.get(key);
  if (positions) positions.push(position);
  else index.set(key, [position]);
}

// Older starts can stay unmatched in history after an interrupted attempt.
function newestLoadingCompactionIndex(items: StreamItem[]): number {
  return items.findLastIndex((item) => item.kind === "compaction" && item.status === "loading");
}

function firstUnmatchedPrompt(
  tail: Array<UserMessageItem | undefined>,
  positions: number[] | undefined,
): number {
  if (!positions) return Infinity;
  for (let cursor = positions.length - 1; cursor >= 0; cursor--) {
    const position = positions[cursor]!;
    if (tail[position]) return position;
    positions.pop();
  }
  return Infinity;
}

function takeMatchingTailPrompt(
  tail: Array<UserMessageItem | undefined>,
  index: Map<string, number[]>,
  incoming: UserMessageItem,
): UserMessageItem | undefined {
  const { clientMessageId, messageId, text } = incoming;
  let position = Infinity;
  if (clientMessageId && index.has("c:")) {
    const matching = tail.findIndex(
      (row) => row !== undefined && matchesUserMessage(row, incoming, "canonical-incoming"),
    );
    if (matching >= 0) position = matching;
  } else if (clientMessageId) {
    position = firstUnmatchedPrompt(tail, index.get(`c:${clientMessageId}`));
  } else if (messageId !== undefined) {
    position = Math.min(
      firstUnmatchedPrompt(tail, index.get(`p:${messageId}`)),
      firstUnmatchedPrompt(tail, index.get(`l:${messageId}`)),
      firstUnmatchedPrompt(tail, index.get(`t:${text}`)),
    );
  }
  if (position === Infinity) return undefined;
  const row = tail[position];
  tail[position] = undefined;
  return row;
}

export interface CanonicalUserMessageIndex {
  readonly removedCount: number;
  take(
    incoming: UserMessageItem,
    presentation?: UserMessagePresentationPolicy,
  ): { index: number; message: UserMessageItem } | null;
  compact(items: StreamItem[]): StreamItem[];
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
      return {
        index: position,
        message: mergeUserMessage(existing, incoming, presentation),
      };
    },
    compact(currentItems) {
      if (removedCount === 0 || !removed) {
        return currentItems;
      }
      const next: StreamItem[] = [];
      for (let i = 0; i < currentItems.length; i += 1) {
        if (removed[i] === 0) {
          next.push(currentItems[i]!);
        }
      }
      return next;
    },
  };
}

function agentToolCallIndexKey(callId: string, turnId: string | undefined): string {
  return turnId ? `1:${turnId.length}:${turnId}:${callId}` : `0:${callId}`;
}

function pluginItemIndexKey(pluginId: string, pluginItemId: string): string {
  return `${pluginId.length}:${pluginId}:${pluginItemId}`;
}

interface ReplacementTailLifecycleIndex {
  pluginIndex?: Map<string, number>;
  toolCallIndex?: Map<string, number>;
  loadingCompactionIndexes?: number[];
  loadingCompactionCursor: number;
}

function scanRetainedHeadLifecycleNeeds(retainedHead: readonly StreamItem[]): {
  plugin: boolean;
  toolCall: boolean;
  compaction: boolean;
} {
  let plugin = false;
  let toolCall = false;
  let compaction = false;
  for (let i = 0; i < retainedHead.length; i += 1) {
    const item = retainedHead[i]!;
    if (item.kind === "plugin") {
      plugin = true;
    } else if (item.timelineCursor && isAgentToolCallItem(item)) {
      toolCall = true;
    } else if (item.timelineCursor && item.kind === "compaction" && item.status === "completed") {
      compaction = true;
    }
  }
  return { plugin, toolCall, compaction };
}

function buildReplacementTailLifecycleIndex(
  tail: readonly StreamItem[],
  retainedHead: readonly StreamItem[],
): ReplacementTailLifecycleIndex {
  const needs = scanRetainedHeadLifecycleNeeds(retainedHead);
  const index: ReplacementTailLifecycleIndex = { loadingCompactionCursor: 0 };
  if (!needs.plugin && !needs.toolCall && !needs.compaction) {
    return index;
  }
  if (needs.plugin) index.pluginIndex = new Map();
  if (needs.toolCall) index.toolCallIndex = new Map();
  if (needs.compaction) index.loadingCompactionIndexes = [];

  for (let i = 0; i < tail.length; i += 1) {
    const entry = tail[i]!;
    if (index.pluginIndex && entry.kind === "plugin") {
      const key = pluginItemIndexKey(entry.pluginId, entry.pluginItemId);
      if (!index.pluginIndex.has(key)) index.pluginIndex.set(key, i);
    } else if (index.toolCallIndex && isAgentToolCallItem(entry)) {
      const key = agentToolCallIndexKey(entry.payload.data.callId, entry.turnId);
      if (!index.toolCallIndex.has(key)) index.toolCallIndex.set(key, i);
    } else if (
      index.loadingCompactionIndexes &&
      entry.kind === "compaction" &&
      entry.status === "loading"
    ) {
      index.loadingCompactionIndexes.push(i);
    }
  }
  return index;
}

function mergeRetainedPluginIntoTail(
  tail: StreamItem[],
  pluginIndex: Map<string, number> | undefined,
  retained: PluginTimelineStreamItem,
  ensureMutableTail: () => StreamItem[],
): boolean {
  const tailIndex = pluginIndex?.get(pluginItemIndexKey(retained.pluginId, retained.pluginItemId));
  const existing = tailIndex !== undefined ? tail[tailIndex] : undefined;
  if (tailIndex === undefined || !existing || existing.kind !== "plugin") return false;
  ensureMutableTail()[tailIndex] = {
    ...retained,
    ...advanceTimelinePosition(existing.timelineCursor, retained.timelineCursor),
  };
  return true;
}

function mergeRetainedCompactionIntoTail(
  tail: StreamItem[],
  index: ReplacementTailLifecycleIndex,
  retained: CompactionItem,
  ensureMutableTail: () => StreamItem[],
): boolean {
  const indexes = index.loadingCompactionIndexes;
  if (!indexes || index.loadingCompactionCursor >= indexes.length) return false;
  // Older starts can stay unmatched in history after an interrupted attempt.
  const tailIndex = indexes[indexes.length - 1 - index.loadingCompactionCursor]!;
  const existing = tail[tailIndex];
  if (!existing || existing.kind !== "compaction" || existing.status !== "loading") return false;
  ensureMutableTail()[tailIndex] = {
    ...existing,
    ...advanceTimelinePosition(existing.timelineCursor, retained.timelineCursor),
    status: "completed",
    trigger: retained.trigger ?? existing.trigger,
    preTokens: retained.preTokens ?? existing.preTokens,
  };
  index.loadingCompactionCursor += 1;
  return true;
}

function tryMergeRetainedLifecycleItemIntoTail(
  tail: StreamItem[],
  index: ReplacementTailLifecycleIndex,
  retained: StreamItem,
  ensureMutableTail: () => StreamItem[],
): boolean {
  if (retained.kind === "plugin") {
    return mergeRetainedPluginIntoTail(tail, index.pluginIndex, retained, ensureMutableTail);
  }
  if (!retained.timelineCursor) return false;

  if (isAgentToolCallItem(retained)) {
    const tailIndex = index.toolCallIndex?.get(
      agentToolCallIndexKey(retained.payload.data.callId, retained.turnId),
    );
    const existing = tailIndex !== undefined ? tail[tailIndex] : undefined;
    if (tailIndex === undefined || !existing || !isAgentToolCallItem(existing)) return false;
    ensureMutableTail()[tailIndex] = mergeAgentToolCallItem(
      existing,
      retained.payload.data,
      retained.timestamp,
      retained.timelineCursor,
    );
    return true;
  }

  if (retained.kind === "todo_list") {
    const tailIndex = tail.length - 1;
    const existing = tail[tailIndex];
    if (!existing || existing.kind !== "todo_list" || existing.provider !== retained.provider) {
      return false;
    }
    ensureMutableTail()[tailIndex] = {
      ...existing,
      ...advanceTimelinePosition(existing.timelineCursor, retained.timelineCursor),
      timestamp: retained.timestamp,
      items: retained.items,
    };
    return true;
  }

  if (retained.kind === "compaction" && retained.status === "completed") {
    return mergeRetainedCompactionIntoTail(tail, index, retained, ensureMutableTail);
  }

  return false;
}

export function reconcileReplacementHeadAgainstTail(
  tail: StreamItem[],
  retainedHead: StreamItem[],
): { tail: StreamItem[]; head: StreamItem[] } {
  if (retainedHead.length === 0) {
    return { tail, head: retainedHead };
  }

  const tailIndex = buildReplacementTailLifecycleIndex(tail, retainedHead);
  let reconciledTail = tail;
  let tailCloned = false;
  const ensureMutableTail = (): StreamItem[] => {
    if (!tailCloned) {
      reconciledTail = tail.slice();
      tailCloned = true;
    }
    return reconciledTail;
  };

  let reconciledHeadFlags: Uint8Array | undefined;
  let reconciledHeadCount = 0;
  for (let headIndex = 0; headIndex < retainedHead.length; headIndex += 1) {
    if (
      tryMergeRetainedLifecycleItemIntoTail(
        reconciledTail,
        tailIndex,
        retainedHead[headIndex]!,
        ensureMutableTail,
      )
    ) {
      reconciledHeadFlags ??= new Uint8Array(retainedHead.length);
      reconciledHeadFlags[headIndex] = 1;
      reconciledHeadCount += 1;
    }
  }

  if (reconciledHeadCount === retainedHead.length) {
    return { tail: reconciledTail, head: [] };
  }

  let tailIds: Set<string> | undefined;
  const remainingHead: StreamItem[] = [];
  for (let i = 0; i < retainedHead.length; i += 1) {
    if (reconciledHeadFlags?.[i] === 1) continue;
    const item = retainedHead[i]!;
    if (item.kind === "assistant_message") {
      remainingHead.push(item);
      continue;
    }
    if (!tailIds) {
      tailIds = new Set<string>();
      for (let t = 0; t < reconciledTail.length; t += 1) {
        tailIds.add(reconciledTail[t]!.id);
      }
    }
    if (!tailIds.has(item.id)) {
      remainingHead.push(item);
    }
  }

  return {
    tail: reconciledTail,
    head: remainingHead,
  };
}

function preserveReplacementHead(
  tail: StreamItem[],
  currentHead: StreamItem[],
  preserveContinuity: boolean,
  sendingClientMessageIds: ReadonlySet<string>,
  canonicalCoverage: CanonicalStreamReplacementInput["canonicalCoverage"],
): CanonicalStreamReplacementResult {
  const canonicalTailAssistant = tail.at(-1);
  const retainedHead = preserveContinuity
    ? currentHead.filter(
        (item) =>
          !item.timelineCursor ||
          isAfterCanonicalCoverage(item.timelineCursor, canonicalCoverage) ||
          (item.kind === "assistant_message" &&
            canonicalTailAssistant?.kind === "assistant_message" &&
            item.text.startsWith(canonicalTailAssistant.text)),
      )
    : currentHead.filter(
        (item) =>
          item.kind === "user_message" &&
          item.clientMessageId !== undefined &&
          sendingClientMessageIds.has(item.clientMessageId),
      );
  const { tail: reconciledTail, head: unreconciledHead } = reconcileReplacementHeadAgainstTail(
    tail,
    retainedHead,
  );
  const liveAssistantIndex = unreconciledHead[0]?.kind === "assistant_message" ? 0 : -1;
  if (liveAssistantIndex < 0) {
    return { tail: reconciledTail, head: unreconciledHead, acknowledgedClientMessageIds: [] };
  }

  const liveAssistant = unreconciledHead[liveAssistantIndex];
  const tailAssistant = reconciledTail.at(-1);
  if (
    liveAssistant.kind !== "assistant_message" ||
    !tailAssistant ||
    tailAssistant.kind !== "assistant_message"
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
      ...unreconciledHead.slice(0, liveAssistantIndex),
      {
        ...liveAssistant,
        text,
        ...advanceTimelinePosition(tailAssistant.timelineCursor, liveAssistant.timelineCursor),
      },
      ...unreconciledHead.slice(liveAssistantIndex + 1),
    ];
    return {
      tail: reconciledTail.slice(0, -1),
      head,
      acknowledgedClientMessageIds: [],
    };
  }
  if (!liveAssistant.text.startsWith(tailAssistant.text)) {
    return { tail: reconciledTail, head: unreconciledHead, acknowledgedClientMessageIds: [] };
  }

  const head = [
    ...unreconciledHead.slice(0, liveAssistantIndex),
    {
      ...liveAssistant,
      text: tailAssistant.text,
      ...(liveAssistant.timelineCursor
        ? advanceTimelinePosition(tailAssistant.timelineCursor, liveAssistant.timelineCursor)
        : {}),
    },
    ...unreconciledHead.slice(liveAssistantIndex + 1),
  ];
  return {
    tail: reconciledTail.slice(0, -1),
    head,
    acknowledgedClientMessageIds: [],
  };
}

function collectPendingProviderSwitches(
  tail: readonly StreamItem[],
  head: readonly StreamItem[],
): Map<string, ProviderSwitchItem> {
  const byClientId = new Map<string, ProviderSwitchItem>();
  for (let i = 0; i < tail.length; i += 1) {
    const item = tail[i]!;
    if (
      item.kind === "provider_switch" &&
      item.pendingClientMessageId !== undefined &&
      item.timelineCursor === undefined
    ) {
      byClientId.set(item.pendingClientMessageId, item);
    }
  }
  for (let i = 0; i < head.length; i += 1) {
    const item = head[i]!;
    if (
      item.kind === "provider_switch" &&
      item.pendingClientMessageId !== undefined &&
      item.timelineCursor === undefined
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
    lastCanonical.fromProvider === pendingSwitch.fromProvider &&
    lastCanonical.toProvider === pendingSwitch.toProvider;
  if (!alreadyCommittedAtTail) {
    nextTail.push(pendingSwitch);
  }
}

function buildTailPromptIndex(
  unmatchedTailMessages: readonly (UserMessageItem | undefined)[],
): Map<string, number[]> {
  const promptIndex = new Map<string, number[]>();
  // Index from right to left so the next unconsumed position is always last.
  for (let position = unmatchedTailMessages.length - 1; position >= 0; position--) {
    const row = unmatchedTailMessages[position];
    if (!row || row.clientMessageId === undefined) continue;
    indexTailPrompt(promptIndex, `c:${row.clientMessageId}`, position);
    if (row.messageId) {
      indexTailPrompt(promptIndex, `p:${row.messageId}`, position);
    } else if (row.messageId === undefined) {
      indexTailPrompt(promptIndex, `l:${row.clientMessageId}`, position);
      indexTailPrompt(promptIndex, `t:${row.text}`, position);
    }
  }
  return promptIndex;
}

export function replaceWithCanonicalStream(
  input: CanonicalStreamReplacementInput,
): CanonicalStreamReplacementResult {
  const sendingClientMessageIds = new Set(input.sendingClientMessageIds);
  const pendingSwitchesByClientId = collectPendingProviderSwitches(
    input.previousTail,
    input.previousHead,
  );
  const unmatchedTailMessages: Array<UserMessageItem | undefined> = input.previousTail.filter(
    (item): item is UserMessageItem =>
      item.kind === "user_message" && item.clientMessageId !== undefined,
  );
  const promptIndex = buildTailPromptIndex(unmatchedTailMessages);
  const headUserIndex = createCanonicalUserMessageIndex(input.previousHead);
  const nextTail: StreamItem[] = [];
  const acknowledgedClientMessageIds = new Set<string>();

  for (const item of input.canonical) {
    if (item.kind !== "user_message") {
      nextTail.push(item);
      continue;
    }

    const previousPrompt = takeMatchingTailPrompt(unmatchedTailMessages, promptIndex, item);
    if (previousPrompt) {
      const message = mergeUserMessage(previousPrompt, item, "existing");
      nextTail.push(message);
      if (message.clientMessageId) acknowledgedClientMessageIds.add(message.clientMessageId);
      continue;
    }

    const headMatch = headUserIndex.take(item, "existing");
    if (headMatch) {
      nextTail.push(headMatch.message);
      if (headMatch.message.clientMessageId) {
        acknowledgedClientMessageIds.add(headMatch.message.clientMessageId);
      }
      continue;
    }

    nextTail.push(item);
  }

  const compactedHead = headUserIndex.compact(input.previousHead);
  const retainedTailMessages: UserMessageItem[] = [];
  for (const local of unmatchedTailMessages) {
    if (!local) continue;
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
  const nextHead =
    retainedTailMessages.length > 0 ? [...retainedTailMessages, ...compactedHead] : compactedHead;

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
   * The prompt the turn folds under, or its first loaded tool call when the prompt is above the
   * loaded history. Keys the reader's expanded turns.
   */
  hostId: string;
  expanded: boolean;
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

interface StreamUpdateOptions {
  source?: StreamUpdateSource;
  reservedItemIds?: ReadonlySet<string>;
  timelineCursor?: TimelinePosition;
}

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
  _source: StreamUpdateSource,
  messageId?: string,
  clientMessageId?: string,
  timelineCursor?: TimelinePosition,
  turnId?: string,
  images?: UserMessageImageAttachment[],
  author?: UserMessageAuthor,
): StreamItem[] {
  const { chunk, hasContent } = normalizeChunk(text);
  const hasImages = Boolean(images && images.length > 0);
  if (!hasContent && !hasImages) {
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

function findAssistantAppendIndex(
  state: StreamItem[],
  source: StreamUpdateSource,
  messageId: string | undefined,
  turnId: string | undefined,
): number {
  const lastIndex = state.length - 1;
  const last = state[lastIndex];
  let index = -1;
  if (
    last?.kind === "assistant_message" &&
    (messageId === undefined || last.messageId === messageId)
  ) {
    index = lastIndex;
  } else if (source === "live" && messageId !== undefined) {
    index = findContinuedAssistantIndex(state, messageId, turnId);
  }
  return index;
}

function appendAssistantMessage(
  state: StreamItem[],
  text: string,
  timestamp: Date,
  source: StreamUpdateSource,
  messageId?: string,
  reservedItemIds?: ReadonlySet<string>,
  timelineCursor?: TimelinePosition,
  turnId?: string,
  hydrationIds?: Set<string>,
): StreamItem[] {
  const { chunk, hasContent } = normalizeChunk(text);
  if (!chunk) {
    return state;
  }

  const index = findAssistantAppendIndex(state, source, messageId, turnId);
  const previous = state[index];
  if (previous?.kind === "assistant_message") {
    const updated: AssistantMessageItem = {
      ...previous,
      text: `${previous.text}${chunk}`,
      timestamp,
      ...advanceTimelinePosition(previous.timelineCursor, timelineCursor),
      ...(turnId ? { turnId } : {}),
    };
    if (hydrationIds) {
      state[index] = updated;
      return state;
    }
    return [...state.slice(0, index), updated, ...state.slice(index + 1)];
  }

  if (!hasContent) {
    return state;
  }

  const idSeed = chunk.trim() || chunk;
  const entryId = createAssistantItemId(
    state,
    messageId,
    idSeed,
    timestamp,
    reservedItemIds,
    hydrationIds,
  );
  const item: AssistantMessageItem = {
    kind: "assistant_message",
    id: entryId,
    ...(messageId ? { messageId } : {}),
    ...(timelineCursor ? { timelineCursor } : {}),
    text: chunk,
    timestamp,
    ...(turnId ? { turnId } : {}),
  };
  if (hydrationIds) {
    hydrationIds.add(item.id);
    state.push(item);
    return state;
  }
  return [...state, item];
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

function appendThought(
  state: StreamItem[],
  text: string,
  timestamp: Date,
  timelineCursor?: TimelinePosition,
  turnId?: string,
  hydrationIds?: Set<string>,
): StreamItem[] {
  const { chunk, hasContent } = normalizeChunk(text);
  const last = state[state.length - 1];
  if (continuesThoughtChunk(last, turnId, timelineCursor)) {
    const updated: ThoughtItem = {
      ...last,
      ...advanceTimelinePosition(last.timelineCursor, timelineCursor),
      text: `${last.text}${chunk}`,
      timestamp,
      status: "loading",
    };
    if (hydrationIds) {
      state[state.length - 1] = updated;
      return state;
    }
    return [...state.slice(0, -1), updated];
  }

  if (!hasContent) {
    return state;
  }

  const idSeed = chunk.trim() || chunk;
  const item: ThoughtItem = {
    kind: "thought",
    id: createUniqueTimelineId(state, "thought", idSeed, timestamp),
    ...(hydrationIds && turnId ? { turnId } : {}),
    ...(timelineCursor ? { timelineCursor } : {}),
    text: chunk,
    timestamp,
    status: "loading",
  };
  if (hydrationIds) {
    hydrationIds.add(item.id);
    state.push(item);
    return state;
  }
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

function findExistingAgentToolCallIndex(
  state: StreamItem[],
  callId: string,
  turnId: string | undefined,
): number {
  const normalizedTurnId = turnId || undefined;
  for (let i = 0; i < state.length; i += 1) {
    const entry = state[i]!;
    if (
      isAgentToolCallItem(entry) &&
      entry.payload.data.callId === callId &&
      (entry.turnId || undefined) === normalizedTurnId
    ) {
      return i;
    }
  }
  return -1;
}

function findExistingPluginTimelineIndex(
  state: StreamItem[],
  pluginId: string,
  pluginItemId: string,
): number {
  for (let i = 0; i < state.length; i += 1) {
    const entry = state[i]!;
    if (
      entry.kind === "plugin" &&
      entry.pluginId === pluginId &&
      entry.pluginItemId === pluginItemId
    ) {
      return i;
    }
  }
  return -1;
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

  return {
    ...existing,
    ...advanceTimelinePosition(existing.timelineCursor, timelineCursor),
    timestamp,
    payload: {
      source: "agent",
      data: {
        ...existing.payload.data,
        ...data,
        status: mergedStatus,
        error: mergedError,
        detail: mergedDetail,
        metadata: mergedMetadata,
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
    after.metadata === before.metadata &&
    merged.timelineCursor === existing.timelineCursor
  );
}

interface HistoryIndex {
  toolPositions: Map<string, number>;
  ids?: Set<string>;
  prompts?: { keys: Set<string>; legacyText: Set<string> };
  pendingThoughtStart?: number;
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
  let identity: string | undefined;
  let existingIndex: number;
  if (hydrationIndex) {
    identity = agentToolCallIdentity({ callId: data.callId, turnId });
    existingIndex = hydrationIndex.toolPositions.get(identity) ?? -1;
  } else {
    existingIndex = findExistingAgentToolCallIndex(state, data.callId, turnId);
  }

  if (existingIndex >= 0) {
    const existing = state[existingIndex];
    if (!existing || !isAgentToolCallItem(existing)) {
      return state;
    }
    const merged = mergeAgentToolCallItem(existing, data, timestamp, timelineCursor);

    if (isUnchangedAgentToolCall(existing, merged)) {
      return state;
    }

    const next = hydrationIndex ? state : [...state];
    next[existingIndex] = merged;
    return next;
  }

  identity ??= agentToolCallIdentity({ callId: data.callId, turnId });
  const item: ToolCallItem = {
    kind: "tool_call",
    id: `agent_tool_${identity}`,
    ...(timelineCursor ? { timelineCursor } : {}),
    ...(turnId ? { turnId } : {}),
    timestamp,
    payload: {
      source: "agent",
      data: {
        ...data,
        error: data.status === "failed" ? data.error : null,
      },
    },
  };

  if (hydrationIndex) {
    hydrationIndex.toolPositions.set(identity, state.length);
    hydrationIndex.ids?.add(item.id);
    state.push(item);
    return state;
  }
  return [...state, item];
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
  const existingIndex = findExistingPluginTimelineIndex(state, item.pluginId, item.id);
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
): StreamItem[] {
  if (item.status === "completed") {
    const loadingIdx = newestLoadingCompactionIndex(state);
    const existing = loadingIdx >= 0 ? state[loadingIdx] : undefined;
    if (loadingIdx >= 0 && existing && existing.kind === "compaction") {
      const updated: CompactionItem = {
        ...existing,
        ...advanceTimelinePosition(existing.timelineCursor, timelineCursor),
        status: "completed",
        trigger: item.trigger ?? existing.trigger,
        preTokens: item.preTokens ?? existing.preTokens,
      };
      return [...state.slice(0, loadingIdx), updated, ...state.slice(loadingIdx + 1)];
    }
    if (loadingIdx >= 0) {
      return state;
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
  const pendingIndex = state.findIndex(
    (existing) =>
      existing.kind === "provider_switch" &&
      existing.pendingClientMessageId !== undefined &&
      existing.timelineCursor === undefined &&
      existing.fromProvider === item.fromProvider &&
      existing.toProvider === item.toProvider,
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
  let insertAt = state.length;
  while (insertAt > 0) {
    const candidate = state[insertAt - 1];
    if (candidate?.kind === "user_message" && isUnreconciledLocalUserMessage(candidate)) {
      insertAt -= 1;
      continue;
    }
    break;
  }
  return [...state.slice(0, insertAt), marker, ...state.slice(insertAt)];
}

function reduceTimelineEvent(
  state: StreamItem[],
  event: Extract<AgentStreamEventPayload, { type: "timeline" }>,
  timestamp: Date,
  source: StreamUpdateSource,
  reservedItemIds?: ReadonlySet<string>,
  timelineCursor?: TimelinePosition,
): StreamItem[] {
  const item = event.item;
  switch (item.type) {
    case "user_message":
      return appendUserMessage(
        state,
        item.text,
        timestamp,
        source,
        item.messageId,
        item.clientMessageId,
        timelineCursor,
        event.turnId,
        toDaemonUploadedImageAttachments(item.images),
        item.author,
      );
    case "assistant_message":
      return appendAssistantMessage(
        state,
        item.text,
        timestamp,
        source,
        item.messageId,
        reservedItemIds,
        timelineCursor,
        event.turnId,
      );
    case "reasoning":
      return appendThought(state, item.text, timestamp, timelineCursor, event.turnId);
    case "tool_call":
      return reduceTimelineToolCall(state, event, item, timestamp, timelineCursor);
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
      return reduceTimelineCompaction(state, item, timestamp, timelineCursor);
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
  const source = options?.source ?? "live";
  switch (event.type) {
    case "timeline": {
      const updated = applyTimelineTurnId(
        state,
        reduceTimelineEvent(
          state,
          event,
          timestamp,
          source,
          options?.reservedItemIds,
          options?.timelineCursor,
        ),
        event,
      );
      const stamped = event.turnMetrics?.length
        ? stampCompletedTurnMetrics(updated, event.turnMetrics, event.turnId)
        : updated;
      return event.item.type === "reasoning" ? stamped : finalizeActiveThoughts(stamped);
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
  const clientMessageId =
    event.item.type === "user_message" ? event.item.clientMessageId : undefined;
  if (clientMessageId) {
    return reconcileCanonicalUserTurnMembership(items, clientMessageId, event.turnId);
  }

  const turnId = event.turnId;
  if (!turnId || items === previous) return items;
  // Assign membership only to rows written by this event, before finalizing
  // unrelated reasoning rows. Late lifecycle updates can replace an earlier row.
  let next: StreamItem[] | null = null;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    if (item !== previous[index] && item.turnId !== turnId) {
      if (next === null) {
        next = items.slice();
      }
      next[index] = { ...item, turnId } as StreamItem;
    }
  }
  return next ?? items;
}

function reconcileCanonicalUserTurnMembership(
  items: StreamItem[],
  clientMessageId: string,
  turnId: string | undefined,
): StreamItem[] {
  const index = items.findIndex(
    (item) => item.kind === "user_message" && item.clientMessageId === clientMessageId,
  );
  const matched = items[index];
  if (!matched || matched.kind !== "user_message" || matched.turnId === turnId) {
    return items;
  }

  // A canonical user row is authoritative for membership. This replaces a
  // provisional optimistic turn and clears it for daemons that do not emit IDs.
  const next = turnId
    ? { ...matched, turnId }
    : (() => {
        const { turnId: _, ...withoutTurnId } = matched;
        return withoutTurnId;
      })();
  return [...items.slice(0, index), next, ...items.slice(index + 1)];
}

function indexTimelinePositions(items: StreamItem[]): Map<string, number> {
  const positions = new Map<string, number>();
  for (const [position, item] of items.entries()) {
    const identity = streamTimelineItemIdentity(item);
    if (identity !== null && !positions.has(identity)) positions.set(identity, position);
  }
  return positions;
}

function indexHydratedPrompts(items: StreamItem[]): NonNullable<HistoryIndex["prompts"]> {
  const keys = new Set<string>();
  const legacyText = new Set<string>();
  for (const row of items) {
    if (row.kind !== "user_message") continue;
    if (row.messageId) keys.add(row.messageId);
    if (row.clientMessageId) {
      keys.add(row.clientMessageId);
      if (!row.messageId) legacyText.add(row.text);
    }
  }
  return { keys, legacyText };
}

function appendDistinctHydratedPrompt(
  hydrated: StreamItem[],
  index: HistoryIndex,
  event: Extract<AgentStreamEventPayload, { type: "timeline" }>,
  timestamp: Date,
  timelineCursor: TimelinePosition | undefined,
): boolean {
  if (event.turnMetrics?.length || event.item.type !== "user_message") return false;
  const { item, turnId } = event;
  const { messageId, clientMessageId } = item;
  if (!messageId && !clientMessageId) return false;
  const { keys, legacyText } = (index.prompts ??= indexHydratedPrompts(hydrated));
  if ((messageId && keys.has(messageId)) || (clientMessageId && keys.has(clientMessageId))) {
    return false;
  }
  const { canonical, hasContent } = buildCanonicalUserMessage({
    tail: hydrated,
    head: [],
    item,
    turnId,
    timestamp,
    timelineCursor,
  });
  // Old daemon rows can confirm a client-only prompt by matching its text.
  if (!hasContent || (!clientMessageId && legacyText.has(canonical.text))) return false;

  hydrated.push(canonical);
  if (messageId) keys.add(messageId);
  if (clientMessageId) {
    keys.add(clientMessageId);
    if (!messageId) legacyText.add(canonical.text);
  }
  index.ids?.add(canonical.id);
  return true;
}

function applyIndexedCanonicalStep(
  hydrated: StreamItem[],
  index: HistoryIndex | null,
  event: AgentStreamEventPayload,
  timestamp: Date,
  timelineCursor: TimelinePosition | undefined,
  source: StreamUpdateSource | undefined,
): boolean {
  if (!index || source !== "canonical" || event.type !== "timeline") return false;
  if (event.item.type === "reasoning") {
    if (event.turnMetrics?.length) return false;
    index.ids ??= new Set(hydrated.map((row) => row.id));
    index.pendingThoughtStart ??= Math.max(0, hydrated.length - 1);
    appendThought(hydrated, event.item.text, timestamp, timelineCursor, event.turnId, index.ids);
    return true;
  }

  if (index.pendingThoughtStart !== undefined) {
    for (let position = index.pendingThoughtStart; position < hydrated.length; position++) {
      const row = hydrated[position]!;
      if (row.kind === "thought") hydrated[position] = markThoughtReady(row);
    }
    index.pendingThoughtStart = undefined;
  }
  return appendDistinctHydratedPrompt(hydrated, index, event, timestamp, timelineCursor);
}

function appendedHydratedPrompt(
  event: AgentStreamEventPayload,
  previousLength: number,
  nextLength: number,
): boolean {
  return (
    event.type === "timeline" &&
    event.item.type === "user_message" &&
    nextLength === previousLength + 1
  );
}

/**
 * Hydrate stream state from a batch of AgentManager stream events
 */
export function hydrateStreamState(
  events: Array<{
    event: AgentStreamEventPayload;
    timestamp: Date;
    timelineCursor?: TimelinePosition;
  }>,
  options?: Pick<StreamUpdateOptions, "source" | "reservedItemIds">,
): StreamItem[] {
  let hydrated: StreamItem[] = [];
  let index: HistoryIndex | null = null;
  for (const { event, timestamp, timelineCursor } of events) {
    if (
      applyIndexedCanonicalStep(hydrated, index, event, timestamp, timelineCursor, options?.source)
    ) {
      continue;
    }
    if (
      event.type !== "timeline" ||
      event.turnMetrics?.length ||
      (event.item.type !== "tool_call" && event.item.type !== "assistant_message")
    ) {
      const next = reduceStreamUpdate(hydrated, event, timestamp, { ...options, timelineCursor });
      // A newly appended user row preserves every indexed position. A reconciled row may change ID.
      if (index && appendedHydratedPrompt(event, hydrated.length, next.length)) {
        index.ids?.add(next[next.length - 1]!.id);
        index.prompts = undefined;
      } else {
        index = null;
      }
      hydrated = next;
      continue;
    }

    // Hydration owns this array. Consecutive tool and text events can append in place.
    if (!index) {
      hydrated = finalizeActiveThoughts(hydrated);
      index = { toolPositions: indexTimelinePositions(hydrated) };
    }
    if (event.item.type === "assistant_message") {
      index.ids ??= new Set(hydrated.map((item) => item.id));
      hydrated = appendAssistantMessage(
        hydrated,
        event.item.text,
        timestamp,
        options?.source ?? "live",
        event.item.messageId,
        options?.reservedItemIds,
        timelineCursor,
        event.turnId,
        index.ids,
      );
      continue;
    }
    const next = applyTimelineTurnId(
      hydrated,
      reduceTimelineToolCall(hydrated, event, event.item, timestamp, timelineCursor, index),
      event,
    );
    // Todo tools can write other row kinds through the ordinary immutable reducer.
    if (next !== hydrated) index = null;
    hydrated = next;
  }

  return finalizeActiveThoughts(hydrated);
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
  let next: StreamItem[] | null = null;
  for (let i = 0; i < head.length; i += 1) {
    const item = head[i]!;
    if (item.kind === "thought" && item.status !== "ready") {
      if (next === null) {
        next = head.slice();
      }
      next[i] = markThoughtReady(item);
    }
  }
  return next ?? head;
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
  timelineCursor?: TimelinePosition;
  incomingKind: StreamItem["kind"] | null;
  event: AgentStreamEventPayload;
  nextHead: StreamItem[];
  tail: StreamItem[];
  source: StreamUpdateSource;
}): number {
  const { incomingKind, event, nextHead, tail, source } = params;
  if (nextHead.length !== 0) return -1;
  if (incomingKind === "thought" && event.type === "timeline") {
    const previous = tail.at(-1);
    if (!previous?.timelineCursor || !params.timelineCursor) return -1;
    return continuesThoughtChunk(previous, event.turnId, params.timelineCursor)
      ? tail.length - 1
      : -1;
  }
  if (incomingKind !== "assistant_message") return -1;

  const messageId = getIncomingAssistantMessageId(event);
  const last = tail.at(-1);
  if (
    last?.kind === "assistant_message" &&
    (messageId === undefined || last.messageId === messageId)
  ) {
    return tail.length - 1;
  }
  return source === "live" && event.type === "timeline" && messageId !== undefined
    ? findContinuedAssistantIndex(tail, messageId, event.turnId)
    : -1;
}

const SMALL_FLUSH_THRESHOLD = 4;

/**
 * Flush head items to tail, avoiding duplicates.
 */
export function flushHeadToTail(tail: StreamItem[], head: StreamItem[]): StreamItem[] {
  if (head.length === 0) {
    return tail;
  }

  const finalized = finalizeHeadItems(head);
  if (finalized.length === 1) {
    const only = finalized[0]!;
    const onlyId = only.id;
    for (let i = 0; i < tail.length; i += 1) {
      if (tail[i]!.id === onlyId) {
        return tail;
      }
    }
    return [...tail, only];
  }

  if (finalized.length <= SMALL_FLUSH_THRESHOLD) {
    let duplicateMask = 0;
    const allDuplicateMask = (1 << finalized.length) - 1;
    for (let i = 0; i < tail.length; i += 1) {
      const tailId = tail[i]!.id;
      for (let j = 0; j < finalized.length; j += 1) {
        if ((duplicateMask & (1 << j)) === 0 && finalized[j]!.id === tailId) {
          duplicateMask |= 1 << j;
        }
      }
      if (duplicateMask === allDuplicateMask) {
        return tail;
      }
    }
    if (duplicateMask === 0) {
      return [...tail, ...finalized];
    }
    const newItems: StreamItem[] = [];
    for (let j = 0; j < finalized.length; j += 1) {
      if ((duplicateMask & (1 << j)) === 0) {
        newItems.push(finalized[j]!);
      }
    }
    return [...tail, ...newItems];
  }

  const tailIds = new Set<string>();
  for (let i = 0; i < tail.length; i += 1) {
    tailIds.add(tail[i]!.id);
  }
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
}): boolean {
  const { head, incomingKind, event } = input;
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
  if (incomingKind === "assistant_message" && lastStreamable.kind === "assistant_message") {
    const incomingMessageId = getIncomingAssistantMessageId(event);
    return incomingMessageId !== undefined && lastStreamable.messageId !== incomingMessageId;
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
export function applyStreamEvent(params: {
  tail: StreamItem[];
  head: StreamItem[];
  event: AgentStreamEventPayload;
  timestamp: Date;
  source?: StreamUpdateSource;
  timelineCursor?: TimelinePosition;
  unmatchedUserMessageInsert?: "tail" | "head";
}): ApplyStreamEventResult {
  const { tail, head, event, timestamp } = params;
  const source = params.source ?? "live";
  const canonicalUserResult = applyCanonicalUserMessageEvent({
    tail,
    head,
    event,
    timestamp,
    source,
    timelineCursor: params.timelineCursor,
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
    })
  ) {
    flushHead();
  }

  const resumeIndex = getTailResumeIndex({
    timelineCursor: params.timelineCursor,
    incomingKind,
    event,
    nextHead,
    tail: nextTail,
    source,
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
      source,
      reservedItemIds,
      timelineCursor: params.timelineCursor,
    });
    if (reduced !== nextHead) {
      nextHead = reduced;
      changedHead = true;
    }
    return { tail: nextTail, head: nextHead, changedTail, changedHead };
  }

  // For non-streamable kinds or non-timeline events, apply to tail
  const reduced = reduceStreamUpdate(nextTail, event, timestamp, {
    source,
    timelineCursor: params.timelineCursor,
  });
  if (reduced !== nextTail) {
    nextTail = reduced;
    changedTail = true;
  }

  return { tail: nextTail, head: nextHead, changedTail, changedHead };
}

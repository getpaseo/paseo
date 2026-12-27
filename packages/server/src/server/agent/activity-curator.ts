import type { AgentProvider, AgentTimelineItem, ToolCallTimelineItem } from "./agent-sdk-types.js";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import { isLikelyExternalToolName } from "@getpaseo/protocol/tool-name-normalization";
import { legacyAgentNotificationToolCall } from "@getpaseo/protocol/paseo-tool-presentation/index";
import { isTimelineTurnTrigger } from "@getpaseo/protocol/timeline-turn";
import { buildToolCallDisplayModel } from "@getpaseo/protocol/tool-call-display";
import { projectTimelineRows, type ProjectedTimelineRow } from "./timeline-projection.js";
import type { TimelineEntry, TimelineHead, TimelineWalkBackOptions } from "./timeline/index.js";

const DEFAULT_MAX_ITEMS = 0;
const MAX_TOOL_INPUT_CHARS = 400;
const MAX_TOOL_SUMMARY_CHARS = 200;
export const MAX_FORK_CONTEXT_CHARS = 100_000;
const MAX_FORK_METADATA_CHARS = 1_000;
const FORK_HISTORY_OMITTED = "[Earlier chat history omitted]\n";
// A fork copies only these kinds.
const FORK_CONTEXT_KINDS: readonly AgentTimelineItem["type"][] = [
  "user_message",
  "assistant_message",
  "tool_call",
];

interface ActivityCuratorOptions {
  includeErrorNotifications?: boolean;
  maxItems?: number;
  labelAssistantMessages?: boolean;
  includeKinds?: readonly AgentTimelineItem["type"][];
  includeExternalToolInput?: boolean;
}

export interface ActivityEntry {
  text: string;
}

type TextAgentAttachment = Extract<AgentAttachment, { type: "text" }>;

function activityEntry(text: string): ActivityEntry {
  return { text };
}

function appendTextEntry(
  entries: ActivityEntry[],
  item: Extract<AgentTimelineItem, { type: "assistant_message" | "reasoning" }>,
  options?: ActivityCuratorOptions,
) {
  const text = item.text.trim();
  if (!text) return;
  let prefix = options?.labelAssistantMessages ? "[Assistant] " : "";
  if (item.type === "reasoning") prefix = "[Thought] ";
  entries.push(activityEntry(`${prefix}${text}`));
}

function formatToolInputJson(input: unknown): string | null {
  if (input === undefined) {
    return null;
  }
  try {
    const encoded = JSON.stringify(input);
    if (!encoded) {
      return null;
    }
    if (encoded.length <= MAX_TOOL_INPUT_CHARS) {
      return encoded;
    }
    return `${encoded.slice(0, MAX_TOOL_INPUT_CHARS)}...`;
  } catch {
    return null;
  }
}

function formatToolSummary(summary: string | undefined): string | null {
  if (typeof summary !== "string") {
    return null;
  }
  const normalized = summary.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return null;
  }
  if (normalized.length <= MAX_TOOL_SUMMARY_CHARS) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_TOOL_SUMMARY_CHARS - 3)}...`;
}

function inputFromUnknownDetail(
  detail: Extract<AgentTimelineItem, { type: "tool_call" }>["detail"],
): unknown {
  return detail.type === "unknown" ? detail.input : undefined;
}

export function projectAgentActivityItems(
  items: readonly AgentTimelineItem[],
): AgentTimelineItem[] {
  const rows = items.map((item, index) => ({
    seq: index + 1,
    timestamp: "",
    item,
  }));
  return projectTimelineRows({ rows, mode: "projected" }).map((entry) => entry.item);
}

function shouldIncludeItem(item: AgentTimelineItem, options?: ActivityCuratorOptions): boolean {
  if (
    item.type === "notification" &&
    (!options?.includeErrorNotifications || item.level !== "error")
  ) {
    return false;
  }
  if (!options?.includeKinds) {
    return true;
  }
  return options.includeKinds.includes(item.type);
}

function formatToolCallEntry(
  item: Extract<AgentTimelineItem, { type: "tool_call" }>,
  options?: ActivityCuratorOptions,
): ActivityEntry {
  const inputJson = formatToolInputJson(inputFromUnknownDetail(item.detail));
  const display = buildToolCallDisplayModel({
    name: item.name,
    mcp: item.mcp,
    status: item.status,
    error: item.error,
    detail: item.detail,
    metadata: item.metadata,
  });
  const displayName = display.displayName;
  const summary = formatToolSummary(display.summary);
  if (
    (options?.includeExternalToolInput ?? true) &&
    (item.mcp !== undefined || isLikelyExternalToolName(item.name)) &&
    inputJson
  ) {
    return activityEntry(`[${displayName}] ${inputJson}`);
  }
  return activityEntry(summary ? `[${displayName}] ${summary}` : `[${displayName}]`);
}

function appendBody(entries: ActivityEntry[], text: string | undefined) {
  const body = text?.trim();
  if (body) entries.push(activityEntry(body));
}

function appendToolCallEntries(
  entries: ActivityEntry[],
  item: ToolCallTimelineItem,
  options?: ActivityCuratorOptions,
) {
  if (item.agentMessage?.event === "message") {
    const sender = item.agentMessage.sender;
    entries.push(activityEntry(`[Message received] ${sender.title ?? sender.id}`));
    appendBody(entries, item.agentMessage.text);
    return;
  }
  const legacy = item.agentMessage ? legacyAgentNotificationToolCall(item.agentMessage) : null;
  const call = legacy ? { ...item, ...legacy } : item;
  entries.push(formatToolCallEntry(call, options));
  // A prompt the daemon delivered is read in full, like a person's prompt.
  if (isTimelineTurnTrigger(call) && call.detail.type === "plain_text")
    appendBody(entries, call.detail.text);
}

export function curateProjectedActivityEntries(
  items: readonly AgentTimelineItem[],
  options?: ActivityCuratorOptions,
): ActivityEntry[] {
  if (items.length === 0) {
    return [];
  }

  const maxItems = options?.maxItems ?? DEFAULT_MAX_ITEMS;
  const recentItems = maxItems > 0 && items.length > maxItems ? items.slice(-maxItems) : items;

  const entries: ActivityEntry[] = [];

  for (const item of recentItems) {
    if (!shouldIncludeItem(item, options)) {
      continue;
    }

    switch (item.type) {
      case "user_message":
        entries.push(activityEntry(`[User] ${item.text.trim()}`));
        break;
      case "assistant_message":
      case "reasoning":
        appendTextEntry(entries, item, options);
        break;
      case "tool_call":
        appendToolCallEntries(entries, item, options);
        break;
      case "todo":
        entries.push(activityEntry("[Tasks]"));
        for (const entry of item.items) {
          const checkbox = entry.completed ? "[x]" : "[ ]";
          const text = `- ${checkbox} ${entry.text}`;
          entries.push(activityEntry(text));
        }
        break;
      case "notification":
      case "error":
        entries.push(activityEntry(`[Error] ${item.message}`));
        break;
      case "compaction":
        // A compaction opens a marker when it starts and closes it when it ends.
        if (item.status === "completed") entries.push(activityEntry("[Compacted]"));
        break;
      case "provider_switch":
        entries.push(
          activityEntry(`[Switched provider: ${item.fromProvider} -> ${item.toProvider}]`),
        );
        break;
    }
  }

  return entries;
}

function curateAgentActivityEntries(
  timeline: AgentTimelineItem[],
  options?: ActivityCuratorOptions,
): ActivityEntry[] {
  const collapsed = projectAgentActivityItems(timeline);
  return curateProjectedActivityEntries(collapsed, options);
}

export const DEFAULT_AGENT_ACTIVITY_LIMIT = 200;
const AGENT_ACTIVITY_WALK_BATCH_SIZE = 200;

export function normalizeAgentActivityLimit(limit: number | undefined): number {
  return limit !== undefined && Number.isFinite(limit) && Math.floor(limit) > 0
    ? Math.floor(limit)
    : DEFAULT_AGENT_ACTIVITY_LIMIT;
}

function formatActivityEntries(entries: readonly ActivityEntry[]): string {
  return entries.length > 0
    ? entries.map((entry) => entry.text).join("\n")
    : "No activity to display.";
}

function formatActivityCountHeader(input: {
  shownProjected: number;
  totalProjected?: number;
  hasOlder: boolean;
  limit: number;
}): string {
  const { shownProjected, totalProjected, hasOlder, limit } = input;
  if (totalProjected !== undefined) {
    const noun = totalProjected === 1 ? "activity" : "activities";
    if (shownProjected < totalProjected) {
      return `Showing ${shownProjected} of ${totalProjected} ${noun} (limited to ${limit})`;
    }
    return `Showing all ${totalProjected} ${noun}`;
  }
  const noun = shownProjected === 1 ? "activity" : "activities";
  if (hasOlder) {
    return `Showing latest ${shownProjected} ${noun} (limited to ${limit}; older activities exist)`;
  }
  return `Showing all ${shownProjected} ${noun}`;
}

/**
 * Convert normalized agent timeline items into a concise text summary.
 */
export function curateAgentActivity(
  timeline: AgentTimelineItem[],
  options?: ActivityCuratorOptions,
): string {
  return formatActivityEntries(curateAgentActivityEntries(timeline, options));
}

export function formatRecentAgentActivity(input: {
  items: readonly AgentTimelineItem[];
  hasOlder: boolean;
  totalProjected: number;
  limit: number;
}): { updateCount: number; content: string };
export function formatRecentAgentActivity(input: {
  items: readonly AgentTimelineItem[];
  hasOlder: boolean;
  totalProjected?: number;
  limit: number;
}): { updateCount?: number; content: string };
export function formatRecentAgentActivity(input: {
  items: readonly AgentTimelineItem[];
  hasOlder: boolean;
  totalProjected?: number;
  limit: number;
}): { updateCount?: number; content: string } {
  const shownProjected = input.items.length;
  let exactTotal: number | undefined;
  if (input.totalProjected !== undefined) {
    exactTotal = Math.max(input.totalProjected, shownProjected);
  } else if (!input.hasOlder) {
    exactTotal = shownProjected;
  }
  const countHeader = formatActivityCountHeader({
    shownProjected,
    totalProjected: exactTotal,
    hasOlder: input.hasOlder,
    limit: input.limit,
  });
  const body = formatActivityEntries(curateProjectedActivityEntries(input.items));
  return {
    // COMPAT(timelineTotalCount): added in v0.22.5, remove after 2027-06-26 once remote daemons
    // emit totalCount on fetch_agent_timeline_response. When an older host truncates without
    // reporting totalCount, omit updateCount instead of reporting the window size as a total.
    ...(exactTotal !== undefined ? { updateCount: exactTotal } : {}),
    content: `${countHeader}\n\n${body}`,
  };
}

export async function summarizeRecentAgentActivity(input: {
  head: Pick<TimelineHead, "size" | "epoch" | "retirementCount">;
  walkBack: (options?: TimelineWalkBackOptions) => AsyncIterable<ProjectedTimelineRow>;
  limit?: number;
}): Promise<{ updateCount: number; content: string }> {
  const effectiveLimit = normalizeAgentActivityLimit(input.limit);
  const collected: ProjectedTimelineRow[] = [];
  const walkOptions: TimelineWalkBackOptions = {
    batchSize: Math.min(effectiveLimit, AGENT_ACTIVITY_WALK_BATCH_SIZE),
    expected: { epoch: input.head.epoch, retirementCount: input.head.retirementCount },
  };
  for await (const row of input.walkBack(walkOptions)) {
    collected.push(row);
    if (collected.length >= effectiveLimit) break;
  }
  collected.reverse();
  return formatRecentAgentActivity({
    items: collected.map((row) => row.item),
    hasOlder: collected.length < input.head.size,
    totalProjected: input.head.size,
    limit: effectiveLimit,
  });
}

interface ForkCursorBoundary {
  timelineEpoch: string;
  head?: Pick<TimelineHead, "epoch" | "retirementCount">;
  cursor: { epoch: string; seq: number };
}

/**
 * A tool call that started before the checkpoint and changed after it, such as background work
 * that outlives a reply. The projection keeps only its latest payload, so the fork copies it as
 * still running.
 */
function toolCallAtCheckpoint(item: ToolCallTimelineItem): ToolCallTimelineItem {
  return { ...item, status: "running", error: null };
}

function forkItemAtBoundary(
  row: ProjectedTimelineRow,
  boundarySeq: number | null,
): AgentTimelineItem | null {
  if (boundarySeq === null || row.seqEnd <= boundarySeq) {
    return row.item;
  }
  // Only tool calls and plugin cards fold later updates into an earlier row, and a fork doesn't
  // copy plugin cards. So the only row that spans the checkpoint and still reaches the fork is a
  // tool call.
  if (row.seqStart > boundarySeq || row.item.type !== "tool_call") {
    return null;
  }
  return toolCallAtCheckpoint(row.item);
}

function trimContextMetadata(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, MAX_FORK_METADATA_CHARS) : null;
}

function buildForkContextText(input: {
  body: string;
  agentTitle?: string | null;
  cwd?: string | null;
}): string {
  const header = ["Chat history from a previous Paseo agent."];
  const agentTitle = trimContextMetadata(input.agentTitle);
  const cwd = trimContextMetadata(input.cwd);
  if (agentTitle) {
    header.push(`Source agent: ${agentTitle}`);
  }
  if (cwd) {
    header.push(`Source directory: ${cwd}`);
  }
  return `<chat-history-summary>\n${header.join("\n")}\n\n${input.body}\n</chat-history-summary>`;
}

/**
 * Owns the single character-budget calculation and retained-item count for fork context curation.
 * Rows are fed newest-first as the timeline walks backward; once adding an entry would exceed
 * `budget`, older entries are omitted, any kept tail beyond the omission-banner budget is evicted
 * (or the single newest entry is middle-truncated), and the walk can stop immediately.
 */
class ForkContextBudget {
  private readonly kept: Array<{ text: string; rowId: number }> = [];
  private keptLength = 0;
  private visitedRows = 0;
  private nextRowId = 0;
  private omitted = false;
  private readonly omittedBudget: number;

  constructor(private readonly budget: number) {
    this.omittedBudget = budget - FORK_HISTORY_OMITTED.length;
  }

  get full(): boolean {
    return this.omitted;
  }

  /**
   * Number of selected items when the whole checkpoint fits in budget, or the exact number of
   * distinct items retained in the attachment after omission/eviction.
   */
  get itemCount(): number {
    if (!this.omitted) return this.visitedRows;
    const retained = new Set<number>();
    for (const entry of this.kept) retained.add(entry.rowId);
    return retained.size;
  }

  addRow(entries: readonly ActivityEntry[]): boolean {
    if (this.omitted) return false;
    this.nextRowId += 1;
    const rowId = this.nextRowId;
    if (entries.length === 0) {
      this.visitedRows += 1;
      return true;
    }
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      if (!this.addEntry(entries[index]!.text, rowId)) {
        return false;
      }
    }
    this.visitedRows += 1;
    return true;
  }

  private addEntry(text: string, rowId: number): boolean {
    const nextLength = this.keptLength + (this.kept.length > 0 ? 1 : 0) + text.length;
    if (nextLength <= this.budget) {
      this.kept.push({ text, rowId });
      this.keptLength = nextLength;
      return true;
    }

    this.omitted = true;
    const newest = this.kept[0] ?? { text, rowId };
    while (this.kept.length > 0 && this.keptLength > this.omittedBudget) {
      const dropped = this.kept.pop()!;
      this.keptLength -= dropped.text.length + (this.kept.length > 0 ? 1 : 0);
    }
    if (this.kept.length === 0) {
      const marker = "\n[Message truncated]\n";
      const available = Math.max(0, this.omittedBudget - marker.length);
      const head = Math.ceil(available / 2);
      const tail = available - head;
      this.kept.push({
        text: newest.text.slice(0, head) + marker + (tail > 0 ? newest.text.slice(-tail) : ""),
        rowId: newest.rowId,
      });
    }
    return false;
  }

  render(): string {
    if (this.kept.length === 0) return "No chat history to display.";
    const body = this.kept
      .map((entry) => entry.text)
      .toReversed()
      .join("\n");
    return this.omitted ? FORK_HISTORY_OMITTED + body : body;
  }
}

const FORK_CURATOR_OPTIONS: ActivityCuratorOptions = {
  maxItems: 0,
  labelAssistantMessages: true,
  includeKinds: FORK_CONTEXT_KINDS,
  includeExternalToolInput: false,
};

class ForkBoundaryState {
  boundarySeq: number | null;
  found: boolean;

  constructor(
    readonly cursor: { epoch: string; seq: number } | null,
    readonly messageId: string | null,
  ) {
    this.boundarySeq = cursor ? cursor.seq : null;
    this.found = !cursor && !messageId;
  }

  visit(row: ProjectedTimelineRow, budgetFull: boolean): "stop" | "skip" | "include" {
    if (this.cursor) {
      if (row.seqEnd === this.cursor.seq) {
        this.found = true;
      }
      if (budgetFull) return this.found ? "stop" : "skip";
      return "include";
    }
    if (this.messageId && !this.found) {
      if (row.item.type !== "assistant_message" || row.item.messageId !== this.messageId) {
        return "skip";
      }
      this.found = true;
      this.boundarySeq = row.seqEnd;
      return "include";
    }
    return budgetFull ? "stop" : "include";
  }
}

export async function buildAgentForkContextAttachment(input: {
  walkBack: (options?: TimelineWalkBackOptions) => AsyncIterable<ProjectedTimelineRow>;
  cursorBoundary?: ForkCursorBoundary | null;
  boundaryMessageId?: string | null;
  agentTitle?: string | null;
  cwd?: string | null;
}): Promise<{
  attachment: TextAgentAttachment;
  itemCount: number;
  boundaryCursor: { epoch: string; seq: number } | null;
  boundaryMessageId: string | null;
}> {
  const boundaryCursor = input.cursorBoundary?.cursor ?? null;
  const boundaryMessageId = input.boundaryMessageId?.trim() || null;
  if (
    input.cursorBoundary &&
    input.cursorBoundary.cursor.epoch !== input.cursorBoundary.timelineEpoch
  ) {
    throw new Error("Selected timeline position is no longer available.");
  }

  const metadata = { agentTitle: input.agentTitle, cwd: input.cwd };
  const budget = new ForkContextBudget(
    MAX_FORK_CONTEXT_CHARS - buildForkContextText({ body: "", ...metadata }).length,
  );
  const boundary = new ForkBoundaryState(boundaryCursor, boundaryMessageId);

  const walkOptions: TimelineWalkBackOptions = {
    ...(boundaryCursor ? { beforeSeq: boundaryCursor.seq + 1 } : {}),
    ...(input.cursorBoundary?.head ? { expected: input.cursorBoundary.head } : {}),
  };

  for await (const row of input.walkBack(walkOptions)) {
    const step = boundary.visit(row, budget.full);
    if (step === "stop") break;
    if (step === "skip") continue;

    const item = forkItemAtBoundary(row, boundary.boundarySeq);
    if (!item) continue;

    budget.addRow(curateProjectedActivityEntries([item], FORK_CURATOR_OPTIONS));
    if (budget.full && boundary.found) {
      break;
    }
  }

  if (!boundary.found) {
    throw new Error(
      boundaryCursor
        ? "Selected timeline position is no longer available."
        : "Selected assistant message is no longer available.",
    );
  }

  return {
    attachment: {
      type: "text",
      mimeType: "text/plain",
      contextKind: "chat_history",
      title: "Chat history",
      text: buildForkContextText({
        body: budget.render(),
        agentTitle: input.agentTitle,
        cwd: input.cwd,
      }),
    },
    itemCount: budget.itemCount,
    boundaryCursor,
    boundaryMessageId,
  };
}

export type ForkSource = NonNullable<TextAgentAttachment["forkSource"]>;

/** The source named by a fork's chat_history attachment, whose messages its new agent starts with. */
export function findForkSource(
  attachments: readonly AgentAttachment[] | undefined,
): ForkSource | null {
  for (const attachment of attachments ?? []) {
    if (attachment.type === "text" && attachment.contextKind === "chat_history") {
      if (attachment.forkSource) return attachment.forkSource;
    }
  }
  return null;
}

export type ForkInheritedItem = Extract<
  AgentTimelineItem,
  { type: "user_message" } | { type: "assistant_message" }
>;

export interface ForkInheritedEntry {
  item: ForkInheritedItem;
  timestamp: string;
  provider?: AgentProvider;
}

/**
 * The messages a fork copies into its new agent's timeline, and the cursor that pins them.
 *
 * Only user prompts (with their images) and assistant replies are copied, one reply per prompt. A
 * copied prompt drops its ids: it was never sent to the new agent's provider, and its rewind
 * belongs to the source. Walks the source timeline back from the boundary, so rows written after
 * it are never read.
 */
export async function selectForkInheritedHistory(input: {
  walkBack: (options?: TimelineWalkBackOptions) => AsyncIterable<ProjectedTimelineRow>;
  /** The source timeline's wire epoch, which a cursor must carry. */
  timelineEpoch: string;
  head?: Pick<TimelineHead, "epoch" | "retirementCount">;
  boundaryCursor?: { epoch: string; seq: number } | null;
  boundaryMessageId?: string | null;
}): Promise<{ entries: ForkInheritedEntry[]; cursor: { epoch: string; seq: number } }> {
  const boundaryCursor = input.boundaryCursor ?? null;
  const boundaryMessageId = boundaryCursor ? null : input.boundaryMessageId?.trim() || null;
  if (boundaryCursor && boundaryCursor.epoch !== input.timelineEpoch) {
    throw new Error("Selected timeline position is no longer available.");
  }
  let boundarySeq: number | null = boundaryCursor ? boundaryCursor.seq : null;
  const newestFirst: ForkInheritedEntry[] = [];
  const walkOptions: TimelineWalkBackOptions = {
    ...(boundaryCursor ? { beforeSeq: boundaryCursor.seq + 1 } : {}),
    ...(input.head ? { expected: input.head } : {}),
  };
  for await (const row of input.walkBack(walkOptions)) {
    if (boundarySeq === null) {
      if (!isForkBoundaryRow(row, boundaryMessageId)) continue;
      boundarySeq = row.seqEnd;
    }
    const entry = copyForkInheritedRow(row, boundarySeq);
    if (entry) newestFirst.push(entry);
  }
  if (boundaryMessageId && boundarySeq === null) {
    throw new Error("Selected assistant message is no longer available.");
  }
  return {
    entries: joinAdjacentReplies(newestFirst.toReversed()),
    cursor: { epoch: input.timelineEpoch, seq: boundarySeq ?? 0 },
  };
}

/** Without a cursor, the boundary is the named reply, or the newest row when none is named. */
function isForkBoundaryRow(row: ProjectedTimelineRow, boundaryMessageId: string | null): boolean {
  if (!boundaryMessageId) return true;
  return row.item.type === "assistant_message" && row.item.messageId === boundaryMessageId;
}

/** A row at or before the boundary, as a fork copies it; null when it is not copied. */
function copyForkInheritedRow(
  row: ProjectedTimelineRow,
  boundarySeq: number,
): ForkInheritedEntry | null {
  if (row.seqStart > boundarySeq) return null;
  // A prompt still being written at the cursor was not part of the forked conversation.
  if (row.item.type === "user_message" && row.seqEnd > boundarySeq) return null;
  const item = copyForkInheritedItem(row.item);
  if (!item) return null;
  return {
    item,
    timestamp: row.timestamp,
    ...(row.provider ? { provider: row.provider } : {}),
  };
}

/**
 * The copy drops the tool calls between a reply's messages. Joined, the messages stay one reply
 * instead of running together as one stream.
 */
function joinAdjacentReplies(oldestFirst: readonly ForkInheritedEntry[]): ForkInheritedEntry[] {
  const entries: ForkInheritedEntry[] = [];
  for (const entry of oldestFirst) {
    const previous = entries.at(-1);
    if (entry.item.type === "assistant_message" && previous?.item.type === "assistant_message") {
      previous.item = { ...entry.item, text: `${previous.item.text}\n\n${entry.item.text}` };
      continue;
    }
    entries.push(entry);
  }
  return entries;
}

/** A prompt or reply as a fork copies it; anything else is not copied. */
function copyForkInheritedItem(item: AgentTimelineItem): ForkInheritedItem | null {
  if (item.type === "user_message") {
    // The daemon stamps uploaded images on prompt rows; the provider-facing type omits them.
    const images =
      "images" in item && Array.isArray(item.images) && item.images.length > 0 ? item.images : null;
    return {
      type: "user_message",
      text: item.text,
      ...(images ? { images } : {}),
      ...(item.author ? { author: item.author } : {}),
    };
  }
  if (item.type === "assistant_message" && item.text.trim()) {
    return {
      type: "assistant_message",
      text: item.text,
      ...(item.messageId ? { messageId: item.messageId } : {}),
    };
  }
  return null;
}

/**
 * The history a fork's new agent starts with: the copied messages, closed by a fork marker. The
 * marker is a `provider_switch` row, so the copied messages form a previous segment: rewind,
 * provider-history reconciliation and tool-call identities treat them as the source's turns.
 * Nothing is seeded when there is nothing to copy.
 */
export function buildForkInheritedTimeline(input: {
  entries: readonly ForkInheritedEntry[];
  sourceAgentId: string;
  fromProvider: AgentProvider;
  fromModel: string | null;
  toProvider: AgentProvider;
  toModel: string | null;
  timestamp: string;
}): TimelineEntry[] {
  if (input.entries.length === 0) return [];
  const charCount = input.entries.reduce((total, entry) => total + entry.item.text.length, 0);
  return [
    ...input.entries,
    {
      item: {
        type: "provider_switch",
        fromProvider: input.fromProvider,
        toProvider: input.toProvider,
        fromModel: input.fromModel,
        toModel: input.toModel,
        context: {
          includedItems: input.entries.length,
          truncated: false,
          charCount,
          // Readers require a positive budget; a fork copies without one.
          budgetChars: Math.max(charCount, 1),
        },
        fork: { sourceAgentId: input.sourceAgentId },
      },
      provider: input.toProvider,
      timestamp: input.timestamp,
    },
  ];
}

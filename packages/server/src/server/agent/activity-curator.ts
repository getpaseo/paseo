import type { AgentTimelineItem, ToolCallTimelineItem } from "./agent-sdk-types.js";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import { isLikelyExternalToolName } from "@getpaseo/protocol/tool-name-normalization";
import { legacyAgentNotificationToolCall } from "@getpaseo/protocol/paseo-tool-presentation/index";
import { isTimelineTurnTrigger } from "@getpaseo/protocol/timeline-turn";
import { buildToolCallDisplayModel } from "@getpaseo/protocol/tool-call-display";
import {
  isAssistantStreamInterruption,
  projectTimelineRows,
  type ProjectedTimelineRow,
} from "./timeline-projection.js";
import type { TimelineHead, TimelineWalkBackOptions } from "./timeline/index.js";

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
  /**
   * Keep agent IDs out of the text. A copied history that names a worker by ID is enough for a
   * new agent to address that live worker, so history hides the ID and keeps only a readable label.
   */
  redactAgentIds?: boolean;
}

/** Stands in for an agent ID when a reader must not be able to address the agent by it. */
const REDACTED_AGENT_LABEL = "another agent";

/** Matches the agent ID a generated notice names in its status line, e.g. `Agent agt_x (Title) finished.` */
const NOTICE_AGENT_ID = /\bagent ([^\s()]+) \(/gi;

/**
 * Replaces every agent ID a delivered notice names: one the caller knows, and any the daemon's
 * generated notification body repeats in its status line or in permission-request JSON.
 */
function redactAgentIdsInText(text: string, knownIds: readonly string[]): string {
  const ids = new Set(knownIds.filter((id) => id.length > 0));
  for (const match of text.matchAll(NOTICE_AGENT_ID)) {
    const id = match[1];
    if (id) ids.add(id);
  }
  let redacted = text;
  for (const id of ids) {
    if (!redacted.includes(id)) continue;
    redacted = redacted.split(id).join(REDACTED_AGENT_LABEL);
  }
  return redacted;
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

/**
 * For a reader walking history newest page first: give it each older page, and it returns how many
 * projected entries no older row can change. Only text joins older rows: while the oldest entry
 * read so far is text, it and the notices before it stay open and are projected again.
 */
export function createSettledActivityCounter(): (olderItems: AgentTimelineItem[]) => number {
  let open: AgentTimelineItem[] = [];
  let settled = 0;
  return (olderItems) => {
    const projected = projectAgentActivityItems(olderItems.concat(open));
    const oldest = projected.findIndex((item) => !isAssistantStreamInterruption(item));
    const type = projected[oldest]?.type;
    const canJoin = type === "assistant_message" || type === "reasoning";
    open = canJoin ? projected.slice(0, oldest + 1) : [];
    settled += projected.length - open.length;
    return settled;
  };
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
    // A blank title keeps a Paseo call from falling back to the target agent's ID.
    ...(options?.redactAgentIds ? { targetAgentTitle: "" } : {}),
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

/**
 * Calls the daemon projects from a delivered agent message. Their plain_text label is the
 * sender's title, or else its ID, and the row no longer says which one it got.
 */
const DELIVERED_AGENT_NOTICE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "agent_message",
  "agent_finished",
  "agent_errored",
  "agent_needs_permission",
  "agent_closed",
]);

/** Drops the notice's sender label, which may be the sender's ID. */
function withoutNoticeLabel(item: ToolCallTimelineItem): ToolCallTimelineItem {
  if (item.detail.type !== "plain_text") return item;
  return { ...item, detail: { ...item.detail, label: REDACTED_AGENT_LABEL } };
}

function appendToolCallEntries(
  entries: ActivityEntry[],
  item: ToolCallTimelineItem,
  options?: ActivityCuratorOptions,
) {
  if (item.agentMessage?.event === "message") {
    const sender = item.agentMessage.sender;
    const senderName = sender.title ?? (options?.redactAgentIds ? REDACTED_AGENT_LABEL : sender.id);
    entries.push(activityEntry(`[Message received] ${senderName}`));
    appendBody(
      entries,
      options?.redactAgentIds
        ? redactAgentIdsInText(item.agentMessage.text, [sender.id])
        : item.agentMessage.text,
    );
    return;
  }
  const legacy = item.agentMessage ? legacyAgentNotificationToolCall(item.agentMessage) : null;
  const call = legacy ? { ...item, ...legacy } : item;
  const shown =
    options?.redactAgentIds && DELIVERED_AGENT_NOTICE_TOOL_NAMES.has(call.name)
      ? withoutNoticeLabel(call)
      : call;
  entries.push(formatToolCallEntry(shown, options));
  // A prompt the daemon delivered is read in full, like a person's prompt.
  if (isTimelineTurnTrigger(shown) && shown.detail.type === "plain_text") {
    const body = shown.detail.text;
    appendBody(
      entries,
      options?.redactAgentIds && body
        ? redactAgentIdsInText(body, call.agentMessage ? [call.agentMessage.sender.id] : [])
        : body,
    );
  }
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
  // Copied history must not hand a new agent a live worker's ID to subscribe to.
  redactAgentIds: true,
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

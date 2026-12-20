import type { AgentTimelineItem } from "../../../agent-sdk-types.js";
import { normalizeProviderReplayTimestamp } from "../../../provider-history-timestamps.js";
import type { ProviderSubagentStatus } from "../../../provider-subagents/store.js";
import { isClaudeInterruptPlaceholderText } from "../interrupt-placeholder.js";
import { resolveObservedClaudeModelId } from "../models.js";
import { isClaudeSubagentHandbackToolName } from "../subagent-handback.js";
import type { ClaudeRestoredSubagent } from "./live-source.js";
import type { SubagentObservation } from "./observation.js";
import { buildClaudeSubagentSubtitle, type ClaudeSubagentUsage } from "./presentation.js";

/**
 * Rebuilds subagent observations from a persisted session, producing the same vocabulary the
 * live task-protocol source produces. Identical observations in means identical descriptor
 * state out, so a fact is derived once for both paths rather than once per path.
 *
 * Claude Code writes each subagent as `<session>/subagents/agent-<agentId>.jsonl` beside an
 * `agent-<agentId>.meta.json`. The meta file carries the Task `tool_use_id`, which is the same
 * canonical id the live stream uses — it is the bridge that lets the two paths agree.
 */

export interface ClaudeSubagentMeta {
  agentType?: string;
  description?: string;
  toolUseId?: string;
  spawnDepth?: number;
  /** Claude Code sets this once the child's run has ended. */
  finished?: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse a sidecar meta file. This is undocumented Claude Code internals, so every field is
 * optional and a malformed file is indistinguishable from an absent one: callers fall back to
 * the parent-transcript derivation rather than losing the subagent.
 */
export function parseClaudeSubagentMeta(contents: string): ClaudeSubagentMeta | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) return null;
  const meta: ClaudeSubagentMeta = {};
  let hasAnyField = false;
  if (typeof parsed.agentType === "string") {
    meta.agentType = parsed.agentType;
    hasAnyField = true;
  }
  if (typeof parsed.description === "string") {
    meta.description = parsed.description;
    hasAnyField = true;
  }
  if (typeof parsed.toolUseId === "string") {
    meta.toolUseId = parsed.toolUseId;
    hasAnyField = true;
  }
  if (typeof parsed.spawnDepth === "number" && Number.isFinite(parsed.spawnDepth)) {
    meta.spawnDepth = parsed.spawnDepth;
    hasAnyField = true;
  }
  if (typeof parsed.finished === "boolean") {
    meta.finished = parsed.finished;
    hasAnyField = true;
  }
  return hasAnyField ? meta : null;
}

export interface ClaudeReplayEntry {
  type?: unknown;
  agentId?: unknown;
  timestamp?: unknown;
  /** Claude Code stamps the active effort on each assistant entry. */
  effort?: unknown;
  message?: { content?: unknown; [key: string]: unknown };
  [key: string]: unknown;
}

/**
 * Last-observed model and effort from a subagent's own assistant entries.
 *
 * Effort is replay-only: the SDK's live assistant message does not carry it, and it can be
 * silently downgraded for the selected model, so any live value would be a guess.
 */
function readRuntime(entry: ClaudeReplayEntry): { model?: string; effort?: string } {
  if (entry.type !== "assistant") return {};
  const effort = typeof entry.effort === "string" ? entry.effort.trim() : "";
  const rawModel = entry.message?.model;
  const model = resolveObservedClaudeModelId(typeof rawModel === "string" ? rawModel : undefined);
  return { ...(effort ? { effort } : {}), ...(model ? { model } : {}) };
}

/**
 * The one number the live path calls `total_tokens`.
 *
 * This is not a guess. Claude Code 2.1.220 finalizes a subagent by summing the usage block of the
 * LAST assistant message — `input + (cache_creation ?? 0) + (cache_read ?? 0) + output` — and ships
 * that as `usage.total_tokens` on `task_notification`; `task_progress` reports the same sum from
 * the live tracker as it climbs. So it is a context-size reading at the final turn, not a
 * cumulative spend across turns, which is why a small subagent reports a number in the tens of
 * thousands: the reused prompt cache dominates it. Summing per-entry usage instead would multiply
 * the cached prefix by the turn count and report a number several times larger than the live path.
 */
export function readTotalTokens(raw: unknown): number | undefined {
  if (!isPlainRecord(raw)) return undefined;
  let total = 0;
  let hasAnyCounter = false;

  const inputTokens = raw.input_tokens;
  if (typeof inputTokens === "number" && Number.isFinite(inputTokens)) {
    total += inputTokens;
    hasAnyCounter = true;
  }
  const cacheCreationTokens = raw.cache_creation_input_tokens;
  if (typeof cacheCreationTokens === "number" && Number.isFinite(cacheCreationTokens)) {
    total += cacheCreationTokens;
    hasAnyCounter = true;
  }
  const cacheReadTokens = raw.cache_read_input_tokens;
  if (typeof cacheReadTokens === "number" && Number.isFinite(cacheReadTokens)) {
    total += cacheReadTokens;
    hasAnyCounter = true;
  }
  const outputTokens = raw.output_tokens;
  if (typeof outputTokens === "number" && Number.isFinite(outputTokens)) {
    total += outputTokens;
    hasAnyCounter = true;
  }

  // An object with none of the four counters is not a usage block; reporting 0 would claim the
  // subagent spent nothing.
  return hasAnyCounter ? total : undefined;
}

/**
 * Token context of a subagent's run, recovered from its own transcript.
 *
 * Descriptors are in-memory and dropped when the agent closes, so without this a reopened agent
 * permanently loses its children's counters. The live path gets these numbers handed to it by
 * Claude Code; here they are re-derived to match those definitions:
 *
 * The last assistant entry's summed usage matches Claude Code's live `total_tokens` definition.
 */
function readUsage(entry: ClaudeReplayEntry): ClaudeSubagentUsage | null {
  if (entry.type !== "assistant") return null;
  const totalTokens = readTotalTokens(entry.message?.usage);
  return totalTokens === undefined ? null : { totalTokens };
}

export interface ClaudeReplaySubagentInput {
  agentId: string;
  meta: ClaudeSubagentMeta | null;
  entries: Iterable<ClaudeReplayEntry> | AsyncIterable<ClaudeReplayEntry>;
  /** Task declarations made by this subagent, used to attach its direct children. */
  parentFacts?: ClaudeReplayParentFacts;
}

export interface ClaudeReplayParentFacts {
  /** Task `tool_use` id -> identity declared in the parent's tool input. */
  toolCalls: ReadonlyMap<string, { title?: string; description?: string }>;
  /** agentId -> tool call, recovered by scraping tool-result text. Legacy fallback only. */
  linksByAgentId: ReadonlyMap<string, { toolCallId: string }>;
  /**
   * Task `tool_use` id -> outcome, whichever way the child was linked. A background launch has
   * none: its immediate result only says the child started.
   */
  outcomesByToolCallId: ReadonlyMap<string, { status: ProviderSubagentStatus }>;
}

interface ParentLink {
  id: string;
  toolCallId: string;
  /** Terminal status recorded by the parent, or null when its Task has no outcome yet. */
  status: ProviderSubagentStatus | null;
}

/**
 * Resolve a child only when the parent transcript declares the corresponding Task.
 *
 * `meta.toolUseId` is authoritative for identity — it is the same id the live stream keys on. The
 * legacy path scrapes `agentId:` out of stringified tool-result content, which both misses the link
 * when the parent's tool_result is absent and matches unrelated text — on a real five-subagent
 * session it produced eight ids, inventing `z`, `string`, and `update`. It stays only as a fallback
 * for sessions recorded before the meta file existed.
 *
 * ```
 * meta.toolUseId matches a parent Task?
 * ├─ yes → use it and the parent's outcome, when present
 * └─ no  → a legacy scraped agentId link matches a parent Task?
 *           ├─ yes → use it and its recorded outcome
 *           └─ no  → drop it; live never declared this child either
 * ```
 *
 * Claude writes grandchildren and skill-owned sidechains beside direct children. Admitting those
 * without a parent Task creates replay-only rows with no identity or lifecycle source. Filtering
 * here keeps live and replay on the same declaration boundary.
 */
function resolveParentLink(
  subagent: ClaudeReplaySubagentInput,
  parent: ClaudeReplayParentFacts,
): ParentLink | null {
  const metaToolUseId = subagent.meta?.toolUseId?.trim();
  const toolCallId =
    metaToolUseId && parent.toolCalls.has(metaToolUseId)
      ? metaToolUseId
      : parent.linksByAgentId.get(subagent.agentId)?.toolCallId;
  if (!toolCallId || !parent.toolCalls.has(toolCallId)) return null;

  const status = parent.outcomesByToolCallId.get(toolCallId)?.status ?? null;
  return { id: toolCallId, toolCallId, status };
}

/**
 * The parent's tool input is the same identity source the live path reads; meta.json contributes
 * provider details only after that declaration has admitted the child.
 */
function declareSubagent(
  subagent: ClaudeReplaySubagentInput,
  link: ParentLink,
  toolCall: { title?: string; description?: string } | undefined,
  parentSubagentId: string | undefined,
  firstTimestamp: string | null,
): SubagentObservation {
  const title = toolCall?.title ?? subagent.meta?.agentType;
  const description = toolCall?.description ?? subagent.meta?.description;
  return {
    kind: "declared",
    id: link.id,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(link.toolCallId ? { toolCallId: link.toolCallId } : {}),
    ...(parentSubagentId ? { parentSubagentId } : {}),
    ...(firstTimestamp ? { timestamp: firstTimestamp } : {}),
  };
}

function observeSubtitle(
  link: ParentLink,
  title: string | undefined,
  runtime: { model?: string; effort?: string },
  usage: ClaudeSubagentUsage | null,
  timestamp: string | null,
): SubagentObservation | null {
  const hasDetails =
    runtime.model !== undefined ||
    runtime.effort !== undefined ||
    (usage?.totalTokens !== undefined && usage.totalTokens > 0);
  if (!hasDetails) return null;
  const subtitle = buildClaudeSubagentSubtitle({
    title,
    ...runtime,
    ...(usage ? { usage } : {}),
  });
  if (!subtitle) return null;
  return {
    kind: "subtitle",
    id: link.id,
    subtitle,
    ...(timestamp ? { timestamp } : {}),
  };
}

async function observeSubagent(
  subagent: ClaudeReplaySubagentInput,
  parent: ClaudeReplayParentFacts,
  convertEntry: (entry: ClaudeReplayEntry) => AgentTimelineItem[] | Promise<AgentTimelineItem[]>,
  toolOwners: Map<string, string>,
  restored: ClaudeRestoredSubagent[],
  parentSubagentId?: string,
): Promise<SubagentObservation[]> {
  const link = resolveParentLink(subagent, parent);
  if (!link) return [];
  const toolCall = parent.toolCalls.get(link.toolCallId);
  const timeline: SubagentObservation[] = [];
  const runtime: { model?: string; effort?: string } = {};
  let usage: ClaudeSubagentUsage | null = null;
  let firstTimestamp: string | null = null;
  let lastTimestamp: string | null = null;
  let seenEntry = false;
  let childTail: ChildTail = { status: null, handback: null };

  // Consume each source once for presentation and timeline; keep no raw transcript records.
  for await (const entry of subagent.entries) {
    const timestamp = normalizeProviderReplayTimestamp(entry.timestamp);
    if (!seenEntry) firstTimestamp = timestamp;
    seenEntry = true;
    lastTimestamp = timestamp;
    Object.assign(runtime, readRuntime(entry));
    usage = readUsage(entry) ?? usage;
    childTail = readChildTail(entry, childTail);
    recordReplayToolOwners(toolOwners, entry, link.id);
    for (const item of await convertEntry(entry)) {
      timeline.push({ kind: "timeline", id: link.id, item, ...(timestamp ? { timestamp } : {}) });
    }
  }
  const observations = [
    declareSubagent(subagent, link, toolCall, parentSubagentId, firstTimestamp),
  ];
  const title = toolCall?.title ?? subagent.meta?.agentType;
  // The agentId is the task_id Claude resumes this child under, so live can find it again.
  restored.push({
    taskId: subagent.agentId,
    id: link.id,
    presentation: { ...(title ? { title } : {}), ...runtime, ...(usage ? { usage } : {}) },
  });
  const subtitle = observeSubtitle(link, title, runtime, usage, lastTimestamp);
  if (subtitle) observations.push(subtitle);
  for (const observation of timeline) observations.push(observation);
  const terminalStatus = link.status ?? readChildOutcome(childTail, subagent.meta);
  if (terminalStatus) {
    observations.push({
      kind: "status",
      id: link.id,
      status: terminalStatus,
      ...(lastTimestamp ? { timestamp: lastTimestamp } : {}),
    });
  }
  return observations;
}

/**
 * What the child's transcript ends on. `handback` is set while its last act was a
 * `SubagentHandback` call: Claude Code ends an auto-mode child's run with that call, so the last
 * assistant entry has `stop_reason: "tool_use"` and never `"end_turn"`.
 */
interface ChildTail {
  status: ProviderSubagentStatus | null;
  handback: { callId: string; delivered: boolean } | null;
}

/** Advance the child's tail without retaining transcript entries. */
function readChildTail(entry: ClaudeReplayEntry, previous: ChildTail): ChildTail {
  if (entry.type === "assistant") {
    if (entry.message?.stop_reason === "end_turn") return { status: "completed", handback: null };
    const callId = readHandbackCallId(entry.message?.content);
    return { status: null, handback: callId ? { callId, delivered: false } : null };
  }
  if (entry.type !== "user") return previous;
  const texts = readUserTexts(entry);
  if (texts.length === 0) return markHandbackDelivered(entry, previous);
  return {
    status: texts.some(isClaudeInterruptPlaceholderText) ? "canceled" : null,
    handback: null,
  };
}

function readHandbackCallId(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (
      block?.type === "tool_use" &&
      isClaudeSubagentHandbackToolName(block.name) &&
      typeof block.id === "string"
    )
      return block.id;
  }
  return null;
}

/** A handback whose result is an error did not hand anything back. */
function markHandbackDelivered(entry: ClaudeReplayEntry, previous: ChildTail): ChildTail {
  const { handback } = previous;
  const content = entry.message?.content;
  if (!handback || !Array.isArray(content)) return previous;
  const result = content.find(
    (block) => block?.type === "tool_result" && block.tool_use_id === handback.callId,
  );
  if (!result) return previous;
  return { ...previous, handback: { ...handback, delivered: result.is_error !== true } };
}

/**
 * A child whose run ended on a delivered handback is complete once its sidecar says it finished.
 * The parent normally records that as a task notification, but it has none when the session
 * ended before Claude wrote it.
 */
function readChildOutcome(
  tail: ChildTail,
  meta: ClaudeSubagentMeta | null,
): ProviderSubagentStatus | null {
  if (tail.status) return tail.status;
  return meta?.finished === true && tail.handback?.delivered === true ? "completed" : null;
}

/** Tool results carry no user text and do not change the child's terminal status. */
function readUserTexts(entry: ClaudeReplayEntry): string[] {
  const content = entry.message?.content;
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block: { type?: unknown; text?: unknown } | null) =>
    block?.type === "text" && typeof block.text === "string" ? [block.text] : [],
  );
}

function recordReplayToolOwners(
  owners: Map<string, string>,
  entry: ClaudeReplayEntry,
  subagentId: string,
): void {
  if (entry.type !== "assistant" || !Array.isArray(entry.message?.content)) return;
  for (const block of entry.message.content) {
    if (block?.type === "tool_use" && typeof block.id === "string")
      owners.set(block.id, subagentId);
  }
}

export async function observeReplaySubagents(input: {
  subagents: readonly ClaudeReplaySubagentInput[];
  parent: ClaudeReplayParentFacts;
  convertEntry: (entry: ClaudeReplayEntry) => AgentTimelineItem[] | Promise<AgentTimelineItem[]>;
}): Promise<{
  observations: SubagentObservation[];
  toolOwners: ReadonlyMap<string, string>;
  restored: readonly ClaudeRestoredSubagent[];
}> {
  const observations: SubagentObservation[] = [];
  const toolOwners = new Map<string, string>();
  const restored: ClaudeRestoredSubagent[] = [];
  const unresolved = [...input.subagents].sort(
    (left, right) => (left.meta?.spawnDepth ?? 1) - (right.meta?.spawnDepth ?? 1),
  );
  const resolvedParents = new Map<string, ClaudeReplayParentFacts>();

  // Claude stores every descendant beside the root transcript. Resolve one generation at a
  // time: a child is admitted only when its tool id is declared by a transcript whose own parent
  // has already been proven. This preserves the old boundary against unrelated ambient sidecars.
  let madeProgress = true;
  while (unresolved.length > 0 && madeProgress) {
    madeProgress = false;
    for (let index = unresolved.length - 1; index >= 0; index--) {
      const subagent = unresolved[index];
      if (!subagent) continue;
      const resolved = resolveReplayOwner(subagent, input.parent, resolvedParents);
      if (!resolved) continue;
      const { ownerId, parent, link } = resolved;

      // Only proven descendants may own notifications; ambient sidecars cannot claim them.
      for (const observation of await observeSubagent(
        subagent,
        parent,
        input.convertEntry,
        toolOwners,
        restored,
        ownerId,
      )) {
        observations.push(observation);
      }
      if (subagent.parentFacts) resolvedParents.set(link.id, subagent.parentFacts);
      unresolved.splice(index, 1);
      madeProgress = true;
    }
  }
  return { observations, toolOwners, restored };
}

function resolveReplayOwner(
  subagent: ClaudeReplaySubagentInput,
  rootParent: ClaudeReplayParentFacts,
  resolvedParents: ReadonlyMap<string, ClaudeReplayParentFacts>,
): {
  ownerId?: string;
  parent: ClaudeReplayParentFacts;
  link: NonNullable<ReturnType<typeof resolveParentLink>>;
} | null {
  const rootLink = resolveParentLink(subagent, rootParent);
  if (rootLink) return { parent: rootParent, link: rootLink };

  for (const [ownerId, parent] of resolvedParents) {
    const link = resolveParentLink(subagent, parent);
    if (link) return { ownerId, parent, link };
  }
  return null;
}

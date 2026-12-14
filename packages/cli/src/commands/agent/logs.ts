import { Command } from "commander";
import { connectToDaemon } from "../../utils/client.js";
import {
  awaitSubscriptionReadyOrStop,
  createStopWatcher,
  rethrowCommandOrDisconnectError,
} from "../../utils/wait-for-stop.js";
import type { CommandError, CommandOptions } from "../../output/index.js";
import {
  fetchLiveTimelineHistory,
  fetchProjectedTimelineItems,
  LIVE_HISTORY_FETCH_TIMEOUT_MS,
} from "../../utils/timeline.js";
import type {
  DaemonClient,
  FetchAgentTimelineCursor,
  FetchAgentTimelinePayload,
} from "@getpaseo/client/internal/daemon-client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import {
  curateAgentActivity,
  curateProjectedActivityEntries,
  projectAgentActivityItems,
} from "@getpaseo/server/agent-activity";

export function addLogsOptions(cmd: Command): Command {
  return cmd
    .description("View agent activity/timeline")
    .argument("<id>", "Agent ID (or prefix)")
    .option("-f, --follow", "Follow log output (streaming)")
    .option("--tail <n>", "Show last n entries")
    .option("--filter <type>", "Filter by event type (tools, text, errors, permissions)")
    .option("--since <time>", "Show logs since timestamp");
}

export interface AgentLogsOptions extends CommandOptions {
  follow?: boolean;
  tail?: string;
  filter?: string;
  since?: string;
}

// Logs command returns void - it outputs directly to console
export type AgentLogsResult = void;

export const NO_ACTIVITY_MESSAGE = "No activity to display.";

interface FetchAgentTimelineItemsOptions {
  timeoutMs?: number;
  sinceTimestampMs?: number;
}

export type FollowLogsClient = Pick<
  DaemonClient,
  "subscribeConnectionStatus" | "fetchAgentTimeline" | "subscribeAgentTimeline" | "close"
>;

export interface FollowModeInput {
  client: FollowLogsClient;
  agentId: string;
  options: AgentLogsOptions;
  sinceTimestampMs: number | undefined;
  signal?: AbortSignal;
}

export async function fetchAgentTimelineItems(
  client: DaemonClient,
  agentId: string,
  options?: FetchAgentTimelineItemsOptions,
): Promise<AgentTimelineItem[]> {
  return fetchProjectedTimelineItems({
    client,
    agentId,
    timeoutMs: options?.timeoutMs,
    sinceTimestampMs: options?.sinceTimestampMs,
  });
}

function validateTimelinePage(
  page: FetchAgentTimelinePayload,
  cursor?: FetchAgentTimelineCursor,
): void {
  const start = page.startCursor;
  if (
    (page.hasOlder && !start) ||
    (start &&
      (start.epoch !== page.epoch ||
        !Number.isSafeInteger(start.seq) ||
        start.seq <= 0 ||
        (page.entries[0] !== undefined && start.seq > page.entries[0].seqStart) ||
        (cursor && start.seq >= cursor.seq)))
  ) {
    throw new Error("Invalid timeline cursor while reading history.");
  }
}

const MAX_TAIL_PAGE_ROWS = 500;
// Extra projected item collected past the tail while older pages remain, so
// the curated transcript's slice(-tailCount) drops a possibly fragmentary
// first item. The opening window also adds this many raw rows (see below).
const TAIL_HEADROOM = 1;

function nextPageLimit(input: {
  tailCount: number | undefined;
  pageLimit: number;
  count: number;
  tailWindow: number;
  projectForTail: boolean;
}): number {
  if (input.tailCount === undefined) return input.pageLimit;
  if (!input.projectForTail) {
    return Math.min(input.pageLimit, Math.max(1, input.tailCount - input.count));
  }
  return Math.min(input.pageLimit, Math.max(1, input.tailWindow));
}

function hasCollectedTail(input: {
  hasOlder: boolean;
  tailCount: number | undefined;
  projectForTail: boolean;
  projectedCount: number | undefined;
  count: number;
}): boolean {
  if (!input.hasOlder) return true;
  if (input.tailCount === undefined) return false;
  if (input.projectForTail) {
    // While older pages remain, collect one projected item past the tail: the
    // first entry of a page can be a fragment of a merged message, and the
    // final transcript keeps only the last `tailCount` items.
    return (input.projectedCount as number) > input.tailCount;
  }
  return input.count >= input.tailCount;
}

function projectedCountOf(pages: AgentTimelineItem[][]): number {
  return projectAgentActivityItems(pages.toReversed().flat()).length;
}

// Kept as a helper so fetchOneShotTimelineItems stays within the lint
// complexity limit.
function assertPageEpoch(page: FetchAgentTimelinePayload, epoch: string | undefined): string {
  if (page.reset || page.staleCursor || page.gap || (epoch !== undefined && page.epoch !== epoch)) {
    throw new Error("Timeline changed while reading history; retry the command.");
  }
  return page.epoch;
}

export async function fetchOneShotTimelineItems(
  client: Pick<DaemonClient, "fetchAgentTimeline">,
  agentId: string,
  sinceTimestampMs: number | undefined,
  tailCount: number | undefined,
  projectForTail: boolean = false,
): Promise<AgentTimelineItem[]> {
  if (tailCount === 0) return [];
  const pages: AgentTimelineItem[][] = [];
  let cursor: FetchAgentTimelineCursor | undefined;
  let epoch: string | undefined;
  let count = 0;
  let projectedCount: number | undefined;
  let pageLimit = projectForTail ? MAX_TAIL_PAGE_ROWS : 200;
  let tailWindow = tailCount === undefined ? pageLimit : tailCount + TAIL_HEADROOM;
  for (;;) {
    const limit = nextPageLimit({ tailCount, pageLimit, count, tailWindow, projectForTail });
    let page: FetchAgentTimelinePayload;
    try {
      page = await client.fetchAgentTimeline(agentId, {
        direction: cursor ? "before" : "tail",
        ...(cursor ? { cursor } : {}),
        limit,
        projection: "projected",
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "Logical message too large") throw error;
      if (limit === 1)
        throw new Error("A timeline page exceeds the transport size limit even at limit 1.", {
          cause: error,
        });
      pageLimit = Math.max(1, Math.floor(limit / 2));
      continue;
    }
    epoch = assertPageEpoch(page, epoch);
    validateTimelinePage(page, cursor);
    const entries = page.entries.filter(
      (entry) => sinceTimestampMs === undefined || Date.parse(entry.timestamp) >= sinceTimestampMs,
    );
    pages.push(entries.map((entry) => entry.item));
    count += entries.length;
    if (projectForTail && tailCount !== undefined) {
      projectedCount = projectedCountOf(pages);
    }
    if (
      hasCollectedTail({
        hasOlder: page.hasOlder,
        tailCount,
        projectForTail,
        projectedCount,
        count,
      })
    )
      break;
    tailWindow = Math.min(MAX_TAIL_PAGE_ROWS, tailWindow * 2);
    cursor = page.startCursor ?? undefined;
  }
  return pages.toReversed().flat();
}

export function formatAgentActivityTranscript(
  timelineItems: AgentTimelineItem[],
  tailCount?: number,
): string {
  if (tailCount === 0) {
    return "";
  }
  return curateAgentActivity(
    timelineItems,
    tailCount !== undefined ? { maxItems: tailCount } : undefined,
  );
}

/**
 * Picks the items `--tail` keeps, the same way the transcript does: the last n
 * timeline items, before any of them are dropped from the curated view.
 */
function selectTailItems(
  timelineItems: AgentTimelineItem[],
  tailCount?: number,
): AgentTimelineItem[] {
  if (tailCount === undefined) {
    return timelineItems;
  }
  if (tailCount === 0) {
    return [];
  }
  return timelineItems.slice(-tailCount);
}

function formatAgentLogsJson(
  agentId: string,
  timelineItems: AgentTimelineItem[],
  tailCount?: number,
): string {
  return JSON.stringify({ agentId, items: selectTailItems(timelineItems, tailCount) }, null, 2);
}

function usesJsonOutput(options: AgentLogsOptions): boolean {
  return options.json === true || options.format?.trim().toLowerCase() === "json";
}

/**
 * For plain-text `--tail`, the daemon already pages by projected rows, so the
 * client can stop after collecting enough projected entries instead of pulling
 * the whole timeline and curating it down. Fetch one extra entry: the first
 * entry of a page can be a fragment of a merged message, and the final
 * transcript still keeps only the last `tailCount` entries. The fetch keeps
 * paging backwards, doubling its page size, until the locally projected
 * items pass `tailCount` (or history runs out). The opening N+1 window only
 * guarantees enough raw rows to project; whether to stop is decided by the
 * projected count. For `--tail` above the page cap the opening request is
 * capped like any other page.
 */
function boundedTextTailCount(
  options: AgentLogsOptions,
  tailCount: number | undefined,
  sinceTimestampMs: number | undefined,
): number | undefined {
  if (
    tailCount === undefined ||
    tailCount === 0 ||
    usesJsonOutput(options) ||
    options.filter ||
    sinceTimestampMs !== undefined
  ) {
    return undefined;
  }
  return tailCount;
}

type StreamingTextType = "assistant_message" | "reasoning";

const THOUGHT_PREFIX = "[Thought] ";

interface PendingStreamingText {
  type: StreamingTextType;
  turnId: string | undefined;
  messageId: string | undefined;
  buffer: string;
  emitted: boolean;
}

export interface FollowTranscriptWriter {
  push(item: AgentTimelineItem, turnId?: string): void;
  end(): void;
}

interface FollowTranscriptHistory {
  items: readonly AgentTimelineItem[];
  tailCount: number;
}

function lastNonWhitespaceIndex(text: string): number {
  for (let index = text.length - 1; index >= 0; index -= 1) {
    if (!/\s/.test(text[index])) {
      return index;
    }
  }
  return -1;
}

/**
 * Follow mode receives one streaming fragment per event, while the one-shot
 * transcript sees the whole timeline and merges consecutive assistant and
 * reasoning fragments with exact concatenation (`projectTimelineRows`). Printing
 * each fragment on its own line splits words at fragment boundaries and
 * reprints the reasoning prefix, so a chain of fragments is written as one
 * stream instead: text goes out as it arrives, and only the trailing whitespace
 * is held back so the message ends trimmed the way the transcript does.
 */
export function createFollowTranscriptWriter(
  write: (chunk: string) => void = (chunk) => void process.stdout.write(chunk),
  filter?: string,
  history?: FollowTranscriptHistory,
): FollowTranscriptWriter {
  let historyItems: AgentTimelineItem[] = [];
  // Limit the transcript after projection, so deduplication remembers the tool rows it printed.
  if (history && history.tailCount > 0) {
    const projected = projectAgentActivityItems(history.items);
    historyItems = selectTailItems(projected, history.tailCount);
  }
  const historyTranscript = curateProjectedActivityEntries(historyItems)
    .map((entry) => entry.text)
    .join("\n");
  if (historyTranscript && historyTranscript !== NO_ACTIVITY_MESSAGE) {
    write(`${historyTranscript}\n`);
  }

  const toolRows = new Map<string, string>();
  for (const item of historyItems) {
    if (item.type === "tool_call") {
      toolRows.set(item.callId, formatAgentActivityTranscript([item]));
    }
  }
  let pending: PendingStreamingText | null = null;

  const emit = (chain: PendingStreamingText, text: string): void => {
    if (!chain.emitted) {
      chain.emitted = true;
      if (chain.type === "reasoning") {
        write(THOUGHT_PREFIX);
      }
    }
    write(text);
  };

  const flushContent = (chain: PendingStreamingText): void => {
    if (!chain.emitted) {
      chain.buffer = chain.buffer.replace(/^\s+/, "");
    }
    const lastContent = lastNonWhitespaceIndex(chain.buffer);
    if (lastContent < 0) {
      return;
    }
    emit(chain, chain.buffer.slice(0, lastContent + 1));
    chain.buffer = chain.buffer.slice(lastContent + 1);
  };

  const closePending = (): void => {
    const chain = pending;
    pending = null;
    if (!chain) {
      return;
    }
    const tail = chain.emitted ? chain.buffer.trimEnd() : chain.buffer.trim();
    if (tail) {
      emit(chain, tail);
    }
    if (chain.emitted) {
      write("\n");
    }
  };

  const continuesChain = (item: AgentTimelineItem, turnId: string | undefined): boolean => {
    if (!pending || pending.type !== item.type || pending.turnId !== turnId) {
      return false;
    }
    if (item.type !== "assistant_message") {
      return true;
    }
    return item.messageId === undefined || item.messageId === pending.messageId;
  };

  const startChain = (
    item: Extract<AgentTimelineItem, { type: StreamingTextType }>,
    turnId: string | undefined,
  ): PendingStreamingText => {
    closePending();
    const chain: PendingStreamingText = {
      type: item.type,
      turnId,
      messageId: item.type === "assistant_message" ? item.messageId : undefined,
      buffer: "",
      emitted: false,
    };
    pending = chain;
    return chain;
  };

  return {
    push(item, turnId) {
      if (!matchesFilter(item, filter)) {
        closePending();
        return;
      }
      if (item.type === "assistant_message" || item.type === "reasoning") {
        const chain = continuesChain(item, turnId) && pending ? pending : startChain(item, turnId);
        chain.buffer += item.text;
        flushContent(chain);
        return;
      }
      closePending();
      const transcript = formatAgentActivityTranscript([item]);
      if (transcript && transcript !== NO_ACTIVITY_MESSAGE) {
        if (item.type === "tool_call") {
          if (toolRows.get(item.callId) === transcript) return;
          toolRows.set(item.callId, transcript);
        }
        write(`${transcript}\n`);
      }
    },
    end() {
      toolRows.clear();
      closePending();
    },
  };
}

/** Follow mode with `--json`: one JSON timeline item per line (NDJSON). */
export function createFollowJsonWriter(
  filter?: string,
  write: (chunk: string) => void = (chunk) => void process.stdout.write(chunk),
): FollowTranscriptWriter {
  return {
    push(item) {
      if (matchesFilter(item, filter)) {
        write(`${JSON.stringify(item)}\n`);
      }
    },
    end() {},
  };
}

function parseTailCount(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed) || parsed < 0) {
    return undefined;
  }
  return parsed;
}

function parseSinceTimestamp(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const timestampMs = Date.parse(raw);
  if (Number.isNaN(timestampMs)) {
    throw {
      code: "INVALID_TIMESTAMP",
      message: `Invalid --since value: ${raw}`,
      details: "Use a timestamp such as 2026-01-01T00:00:00Z.",
    } satisfies CommandError;
  }
  return timestampMs;
}

/**
 * Check if a timeline item matches the filter type
 */
function matchesFilter(item: AgentTimelineItem, filter?: string): boolean {
  if (!filter) return true;

  const filterLower = filter.toLowerCase();
  const type = item.type.toLowerCase();

  switch (filterLower) {
    case "tools":
      return type === "tool_call";
    case "text":
      return type === "user_message" || type === "assistant_message" || type === "reasoning";
    case "errors":
      return type === "error";
    case "permissions":
      // Permissions might be in tool_call status or a separate event type
      return type.includes("permission");
    default:
      // If filter doesn't match predefined types, match against the actual type
      return type.includes(filterLower);
  }
}

export async function runLogsCommand(
  id: string,
  options: AgentLogsOptions,
  _command: Command,
): Promise<AgentLogsResult> {
  if (!id) {
    console.error("Error: Agent ID required");
    console.error("Usage: paseo agent logs <id>");
    process.exit(1);
  }

  const sinceTimestampMs = parseSinceTimestamp(options.since);
  const client = await connectToDaemon({ target: options.daemonTarget });

  try {
    const fetchResult = await client.fetchAgent({ agentId: id });
    if (!fetchResult) {
      console.error(`Error: No agent found matching: ${id}`);
      console.error("Use `paseo ls` to list available agents");
      await client.close();
      process.exit(1);
    }
    const resolvedId = fetchResult.agent.id;
    const tailCount = parseTailCount(options.tail);
    if (options.tail !== undefined && tailCount === undefined) {
      console.error(`Error: Invalid --tail value: ${options.tail}`);
      console.error("Usage: --tail <n> (where n is >= 0)");
      await client.close().catch(() => {});
      process.exit(1);
    }

    // For follow mode, we stream events continuously
    if (options.follow) {
      await runFollowMode({
        client,
        agentId: resolvedId,
        options,
        sinceTimestampMs,
      });
      return;
    }

    // Filtered output must inspect every page: timestamps can be non-monotonic,
    // and text curation can merge entries after applying a filter.
    let fetchTailCount = tailCount;
    if (
      tailCount !== 0 &&
      (!usesJsonOutput(options) || options.filter || sinceTimestampMs !== undefined)
    ) {
      fetchTailCount = undefined;
    }
    const boundedTailCount = boundedTextTailCount(options, tailCount, sinceTimestampMs);
    if (boundedTailCount !== undefined) {
      fetchTailCount = boundedTailCount;
    }
    let timelineItems = await fetchOneShotTimelineItems(
      client,
      resolvedId,
      sinceTimestampMs,
      fetchTailCount,
      boundedTailCount !== undefined,
    );
    if (options.filter) {
      timelineItems = timelineItems.filter((item) => matchesFilter(item, options.filter));
    }

    await client.close();

    if (usesJsonOutput(options)) {
      console.log(formatAgentLogsJson(resolvedId, timelineItems, tailCount));
      return;
    }

    // Use curateAgentActivity to format the transcript
    if (tailCount === 0) {
      return;
    }

    const transcript = formatAgentActivityTranscript(timelineItems, tailCount);
    console.log(transcript);
  } catch (err) {
    await client.close().catch(() => {});
    rethrowCommandOrDisconnectError(err);
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: Failed to get logs: ${message}`);
    process.exit(1);
  }
}

/**
 * Follow mode: stream logs in real-time until interrupted
 */
export async function runFollowMode({
  client,
  agentId,
  options,
  sinceTimestampMs,
  signal,
}: FollowModeInput): Promise<void> {
  // Observe shutdown before history writes can encounter a closed reader.
  // Keep an early stop resolved while subscription setup is in flight.
  const stopWatcher = createStopWatcher({ signal, client });
  const { stopped } = stopWatcher;
  let unsubscribe: (() => void) | undefined;
  const json = usesJsonOutput(options);
  let finishTranscript: (() => void) | undefined;
  try {
    if (stopWatcher.isSettled()) {
      await stopped;
      return;
    }

    const DEFAULT_FOLLOW_TAIL = 10;
    const tailCount = parseTailCount(options.tail) ?? DEFAULT_FOLLOW_TAIL;

    // First, get existing timeline.
    const history = await fetchLiveTimelineHistory(
      {
        client,
        agentId,
        timeoutMs: LIVE_HISTORY_FETCH_TIMEOUT_MS,
        sinceTimestampMs,
      },
      stopped,
    );
    if (history === null) return;
    let existingItems = history;
    // Apply filter to existing items
    if (options.filter) {
      existingItems = existingItems.filter((item) => matchesFilter(item, options.filter));
    }

    const writer = json
      ? createFollowJsonWriter(options.filter)
      : createFollowTranscriptWriter(undefined, options.filter, {
          items: existingItems,
          tailCount,
        });
    finishTranscript = writer.end;

    if (json) {
      for (const item of selectTailItems(existingItems, tailCount)) {
        console.log(JSON.stringify(item));
      }
    }

    // Subscribe to new events
    const tailLabel =
      tailCount === 0 ? "no history" : `last ${tailCount} entr${tailCount === 1 ? "y" : "ies"}`;

    // Keep stdout parseable in JSON mode: one timeline item per line, notices on stderr.
    const notice = json ? console.error : console.log;

    const subscription = client.subscribeAgentTimeline(agentId, (message) => {
      if (message.type === "agent.timeline.replacement") {
        writer.end();
        notice("\n[Timeline replaced; earlier output is no longer current]");
        return;
      }
      if (message.type === "agent.timeline.rewind") {
        writer.end();
        notice("\n[Conversation rewound; output since the rewound message is no longer current]");
        return;
      }

      if (message.type === "agent.timeline.error") {
        writer.end();
        console.error(`Timeline observation stopped: ${message.payload.error}`);
        return;
      }
      if (message.type === "agent.timeline.subscription_restored") {
        writer.end();
        notice("\n[Reconnected; live output resumed. Events may have been missed.]");
        return;
      }
      if (message.payload.event.type === "timeline") {
        const matchesSince =
          sinceTimestampMs === undefined ||
          Date.parse(message.payload.timestamp) >= sinceTimestampMs;
        if (!matchesSince) {
          return;
        }
        const item = message.payload.event.item;
        writer.push(item, message.payload.event.turnId);
      } else if (
        message.payload.event.type === "turn_completed" ||
        message.payload.event.type === "turn_failed" ||
        message.payload.event.type === "turn_canceled"
      ) {
        writer.end();
      }
    });

    unsubscribe = subscription;
    const ready = await awaitSubscriptionReadyOrStop(subscription.ready, stopped);
    if (!ready) return;
    notice(`\n--- Following logs (${tailLabel}; Ctrl+C to stop) ---\n`);

    await stopped;
  } finally {
    stopWatcher.dispose();
    finishTranscript?.();
    unsubscribe?.();
    await client.close().catch(() => {});
  }
}

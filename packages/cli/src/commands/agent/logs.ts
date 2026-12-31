import { parseSafeInteger } from "../../utils/integer.js";
import { Command, Option } from "commander";
import { connectToDaemon } from "../../utils/client.js";
import {
  awaitSubscriptionReadyOrStop,
  createStopWatcher,
  rethrowCommandOrDisconnectError,
} from "../../utils/wait-for-stop.js";
import type { CommandError, CommandOptions } from "../../output/index.js";
import { createJsonLineWriter, usesJsonOutput } from "../../output/json-lines.js";
import {
  fetchLiveTimelineHistory,
  fetchProjectedTimelineItems,
  LIVE_HISTORY_FETCH_TIMEOUT_MS,
} from "../../utils/timeline.js";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import {
  curateAgentActivity,
  curateProjectedActivityEntries,
} from "@getpaseo/server/agent-activity";
import { matchesFilter, readLogHistory, selectLogTail, type LogView } from "./logs-history.js";

export function addLogsOptions(cmd: Command): Command {
  return cmd
    .description("View agent activity/timeline")
    .argument("<id>", "Agent ID (or prefix)")
    .option("-f, --follow", "Follow log output (streaming)")
    .addOption(
      new Option("--turn-id <id>", "Read one exact turn using full agent and turn IDs").conflicts(
        "follow",
      ),
    )
    .option("--tail <n>", "Show last n entries")
    .option("--filter <type>", "Filter by event type (tools, text, errors, permissions)")
    .option("--since <time>", "Show logs since timestamp");
}

export interface AgentLogsOptions extends CommandOptions {
  follow?: boolean;
  turnId?: string;
  tail?: string;
  filter?: string;
  since?: string;
}

// Logs command returns void - it outputs directly to console
export type AgentLogsResult = void;

export const NO_ACTIVITY_MESSAGE = "No activity to display.";

interface FetchAgentTimelineItemsOptions {
  limit?: number;
  timeoutMs?: number;
}

export type FollowLogsClient = Pick<
  DaemonClient,
  "subscribeConnectionStatus" | "fetchAgentTimelinePages" | "subscribeAgentTimeline" | "close"
>;

export interface FollowModeInput {
  client: FollowLogsClient;
  agentId: string;
  options: AgentLogsOptions;
  sinceTimestampMs: number | undefined;
  signal?: AbortSignal;
}

export async function fetchAgentTimelineItems(
  client: Pick<DaemonClient, "fetchAgentTimeline">,
  agentId: string,
  options?: FetchAgentTimelineItemsOptions,
): Promise<AgentTimelineItem[]> {
  return fetchProjectedTimelineItems({
    client,
    agentId,
    limit: options?.limit,
    timeoutMs: options?.timeoutMs,
  });
}

export function formatAgentActivityTranscript(
  timelineItems: AgentTimelineItem[],
  tailCount?: number,
): string {
  if (tailCount === 0) {
    return "";
  }
  return curateAgentActivity(timelineItems, {
    maxItems: tailCount,
    includeErrorNotifications: true,
  });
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

function lastNonWhitespaceIndex(text: string): number {
  for (let index = text.length - 1; index >= 0; index -= 1) {
    if (!/\s/.test(text[index])) {
      return index;
    }
  }
  return -1;
}

function curateHistory(items: readonly AgentTimelineItem[]) {
  return curateProjectedActivityEntries(items, { includeErrorNotifications: true });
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
  /** Projected entries to print first, so deduplication remembers the tool rows it printed. */
  historyItems: readonly AgentTimelineItem[] = [],
): FollowTranscriptWriter {
  const historyTranscript = curateHistory(historyItems)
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
  const lines = createJsonLineWriter(write);
  return {
    push(item) {
      if (matchesFilter(item, filter)) lines.push(item);
    },
    end() {},
  };
}

function parseTailCount(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  return parseSafeInteger(raw);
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
    if (options.turnId !== undefined && (id !== resolvedId || !options.turnId.trim())) {
      throw new Error("--turn-id requires full agent and turn IDs");
    }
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

    await runOneShotMode({ client, agentId: resolvedId, options, sinceTimestampMs });
  } catch (err) {
    await client.close().catch(() => {});
    rethrowCommandOrDisconnectError(err);
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: Failed to get logs: ${message}`);
    process.exit(1);
  }
}

export type OneShotLogsClient = Pick<DaemonClient, "fetchAgentTimelinePages" | "close">;

export interface OneShotModeInput {
  client: OneShotLogsClient;
  agentId: string;
  options: AgentLogsOptions;
  sinceTimestampMs: number | undefined;
}

/** One-shot mode: print the history that exists now, then close. */
export async function runOneShotMode({
  client,
  agentId,
  options,
  sinceTimestampMs,
}: OneShotModeInput): Promise<void> {
  const tailCount = parseTailCount(options.tail);
  const json = usesJsonOutput(options);

  const timelineItems = await readLogHistory(client, agentId, {
    tail: tailCount,
    filter: options.filter,
    turnId: options.turnId,
    sinceTimestampMs,
    view: json ? "items" : "transcript",
  });
  if (options.turnId !== undefined && timelineItems.length === 0 && tailCount !== 0) {
    throw new Error(`History unavailable for agent ${agentId}, turn ${options.turnId}`);
  }

  await client.close();

  if (json) {
    const items = selectLogTail(timelineItems, tailCount, "items");
    console.log(JSON.stringify({ agentId, items }, null, 2));
    return;
  }

  // Use curateAgentActivity to format the transcript
  if (tailCount === 0) {
    return;
  }

  const transcript = formatAgentActivityTranscript(timelineItems, tailCount);
  console.log(transcript);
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
    const view: LogView = json ? "items" : "transcript";
    const existingItems = await fetchLiveTimelineHistory(
      () =>
        readLogHistory(
          client,
          agentId,
          { tail: tailCount, filter: options.filter, sinceTimestampMs, view },
          { timeoutMs: LIVE_HISTORY_FETCH_TIMEOUT_MS, catchUp: true },
        ),
      stopped,
    );
    if (existingItems === null) return;
    const shownItems = selectLogTail(existingItems, tailCount, view);

    const writer = json
      ? createFollowJsonWriter(options.filter)
      : createFollowTranscriptWriter(undefined, options.filter, shownItems);
    finishTranscript = writer.end;

    if (json) {
      for (const item of shownItems) {
        console.log(JSON.stringify(item));
      }
    }

    // Subscribe to new events
    // The transcript leaves some entries out, such as notices that are not errors.
    const shown = json
      ? shownItems.length
      : shownItems.filter((item) => curateHistory([item]).length > 0).length;
    const tailLabel = shown === 0 ? "no history" : `last ${shown} entr${shown === 1 ? "y" : "ies"}`;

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

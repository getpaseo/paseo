import type { Command } from "commander";

export function addAttachOptions(cmd: Command): Command {
  return cmd
    .description("Attach to a running agent's output stream")
    .argument("<id>", "Agent ID (or prefix)");
}
import type { CommandOptions } from "../../output/index.js";
import { createJsonLineWriter, usesJsonOutput } from "../../output/json-lines.js";
import { connectToDaemon } from "../../utils/client.js";
import {
  awaitSubscriptionReadyOrStop,
  createStopWatcher,
  rethrowCommandOrDisconnectError,
} from "../../utils/wait-for-stop.js";
import {
  fetchLiveTimelineHistory,
  fetchProjectedTimelineItems,
  LIVE_HISTORY_FETCH_TIMEOUT_MS,
} from "../../utils/timeline.js";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";

/**
 * Format and print a timeline item to the terminal
 */
function printTimelineItem(item: AgentTimelineItem): void {
  switch (item.type) {
    case "assistant_message":
      // Print assistant text directly
      process.stdout.write(item.text);
      break;

    case "reasoning":
      // Print reasoning in a muted color if available
      console.log(`\n[Reasoning] ${item.text}`);
      break;

    case "tool_call": {
      const toolName = item.name;
      const status = item.status ?? "started";
      console.log(`\n[Tool: ${toolName}] ${status}`);
      break;
    }

    case "todo": {
      const completed = item.items.filter((i) => i.completed).length;
      const total = item.items.length;
      console.log(`\n[Todo] ${completed}/${total} completed`);
      break;
    }

    case "error":
      console.error(`\n[Error] ${item.message}`);
      break;

    case "user_message":
      console.log(`\n[User] ${item.text}`);
      break;

    default:
      // Unknown item type, skip
      break;
  }
}

/**
 * Format and print a stream event to the terminal
 */
function printStreamEvent(event: AgentStreamEventPayload): void {
  switch (event.type) {
    case "permission_requested":
      console.log(`\n[Permission Required] ${event.request.name}`);
      if (event.request.description) {
        console.log(`  ${event.request.description}`);
      }
      break;

    case "permission_resolved":
      console.log(`\n[Permission ${event.resolution.behavior}]`);
      break;

    case "turn_failed":
      console.error(`\n[Turn Failed] ${event.error}`);
      break;

    case "attention_required":
      console.log(`\n[Attention Required: ${event.reason}]`);
      break;

    default:
      // Other event types are internal
      break;
  }
}

export type AttachSessionClient = Pick<
  DaemonClient,
  "subscribeConnectionStatus" | "fetchAgentTimeline" | "subscribeAgentTimeline" | "close"
>;

export interface AttachSessionInput {
  client: AttachSessionClient;
  agentId: string;
  json?: boolean;
  signal?: AbortSignal;
}

/**
 * Stream initial history and live timeline updates for an attached agent until stopped.
 */
export async function runAttachSession({
  client,
  agentId,
  json = false,
  signal,
}: AttachSessionInput): Promise<void> {
  const stopWatcher = createStopWatcher({ signal, client });
  const { stopped } = stopWatcher;
  const notice = json ? console.error : console.log;
  const printItem = json ? createJsonLineWriter().push : printTimelineItem;
  let unsubscribe: (() => void) | undefined;

  try {
    if (stopWatcher.isSettled()) {
      await stopped;
      return;
    }

    // Print header
    notice(`Fetching history for agent ${agentId.substring(0, 7)}...`);
    notice(`(Press Ctrl+C to detach)\n`);

    // Print existing output from timeline fetch.
    const timelineItems = await fetchLiveTimelineHistory(
      () =>
        fetchProjectedTimelineItems({ client, agentId, timeoutMs: LIVE_HISTORY_FETCH_TIMEOUT_MS }),
      stopped,
    );
    if (timelineItems === null) return;
    for (const item of timelineItems) {
      printItem(item);
    }

    // Subscribe to new events
    const subscription = client.subscribeAgentTimeline(agentId, (message) => {
      if (message.type === "agent.timeline.replacement") {
        notice("\n[Timeline replaced; earlier output is no longer current]");
      } else if (message.type === "agent.timeline.rewind") {
        notice("\n[Conversation rewound; output since the rewound message is no longer current]");
      } else if (message.type === "agent.timeline.subscription_restored") {
        notice("\n[Reconnected; live output resumed. Events may have been missed.]");
      } else if (message.type === "agent.timeline.error") {
        console.error(`Timeline observation stopped: ${message.payload.error}`);
      } else if (message.payload.event.type === "timeline") {
        printItem(message.payload.event.item);
      } else if (!json) {
        printStreamEvent(message.payload.event);
      }
    });
    unsubscribe = subscription;

    const ready = await awaitSubscriptionReadyOrStop(subscription.ready, stopped);
    if (!ready) return;
    notice(`Attached to agent ${agentId.substring(0, 7)}.`);

    await stopped;
    notice("\n\nDetaching from agent...");
  } finally {
    stopWatcher.dispose();
    unsubscribe?.();
    await client.close().catch(() => {});
  }
}

/**
 * Attach to a running agent's output stream
 */
export async function runAttachCommand(
  id: string,
  options: CommandOptions,
  _command: Command,
): Promise<void> {
  if (!id) {
    console.error("Error: Agent ID required");
    console.error("Usage: paseo attach <id>");
    process.exit(1);
  }

  const client = await connectToDaemon({ target: options.daemonTarget });

  try {
    const fetchResult = await client.fetchAgent({ agentId: id });
    if (!fetchResult) {
      console.error(`Error: No agent found matching: ${id}`);
      console.error("Use `paseo ls` to list available agents");
      await client.close();
      process.exit(1);
    }
    await runAttachSession({
      client,
      agentId: fetchResult.agent.id,
      json: usesJsonOutput(options),
    });
  } catch (err) {
    await client.close().catch(() => {});
    rethrowCommandOrDisconnectError(err);
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: Failed to attach to agent: ${message}`);
    process.exit(1);
  }
}

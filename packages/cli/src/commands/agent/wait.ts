import { Command } from "commander";
import type { AgentMessageWaitResult } from "@getpaseo/protocol/messages";
import {
  HostFeatureUnsupportedError,
  type DaemonClientCore,
} from "@getpaseo/client/internal/daemon-client-core";
import { connectToDaemon } from "../../utils/client.js";
import type {
  CommandOptions,
  SingleResult,
  OutputSchema,
  CommandError,
} from "../../output/index.js";
import { curateAgentActivity } from "@getpaseo/server/agent-activity";
import { fetchAgentTimelineItems } from "./logs.js";
import { parseDuration } from "../../utils/duration.js";

/** Result type for agent wait command */
export interface AgentWaitResult {
  agentId: string;
  status: "idle" | "timeout" | "permission" | "error";
  message: string;
}

/** Schema for agent wait output */
export const agentWaitSchema: OutputSchema<AgentWaitResult> = {
  idField: "agentId",
  columns: [
    { header: "AGENT ID", field: "agentId", width: 12 },
    { header: "STATUS", field: "status", width: 12 },
    { header: "MESSAGE", field: "message", width: 40 },
  ],
};

const messageWaitSchema: OutputSchema<AgentMessageWaitResult> = {
  idField: "agentId",
  columns: [],
  renderHuman: (result) => {
    if (result.type !== "single") return "";
    const { agentId, messageId, status, reply, error, sharedTurn, permission } = result.data;
    return [
      [agentId, messageId, status, sharedTurn ? "(shared turn)" : null].filter(Boolean).join(" "),
      permission ? "Permission request " + permission.id : null,
      reply,
      error,
    ]
      .filter((line) => line !== null)
      .join("\n");
  },
};

export type AgentWaitOutput = AgentWaitResult | AgentMessageWaitResult;

export interface AgentWaitOptions extends CommandOptions {
  messageId?: string;
  timeout?: string;
  host?: string;
}

const WAIT_ACTIVITY_PREVIEW_COUNT = 5;
const WAIT_ACTIVITY_PREVIEW_TIMEOUT_MS = 2_000;

function appendRecentActivity(message: string, transcript: string | null): string {
  if (!transcript || transcript.trim().length === 0) {
    return message;
  }

  return `${message}\nLast ${WAIT_ACTIVITY_PREVIEW_COUNT} activity items:\n${transcript}`;
}

export async function getRecentActivityTranscript(
  client: Pick<DaemonClientCore, "fetchAgentTimeline">,
  agentId: string,
): Promise<string | null> {
  try {
    const timelineItems = await fetchAgentTimelineItems(client, agentId, {
      limit: WAIT_ACTIVITY_PREVIEW_COUNT,
      timeoutMs: WAIT_ACTIVITY_PREVIEW_TIMEOUT_MS,
    });
    return curateAgentActivity(timelineItems, { maxItems: WAIT_ACTIVITY_PREVIEW_COUNT });
  } catch {
    return null;
  }
}

function parseWaitTimeout(timeout: string | undefined): {
  timeoutMs: number;
  timeoutLabel: string | null;
} {
  if (!timeout) return { timeoutMs: 0, timeoutLabel: null };
  try {
    const ms = parseDuration(timeout);
    if (ms <= 0) {
      throw new Error("Timeout must be positive");
    }
    const timeoutSeconds = Math.floor(ms / 1000);
    return {
      timeoutMs: ms,
      timeoutLabel: `${timeoutSeconds} second${timeoutSeconds === 1 ? "" : "s"}`,
    };
  } catch (err) {
    if (err && typeof err === "object" && "code" in err) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw {
      code: "INVALID_TIMEOUT",
      message: "Invalid timeout value",
      details: message,
    } satisfies CommandError;
  }
}

export type WaitClient = Pick<
  DaemonClientCore,
  "close" | "fetchAgentTimeline" | "waitForAgentMessage" | "waitForFinish"
>;
type WaitFinishState = Awaited<ReturnType<WaitClient["waitForFinish"]>>;

/**
 * Turn the daemon's wait reply into the command result. Throws AGENT_NOT_FOUND when the
 * daemon resolved no agent: it answers an unknown identifier with an error and no agent
 * payload, while an agent that finished in error always comes with its payload.
 */
export function buildWaitResult(args: {
  state: WaitFinishState;
  resolvedAgentId: string;
  recentActivity: string | null;
  timeoutLabel: string | null;
}): AgentWaitResult {
  const { state, resolvedAgentId, recentActivity, timeoutLabel } = args;

  if (state.status === "timeout") {
    const timeoutMessage = timeoutLabel
      ? `Agent did not finish within ${timeoutLabel}. Run \`paseo wait ${resolvedAgentId}\` again to keep waiting.`
      : `Agent wait timed out. Run \`paseo wait ${resolvedAgentId}\` again to keep waiting.`;
    return {
      agentId: resolvedAgentId,
      status: "timeout",
      message: appendRecentActivity(timeoutMessage, recentActivity),
    };
  }

  if (state.status === "permission") {
    const permission = state.final?.pendingPermissions?.[0];
    return {
      agentId: resolvedAgentId,
      status: "permission",
      message: permission
        ? `Agent is waiting for permission: ${permission.kind}`
        : "Agent is waiting for permission",
    };
  }

  if (state.status === "error") {
    if (state.final === null) {
      throw {
        code: "AGENT_NOT_FOUND",
        message: state.error ?? `Agent not found: ${resolvedAgentId}`,
        details: "Use `paseo ls` to list available agents",
      } satisfies CommandError;
    }
    return {
      agentId: resolvedAgentId,
      status: "error",
      message: state.error ?? "Agent finished with error",
    };
  }

  return {
    agentId: resolvedAgentId,
    status: "idle",
    message: appendRecentActivity("Agent is idle.", recentActivity),
  };
}

const waitBlockingHelp =
  "\nWaiting holds the calling shell and can delay replies. To receive a notification instead, use subscribe_agent and end your turn.\n";

export function addWaitOptions(cmd: Command): Command {
  return cmd
    .description("Wait for an agent to become idle or collect the reply to a specific message")
    .argument("<id>", "Agent ID (or prefix)")
    .option("--message-id <id>", "Wait for the reply to this message")
    .option(
      "--timeout <seconds>",
      "Maximum wait time (default: no limit, or 10 minutes with --message-id)",
    )
    .addHelpText("after", waitBlockingHelp);
}

export async function runWaitCommand(
  agentIdArg: string,
  options: AgentWaitOptions,
  _command: Command,
  connect: (
    options: Parameters<typeof connectToDaemon>[0],
  ) => Promise<WaitClient> = connectToDaemon,
): Promise<SingleResult<AgentWaitResult> | SingleResult<AgentMessageWaitResult>> {
  if (!agentIdArg || agentIdArg.trim().length === 0) {
    throw {
      code: "MISSING_AGENT_ID",
      message: "Agent ID is required",
      details: "Usage: paseo agent wait <id>",
    } satisfies CommandError;
  }

  const messageId = options.messageId;
  if (messageId !== undefined && !messageId.trim()) {
    throw {
      code: "INVALID_MESSAGE_ID",
      message: "Message ID must not be blank",
    } satisfies CommandError;
  }
  const { timeoutMs, timeoutLabel } = parseWaitTimeout(options.timeout);

  const client = await connect({ target: options.daemonTarget });

  if (messageId) {
    try {
      const data = await client.waitForAgentMessage(agentIdArg, messageId, {
        timeoutMs: timeoutMs || undefined,
      });
      return { type: "single", data, schema: messageWaitSchema };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw {
        code:
          error instanceof HostFeatureUnsupportedError ? "HOST_FEATURE_UNSUPPORTED" : "WAIT_FAILED",
        message,
      } satisfies CommandError;
    } finally {
      await client.close().catch(() => {});
    }
  }

  let reply: Omit<Parameters<typeof buildWaitResult>[0], "timeoutLabel">;
  try {
    const state = await client.waitForFinish(agentIdArg, timeoutMs);
    const resolvedAgentId = state.final?.id ?? agentIdArg;
    const recentActivity =
      state.status === "timeout" || state.status === "idle"
        ? await getRecentActivityTranscript(client, resolvedAgentId)
        : null;
    await client.close();
    reply = { state, resolvedAgentId, recentActivity };
  } catch (error) {
    await client.close().catch(() => {});
    const message = error instanceof Error ? error.message : String(error);
    throw {
      code: "WAIT_FAILED",
      message: "Failed to wait for agent: " + message,
    } satisfies CommandError;
  }

  return {
    type: "single",
    data: buildWaitResult({ ...reply, timeoutLabel }),
    schema: agentWaitSchema,
  };
}

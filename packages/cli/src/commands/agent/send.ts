import { type Command, Option } from "commander";
import type {
  AgentActiveTurnBehavior,
  AgentMessageDeliveryClass,
  AgentMessageOriginTransport,
} from "@getpaseo/protocol/messages";
import { normalizeSystemOrigin } from "@getpaseo/protocol/system-origin";
import { collectMultiple } from "../../utils/command-options.js";
import { connectToDaemon } from "../../utils/client.js";
import type { AgentMessageReceipt } from "@getpaseo/client/internal/daemon-client";
import type {
  CommandOptions,
  SingleResult,
  OutputSchema,
  CommandError,
} from "../../output/index.js";
import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";

/** Result type for agent send command */
export interface AgentSendResult {
  agentId: string;
  status: "queued" | "sent" | "completed" | "timeout" | "permission" | "error";
  /** What the host applied to an agent's message with a running turn. */
  activeTurnBehavior?: AgentActiveTurnBehavior;
  message: string;
}

/** Schema for agent send output */
export const agentSendSchema: OutputSchema<AgentSendResult> = {
  idField: "agentId",
  columns: [
    { header: "AGENT ID", field: "agentId", width: 12 },
    { header: "STATUS", field: "status", width: 12 },
    { header: "MESSAGE", field: "message", width: 40 },
  ],
};

export interface AgentSendOptions extends CommandOptions {
  behavior?: AgentActiveTurnBehavior;
  origin?: string;
  deliveryClass?: string;
  maxQueueWait?: string;
  originTransport?: AgentMessageOriginTransport;
  wait?: boolean;
  image?: string[];
  prompt?: string;
  promptFile?: string;
}

export function addSendOptions(cmd: Command): Command {
  return cmd
    .description("Send a message/task to an existing agent")
    .argument("<id>", "Agent ID (or prefix)")
    .argument("[prompt]", "The message to send")
    .option("--prompt <text>", "Provide the message inline as a flag")
    .option("--prompt-file <path>", "Read the message from a UTF-8 text file")
    .option("--image <path>", "Attach image(s) to the message", collectMultiple, [])
    .addOption(
      new Option(
        "--behavior <behavior>",
        "From an agent (PASEO_AGENT_ID set), the daemon chooses the default. With --origin / PASEO_SEND_ORIGIN, the default is queue. Steer joins the running turn or queues if the provider cannot steer; queue waits for the turn to end; interrupt replaces it. From a person, the default is interrupt",
      ).choices(["queue", "steer", "interrupt"]),
    )
    .option(
      "--origin <label>",
      "Mark this send as a non-human system/automation origin (falls back to PASEO_SEND_ORIGIN when PASEO_AGENT_ID is unset; defaults to queue and is never Stop-held)",
    )
    .addOption(
      new Option(
        "--delivery-class <class>",
        "4-class cooperative tool-boundary soft-steer policy class (0: immediate local-only, 1: 120s blocking / paired cross-host min, 2: 240-300s async, 3: 600s default/low-priority)",
      ).choices(["0", "1", "2", "3"]),
    )
    .option(
      "--max-queue-wait <seconds>",
      "Override soft-steer age threshold in seconds (non-negative number, or 'inf' to disable soft steer)",
    )
    .addOption(
      new Option(
        "--origin-transport <transport>",
        "Origin transport for soft-steer eligibility (non-local origins never soft-steer)",
      ).choices(["local", "cloud", "nats", "holepunch", "github"]),
    )
    .option("--no-wait", "Return immediately without waiting for completion");
}

function parseOriginOption(
  flagValue: string | undefined,
  envValue: string | undefined,
  hasSourceAgentId: boolean,
): { sourceOrigin?: string } {
  if (flagValue !== undefined) {
    const normalized = normalizeSystemOrigin(flagValue);
    if (normalized === null) {
      const error: CommandError = {
        code: "INVALID_ORIGIN",
        message: `Invalid --origin value: ${flagValue}`,
        details: "Expected a non-empty label of at most 128 characters without control characters",
      };
      throw error;
    }
    return { sourceOrigin: normalized };
  }
  if (hasSourceAgentId) {
    return {};
  }
  if (envValue !== undefined && envValue !== "") {
    const normalized = normalizeSystemOrigin(envValue);
    if (normalized === null) {
      const error: CommandError = {
        code: "INVALID_ORIGIN",
        message: "Invalid PASEO_SEND_ORIGIN value",
        details: "Expected a non-empty label of at most 128 characters without control characters",
      };
      throw error;
    }
    return { sourceOrigin: normalized };
  }
  return {};
}

function parseDeliveryClassOption(raw: string | undefined): AgentMessageDeliveryClass | undefined {
  if (raw === undefined) return undefined;
  if (raw === "0" || raw === "1" || raw === "2" || raw === "3") {
    return Number(raw) as AgentMessageDeliveryClass;
  }
  const error: CommandError = {
    code: "INVALID_DELIVERY_CLASS",
    message: `Invalid --delivery-class value: ${raw}`,
    details: "Expected one of: 0, 1, 2, 3",
  };
  throw error;
}

function parseMaxQueueWaitOption(raw: string | undefined): number | null | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "inf" || trimmed === "infinity" || trimmed === "none") {
    return null;
  }
  if (!trimmed) {
    const error: CommandError = {
      code: "INVALID_MAX_QUEUE_WAIT",
      message: `Invalid --max-queue-wait value: ${raw}`,
      details: "Expected a non-negative number of seconds or 'inf'",
    };
    throw error;
  }
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0) {
    const error: CommandError = {
      code: "INVALID_MAX_QUEUE_WAIT",
      message: `Invalid --max-queue-wait value: ${raw}`,
      details: "Expected a non-negative number of seconds or 'inf'",
    };
    throw error;
  }
  return Math.round(seconds * 1000);
}

/**
 * Read image files and convert them to base64 data URIs
 */
async function readImageFiles(
  imagePaths: string[],
): Promise<Array<{ data: string; mimeType: string }>> {
  return Promise.all(
    imagePaths.map(async (path) => {
      try {
        const buffer = await readFile(path);
        const ext = extname(path).toLowerCase();

        let mimeType = "image/jpeg";
        switch (ext) {
          case ".png":
            mimeType = "image/png";
            break;
          case ".jpg":
          case ".jpeg":
            mimeType = "image/jpeg";
            break;
          case ".gif":
            mimeType = "image/gif";
            break;
          case ".webp":
            mimeType = "image/webp";
            break;
          default:
            mimeType = "image/jpeg";
        }

        return { data: buffer.toString("base64"), mimeType };
      } catch (err) {
        if (err && typeof err === "object" && "code" in err) throw err;
        const message = err instanceof Error ? err.message : String(err);
        throw {
          code: "IMAGE_READ_ERROR",
          message: `Failed to read image file: ${path}`,
          details: message,
        } satisfies CommandError;
      }
    }),
  );
}

async function resolvePromptInput(options: {
  promptArgument: string | undefined;
  promptOption: string | undefined;
  promptFile: string | undefined;
}): Promise<string> {
  const promptText = options.promptArgument?.trim();
  const promptOptionText = options.promptOption?.trim();
  const promptFilePath = options.promptFile?.trim();
  const providedSourceCount = [promptText, promptOptionText, promptFilePath].filter(Boolean).length;

  if (providedSourceCount > 1) {
    const error: CommandError = {
      code: "CONFLICTING_PROMPT_INPUT",
      message: "Provide exactly one of prompt argument, --prompt, or --prompt-file",
    };
    throw error;
  }

  if (promptText) {
    return options.promptArgument as string;
  }

  if (promptOptionText) {
    return options.promptOption as string;
  }

  if (!promptFilePath) {
    const error: CommandError = {
      code: "MISSING_PROMPT",
      message: "A prompt is required",
      details:
        "Usage: paseo agent send [options] <id> [prompt] | --prompt <text> | --prompt-file <path>",
    };
    throw error;
  }

  try {
    return await readFile(resolve(promptFilePath), "utf8");
  } catch (err) {
    if (err && typeof err === "object" && "code" in err) throw err;
    const message = err instanceof Error ? err.message : String(err);
    const error: CommandError = {
      code: "PROMPT_FILE_READ_ERROR",
      message: `Failed to read prompt file: ${promptFilePath}`,
      details: message,
    };
    throw error;
  }
}

type SendWaitState = Awaited<
  ReturnType<Awaited<ReturnType<typeof connectToDaemon>>["waitForFinish"]>
>;

function buildSendResult(agentIdArg: string, state: SendWaitState): AgentSendResult {
  const agentId = state.final?.id ?? agentIdArg;
  if (state.status === "timeout") {
    return { agentId, status: "timeout", message: "Timed out waiting for agent to finish" };
  }
  if (state.status === "permission") {
    return { agentId, status: "permission", message: "Agent is waiting for permission" };
  }
  if (state.status === "error") {
    return {
      agentId,
      status: "error",
      message: state.error ?? "Agent finished with error",
    };
  }
  return { agentId, status: "completed", message: "Agent completed processing the message" };
}

export function buildNoWaitResult(agentId: string, receipt: AgentMessageReceipt): AgentSendResult {
  return {
    agentId,
    status: receipt.deliveryStatus ?? "sent",
    ...(receipt.activeTurnBehavior ? { activeTurnBehavior: receipt.activeTurnBehavior } : {}),
    message: sendReceiptMessage(receipt),
  };
}

function sendReceiptMessage(receipt: AgentMessageReceipt): string {
  if (receipt.deliveryStatus !== "queued") return "Message sent, not waiting for completion";
  // COMPAT(agentActiveTurnBehaviors): added in v0.17.2, remove after 2027-05-22 once daemon
  // floor >= v0.17.2. Older hosts return no guidance.
  return receipt.guidance ?? "Message queued for delivery after the current turn ends";
}

export async function runSendCommand(
  agentIdArg: string,
  prompt: string | undefined,
  options: AgentSendOptions,
  _command: Command,
): Promise<SingleResult<AgentSendResult>> {
  // Validate arguments
  if (!agentIdArg || agentIdArg.trim().length === 0) {
    const error: CommandError = {
      code: "MISSING_AGENT_ID",
      message: "Agent ID is required",
      details: "Usage: paseo agent send [options] <id> [prompt]",
    };
    throw error;
  }

  const promptInput = await resolvePromptInput({
    promptArgument: prompt,
    promptOption: options.prompt,
    promptFile: options.promptFile,
  });

  const client = await connectToDaemon({ target: options.daemonTarget });

  try {
    // Read image files if provided
    const images =
      options.image && options.image.length > 0 ? await readImageFiles(options.image) : undefined;

    const deliveryClass = parseDeliveryClassOption(options.deliveryClass);
    const maxQueueWaitMs = parseMaxQueueWaitOption(options.maxQueueWait);
    const envAgentId = process.env.PASEO_AGENT_ID?.trim() || undefined;
    const resolvedOrigin = parseOriginOption(
      options.origin,
      process.env.PASEO_SEND_ORIGIN,
      Boolean(envAgentId),
    );
    const sourceAgentId = resolvedOrigin.sourceOrigin ? undefined : envAgentId;
    const sourceOrigin = resolvedOrigin.sourceOrigin;
    // Send the message
    const receipt = await client.sendAgentMessage(agentIdArg, promptInput, {
      images,
      sourceAgentId,
      ...(sourceOrigin ? { sourceOrigin } : {}),
      activeTurnBehavior: options.behavior,
      ...(deliveryClass !== undefined ? { deliveryClass } : {}),
      ...(maxQueueWaitMs !== undefined ? { maxQueueWaitMs } : {}),
      ...(options.originTransport !== undefined
        ? { originTransport: options.originTransport }
        : {}),
    });

    // If --no-wait, return immediately
    if (options.wait === false) {
      await client.close();

      return {
        type: "single",
        data: buildNoWaitResult(agentIdArg, receipt),
        schema: agentSendSchema,
      };
    }

    const state = await client.waitForFinish(agentIdArg, 600000); // 10 minute timeout
    await client.close();

    return {
      type: "single",
      data: buildSendResult(agentIdArg, state),
      schema: agentSendSchema,
    };
  } catch (err) {
    await client.close().catch(() => {});

    // Re-throw CommandError as-is
    if (err && typeof err === "object" && "code" in err) {
      throw err;
    }

    const message = err instanceof Error ? err.message : String(err);
    const error: CommandError = {
      code: "SEND_FAILED",
      message: `Failed to send message: ${message}`,
    };
    throw error;
  }
}

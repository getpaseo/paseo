import { readFile } from "node:fs/promises";
import { readPiTranscript, type PiTranscript } from "./transcript.js";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Logger } from "pino";

import { createProviderEnv, type ProviderRuntimeSettings } from "../../provider-launch-config.js";
import {
  JSONL_RPC_NO_TIMEOUT,
  JsonlRpcProcess,
  type JsonlRpcLaunch,
} from "../jsonl-rpc-process.js";
import {
  buildPiLaunch,
  type PiCompactionResult,
  type PiRuntime,
  type PiRuntimeLaunch,
  type PiRuntimeSession,
  type PiStartSessionInput,
} from "./runtime.js";
import type {
  PiModel,
  PiPromptAck,
  PiRpcCommand,
  PiRpcSlashCommand,
  PiRuntimeEvent,
  PiSessionState,
  PiSessionStats,
} from "./rpc-types.js";

const DEFAULT_PI_COMMAND: [string, ...string[]] = [
  process.env.PI_COMMAND ?? process.env.PI_ACP_PI_COMMAND ?? "pi",
];
const DEFAULT_COMMANDS_RPC_NAME = "get_commands";

export interface PiCliRuntimeOptions {
  logger: Logger;
  runtimeSettings?: ProviderRuntimeSettings;
  command?: [string, ...string[]];
  commandsRpcName?: string;
  requestTimeoutMs?: number;
  spawnProcess?: (launch: PiRuntimeLaunch) => ChildProcessWithoutNullStreams;
}

export class PiCliRuntime implements PiRuntime {
  private readonly command: [string, ...string[]];
  private readonly commandsRpcName: string;
  private readonly spawnProcess?: (launch: PiRuntimeLaunch) => ChildProcessWithoutNullStreams;

  constructor(private readonly options: PiCliRuntimeOptions) {
    this.command = options.command ?? DEFAULT_PI_COMMAND;
    this.commandsRpcName = options.commandsRpcName ?? DEFAULT_COMMANDS_RPC_NAME;
    this.spawnProcess = options.spawnProcess;
  }

  async startSession(input: PiStartSessionInput): Promise<PiRuntimeSession> {
    const launch = buildPiLaunch({
      command: this.command,
      runtimeSettings: this.options.runtimeSettings,
      session: input,
    });
    launch.env = createProviderEnv({
      baseEnv: globalThis.process.env,
      overlays: [launch.env],
    });
    const [command, ...args] = launch.argv;
    const processLaunch: JsonlRpcLaunch = {
      command,
      args,
      cwd: launch.cwd,
      env: launch.env,
      wrap: launch.wrap,
    };
    const spawn = this.spawnProcess;
    const processOptions = {
      launch: processLaunch,
      logger: this.options.logger,
      diagnosticName: "Pi RPC",
      defaultRequestTimeoutMs: this.options.requestTimeoutMs,
      ...(spawn ? { spawn: () => spawn(launch) } : {}),
    };
    const process = new JsonlRpcProcess(processOptions);
    if (input.signal?.aborted) {
      await process.close(input.signal.reason);
      input.signal.throwIfAborted();
    }
    return new PiCliRuntimeSession({
      process,
      commandsRpcName: this.commandsRpcName,
      launchEnvironment: launch.env,
      newSession: input.session === undefined,
    });
  }
}

interface PiCliRuntimeSessionOptions {
  process: JsonlRpcProcess;
  commandsRpcName: string;
  launchEnvironment: Record<string, string>;
  newSession: boolean;
}

class PiCliRuntimeSession implements PiRuntimeSession {
  private readonly subscribers = new Set<(event: PiRuntimeEvent) => void>();

  constructor(private readonly options: PiCliRuntimeSessionOptions) {
    const { process } = options;
    process.onMessage((message) => {
      this.emit(message as PiRuntimeEvent);
    });
    process.onExit(({ error, stopTimedOut }) => {
      this.emit({
        type: "process_exit",
        error: error.message,
        ...(stopTimedOut ? { stopTimedOut } : {}),
      });
    });
  }

  get environment(): Record<string, string> {
    return this.options.launchEnvironment;
  }

  onEvent(callback: (event: PiRuntimeEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  async prompt(
    message: string,
    images?: Array<{ type: "image"; data: string; mimeType: string }>,
  ): Promise<PiPromptAck> {
    // Pi answers after extension preflight, which can wait for user input or compaction.
    const { id: requestId, promise } = this.options.process.startRequest(
      {
        type: "prompt",
        message,
        ...(images?.length ? { images } : {}),
        // Pi can be busy with a run it started itself (an extension message, a background
        // result) before it reports agent_start. It rejects a bare prompt then; followUp queues
        // the prompt into that run. Pi ignores the option when it is idle.
        streamingBehavior: "followUp",
      },
      JSONL_RPC_NO_TIMEOUT,
    );
    const data = await promise;
    if (typeof data === "object" && data !== null && !Array.isArray(data)) {
      const { agentInvoked, disposition } = data as Record<string, unknown>;
      if (typeof agentInvoked === "boolean") {
        return { requestId, agentInvoked };
      }
      if (disposition === "handled") {
        return { requestId, handledByExtension: true };
      }
      if (disposition === "started" || disposition === "queued") {
        return { requestId, agentInvoked: true };
      }
    }
    return { requestId };
  }

  async steer(
    message: string,
    images?: Array<{ type: "image"; data: string; mimeType: string }>,
  ): Promise<void> {
    await this.request({
      type: "steer",
      message,
      ...(images?.length ? { images } : {}),
    });
  }

  async clearQueue(canRetire?: () => boolean): Promise<void> {
    await this.requestStopWork({ type: "clear_queue" }, canRetire);
  }

  async compact(customInstructions?: string): Promise<PiCompactionResult> {
    // Pi only replies after compaction is durable. Exit and session close already reject pending RPCs.
    const result = (await this.request(
      { type: "compact", ...(customInstructions ? { customInstructions } : {}) },
      JSONL_RPC_NO_TIMEOUT,
    )) as { estimatedTokensAfter?: unknown } | null | undefined;
    const estimate = result?.estimatedTokensAfter;
    return typeof estimate === "number" && Number.isFinite(estimate) && estimate >= 0
      ? { estimatedTokensAfter: estimate }
      : {};
  }

  async setAutoCompaction(enabled: boolean): Promise<void> {
    await this.request({ type: "set_auto_compaction", enabled });
  }

  async abort(canRetire?: () => boolean): Promise<void> {
    await this.requestStopWork({ type: "abort" }, canRetire);
  }

  async getState(): Promise<PiSessionState> {
    return (await this.request({ type: "get_state" })) as PiSessionState;
  }

  async getHistory(): Promise<PiTranscript> {
    const state = await this.getState();
    if (!state.sessionFile) throw new Error("Pi history requires a persisted session file");
    try {
      return readPiTranscript(await readFile(state.sessionFile, "utf8"));
    } catch (error) {
      // Pi does not create the file until the first conversation message is saved.
      if (
        this.options.newSession &&
        state.messageCount === 0 &&
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      )
        return { messages: [], userEntries: [] };
      throw error;
    }
  }

  async getAvailableModels(timeoutMs?: number | null): Promise<PiModel[]> {
    const data = (await this.request({ type: "get_available_models" }, timeoutMs)) as {
      models?: PiModel[];
    };
    return data.models ?? [];
  }

  async setModel(provider: string, modelId: string): Promise<PiModel> {
    return (await this.request({ type: "set_model", provider, modelId })) as PiModel;
  }

  async setThinkingLevel(level: string): Promise<void> {
    await this.request({ type: "set_thinking_level", level: level as never });
  }

  async getSessionStats(): Promise<PiSessionStats> {
    // COMPAT(piGetStateFallback): added in v0.1.105 — older Oh My Pi binaries
    // lack the `get_session_stats` RPC command; fall back to extracting
    // context window usage from `get_state`. Remove after 2027-01-10 once the
    // supported Oh My Pi floor includes `get_session_stats`.
    let stats: PiSessionStats | undefined;
    try {
      stats = (await this.request({ type: "get_session_stats" })) as PiSessionStats;
    } catch {
      // get_session_stats not supported by this binary — will try get_state below
    }
    if (stats?.tokens == null && stats?.cost == null && stats?.contextUsage == null) {
      try {
        const state = (await this.request({ type: "get_state" })) as Record<string, unknown>;
        const ctx = state.contextUsage as
          | { tokens?: number | null; contextWindow?: number | null }
          | undefined;
        if (ctx) {
          return {
            contextUsage: {
              tokens: typeof ctx.tokens === "number" ? ctx.tokens : undefined,
              contextWindow: typeof ctx.contextWindow === "number" ? ctx.contextWindow : undefined,
            },
          };
        }
      } catch {
        // get_state also failed — nothing we can do
      }
    }
    return stats ?? {};
  }

  async getCommands(): Promise<PiRpcSlashCommand[]> {
    const data = (await this.request({ type: this.options.commandsRpcName })) as {
      commands?: PiRpcSlashCommand[];
    };
    return data.commands ?? [];
  }

  sendRawFrame(frame: object & { type: string }): void {
    this.options.process.send(frame);
  }

  respondToExtensionUiRequest(
    id: string,
    response: { value?: string; confirmed?: boolean; cancelled?: boolean },
  ): void {
    this.options.process.send({ type: "extension_ui_response", id, ...response });
  }

  cancelExtensionUiRequest(id: string): void {
    this.respondToExtensionUiRequest(id, { cancelled: true });
  }

  async close(): Promise<void> {
    await this.options.process.close(new Error("Pi RPC session is closed"));
  }

  request(command: PiRpcCommand, timeoutMs?: number | null): Promise<unknown> {
    return this.options.process.request(command, timeoutMs);
  }

  private requestStopWork(command: PiRpcCommand, canRetire?: () => boolean): Promise<void> {
    return this.options.process.requestStopWork(command, { canRetire });
  }

  private emit(event: PiRuntimeEvent): void {
    for (const subscriber of this.subscribers) {
      subscriber(event);
    }
  }
}

import type {
  OmpAgentMessage,
  OmpEventFilter,
  OmpEventFilterResult,
  OmpExtensionUiResponse,
  OmpModel,
  OmpPromptAck,
  OmpRpcHostToolDefinition,
  OmpRpcHostToolResult,
  OmpRpcHostToolUpdate,
  OmpRpcSlashCommand,
  OmpRuntimeEvent,
  OmpSessionState,
  OmpSessionStats,
  OmpSubagentSubscriptionLevel,
  OmpThinkingLevel,
} from "./rpc-types.js";
import type { ProviderRuntimeSettings } from "../../provider-launch-config.js";

export interface OmpRuntimeLaunch {
  cwd: string;
  argv: string[];
  env?: Record<string, string>;
  /** Start OMP as `[...wrap, ...argv]`. */
  wrap?: readonly [string, ...string[]];
  protocolMode?: "rpc" | "rpc-ui";
  model?: string;
  thinkingOptionId?: string;
  modeId?: string;
  session?: string;
  noSession?: boolean;
  extraArgs?: string[];
}

export interface OmpStartSessionInput {
  cwd: string;
  signal?: AbortSignal;
  env?: Record<string, string>;
  /** The agent's launch wrap; every OMP process started for the agent runs behind it. */
  wrap?: readonly [string, ...string[]];
  protocolMode?: "rpc" | "rpc-ui";
  model?: string;
  thinkingOptionId?: string;
  modeId?: string;
  session?: string;
  noSession?: boolean;
  systemPrompt?: string;
  extraArgs?: string[];
}

export interface OmpPromptInput {
  message: string;
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  streamingBehavior?: "steer" | "followUp";
}

export interface OmpRuntimeSession {
  readonly environment: Record<string, string>;
  onEvent(callback: (event: OmpRuntimeEvent) => void): () => void;
  // With streamingBehavior, a busy OMP queues the message instead of rejecting it, and an
  // idle OMP starts a run with it. Omitting streamingBehavior defaults to "followUp" so a
  // prompt racing an autonomous turn queues instead of failing.
  prompt(input: OmpPromptInput): Promise<OmpPromptAck>;
  compact(customInstructions?: string): Promise<void>;
  setAutoCompaction(enabled: boolean): Promise<void>;
  abort(canRetire?: () => boolean): Promise<void>;
  getState(): Promise<OmpSessionState>;
  setFastMode(enabled: boolean): Promise<{ enabled: boolean; active: boolean }>;
  getMessages(): Promise<OmpAgentMessage[]>;
  getAvailableModels(timeoutMs?: number | null): Promise<OmpModel[]>;
  setModel(provider: string, modelId: string): Promise<OmpModel>;
  setThinkingLevel(level: OmpThinkingLevel): Promise<void>;
  getSessionStats(): Promise<OmpSessionStats>;
  getCommands(): Promise<OmpRpcSlashCommand[]>;
  setSubagentSubscription(level: OmpSubagentSubscriptionLevel): Promise<void>;
  setEventFilter(filter: OmpEventFilter): Promise<OmpEventFilterResult>;
  setHostTools(tools: OmpRpcHostToolDefinition[]): Promise<string[]>;
  sendHostToolResult(result: OmpRpcHostToolResult): void;
  sendHostToolUpdate(update: OmpRpcHostToolUpdate): void;
  branch(entryId: string): Promise<{ text: string }>;
  getBranchMessages(): Promise<Array<{ entryId: string; text: string }>>;
  activeBranchEntryId?: string;
  steer(
    message: string,
    images?: Array<{ type: "image"; data: string; mimeType: string }>,
  ): Promise<void>;
  handoff(customInstructions?: string): Promise<void>;
  respondToExtensionUiRequest(id: string, response: OmpExtensionUiResponse): void;
  cancelExtensionUiRequest(id: string): void;
  close(): Promise<void>;
}

export interface OmpRuntime {
  startSession(input: OmpStartSessionInput): Promise<OmpRuntimeSession>;
}

export function buildOmpLaunch(input: {
  command: [string, ...string[]];
  runtimeSettings?: ProviderRuntimeSettings;
  session: OmpStartSessionInput;
}): OmpRuntimeLaunch {
  const command =
    input.runtimeSettings?.command?.mode === "replace" && input.runtimeSettings.command.argv[0]
      ? input.runtimeSettings.command.argv
      : input.command;
  const argv = [...command];

  const protocolMode = input.session.protocolMode ?? "rpc";
  appendOmpLaunchArgs(argv, input.session, protocolMode);

  return {
    cwd: input.session.cwd,
    argv,
    env:
      input.runtimeSettings?.env || input.session.env
        ? {
            ...input.runtimeSettings?.env,
            ...input.session.env,
          }
        : undefined,
    wrap: input.session.wrap,
    model: input.session.model,
    thinkingOptionId: input.session.thinkingOptionId,
    protocolMode,
    modeId: input.session.modeId,
    session: input.session.session,
    noSession: input.session.noSession,
    extraArgs: input.session.extraArgs,
  };
}

function appendOmpLaunchArgs(
  argv: string[],
  session: OmpStartSessionInput,
  protocolMode: "rpc" | "rpc-ui",
): void {
  if (!hasModeFlag(argv)) {
    argv.push("--mode", protocolMode);
  }
  if (session.extraArgs?.length) {
    argv.push(...session.extraArgs);
  }
  if (session.model) {
    argv.push("--model", session.model);
  }
  if (session.thinkingOptionId) {
    argv.push("--thinking", session.thinkingOptionId);
  }
  if (session.noSession) {
    argv.push("--no-session");
  } else if (session.session) {
    argv.push("--session", session.session);
  }
}

function hasModeFlag(argv: string[]): boolean {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--mode") {
      return true;
    }
    if (argv[i]?.startsWith("--mode=")) {
      return true;
    }
  }
  return false;
}

import type { ProviderOptions, ToolCallImage } from "@getpaseo/protocol/agent-types";
import { parseMcpToolName } from "@getpaseo/protocol/mcp-tool-name";
import {
  getRasterImageMimeTypeFromPath,
  normalizeRasterImageMimeType,
} from "@getpaseo/protocol/raster-image";
import { readFileStamp } from "../../../utils/file-stamp.js";
import { isWebUrl } from "./tool-call-detail-primitives.js";
import {
  createBoundedNdJsonStream,
  type ProviderStreamLimitError,
} from "@getpaseo/protocol/provider-line-reader";
import { ACPProviderOptionsSchema } from "./acp-options.js";
import { applyProviderOptionsPatch } from "../option-controls.js";
import { assertChangesAreLive } from "../provider-options.js";
import { type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";

import type { ProviderCatalogRefreshMode, ProviderLaunch } from "@getpaseo/plugin/server/provider";
import {
  AcpSubagentSessions,
  contentBlockToText,
  resolveSubAgentToolCallDetail,
  type AcpSubagentRecord,
  type AcpSubagentRow,
  type AcpSubagentUpsertPatch,
} from "@getpaseo/plugin/internal/acp-subagents";
import { resolveDaemonVersion } from "../../daemon-version.js";
import { terminateWithTreeKill } from "../../../utils/tree-kill.js";
import type { ProcessTerminator } from "../../../utils/tree-kill.js";
import type {
  ReadableStream as NodeReadableStream,
  WritableStream as NodeWritableStream,
} from "node:stream/web";
import {
  client,
  methods,
  PROTOCOL_VERSION,
  type AgentCapabilities as ACPAgentCapabilities,
  type Error as ACPError,
  type AnyMessage,
  type ClientCapabilities as ACPClientCapabilities,
  type ClientConnection,
  type ConfigOptionUpdate,
  type ContentBlock,
  type CreateTerminalRequest,
  type CurrentModeUpdate,
  type EnvVariable,
  type InitializeRequest,
  type InitializeResponse,
  type KillTerminalRequest,
  type ListSessionsResponse,
  type LoadSessionResponse,
  type McpServer,
  type NewSessionResponse,
  type PermissionOption,
  type Plan,
  type PromptRequest,
  type PromptResponse,
  type ReadTextFileRequest,
  type ReleaseTerminalRequest,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ResumeSessionResponse,
  type SessionConfigOption,
  type SessionInfoUpdate,
  type SessionMode,
  type SessionNotification,
  type SessionUpdate,
  type TerminalOutputRequest,
  type TerminalOutputResponse,
  type ToolCall,
  type ToolCallContent,
  type ToolCallLocation,
  type ToolCallStatus,
  type ToolCallUpdate,
  type ToolKind,
  type UsageUpdate,
  type WaitForTerminalExitRequest,
  type WriteTextFileRequest,
  type Stream as ACPStream,
} from "@agentclientprotocol/sdk";
import type { Logger } from "pino";
import { z } from "zod";

import {
  getAgentStreamEventTurnId,
  type AgentCapabilityFlags,
  type AgentClient,
  type AgentCreateConfigUnattendedInput,
  type AgentDraftControls,
  type AgentOptionControl,
  type AgentLaunchContext,
  type AgentMetadata,
  type AgentMode,
  type AgentModelDefinition,
  type AgentPermissionRequest,
  type McpToolIdentity,
  type AgentPermissionRequestKind,
  type AgentPermissionResponse,
  type AgentPersistenceHandle,
  type AgentPromptContentBlock,
  type AgentPromptInput,
  type AgentResumePurpose,
  type AgentCreateSessionOptions,
  resolveResumeSessionConfig,
  type AgentResumeSessionOptions,
  type AgentRunOptions,
  type AgentRunResult,
  type AgentRuntimeInfo,
  type AgentSession,
  type AgentSessionConfig,
  type AgentSlashCommand,
  type AgentStreamEvent,
  type AgentTimelineItem,
  type AgentUsage,
  type AgentUsageSession,
  type FetchCatalogOptions,
  type ProviderRefreshContext,
  type ImportableProviderSession,
  type ImportProviderSessionContext,
  type ImportProviderSessionInput,
  type ListImportableSessionsOptions,
  type McpServerConfig,
  type ProviderCatalog,
  type ResolveAgentCreateConfigInput,
  type ResolveAgentCreateConfigResult,
  type ToolCallDetail,
  type ToolCallTimelineItem,
} from "../agent-sdk-types.js";
import {
  raceProviderRefreshAbort,
  runProviderRefreshActivity,
} from "../provider-refresh-deadline.js";
import {
  isDefaultAgentCreateConfigUnattended,
  resolveDefaultAgentCreateConfig,
} from "../create-agent-mode.js";
import { importSessionFromPersistence } from "../provider-session-import.js";
import { StaleProviderSessionError } from "../stale-provider-session-error.js";
import {
  defaultProviderExecutableError,
  checkProviderLaunchAvailable,
  createProviderEnv,
  createProviderEnvSpec,
  resolveProviderLaunch,
  type ProviderCommand,
  type ProviderRuntimeSettings,
  type ResolvedProviderLaunch,
} from "../provider-launch-config.js";
import { renderPromptAttachmentAsText } from "../prompt-attachments.js";
import { appendOrReplaceGrowingAssistantMessage, runProviderTurn } from "./provider-runner.js";
import { materializeToolCallImages, sanitizeToolCallImages } from "./provider-image-output.js";
import { resolveResumeProcessCwd } from "./resume-process-cwd.js";
import {
  buildStringCommandShellInvocation,
  createStringCommandShellEnvOverlay,
} from "../../../utils/string-command-shell.js";
import { spawnProcess } from "../../../utils/spawn.js";
import {
  type DiagnosticEntry,
  toDiagnosticErrorMessage,
  truncateForDiagnostic,
} from "./diagnostic-utils.js";
import { withTimeout } from "../../../utils/promise-timeout.js";

const ACP_AUTO_ACCEPT_FEATURE_ID = "auto_accept";

interface AcpSessionUpdateSchema {
  $defs?: {
    SessionUpdate?: {
      oneOf?: ReadonlyArray<{
        properties?: {
          sessionUpdate?: {
            const?: unknown;
          };
        };
      }>;
    };
  };
}

interface AcpSessionUpdateNotificationMessage {
  jsonrpc: "2.0";
  method: string;
  params: unknown;
}

const LegacySessionModelSchema = z.object({
  modelId: z.string(),
  name: z.string(),
  description: z.string().nullish(),
  _meta: z.record(z.string(), z.unknown()).nullish(),
});

const LegacySessionModelStateSchema = z.object({
  currentModelId: z.string(),
  availableModels: z.array(LegacySessionModelSchema),
  _meta: z.record(z.string(), z.unknown()).nullish(),
});

/**
 * Legacy ACP 0.17 model state returned at runtime on session setup responses
 * by providers that have not migrated to `configOptions`. SDK 2.x omits this
 * from its stable TypeScript types.
 */
export type SessionModelState = z.infer<typeof LegacySessionModelStateSchema>;

/**
 * Legacy ACP 0.17 usage summary returned at runtime on `PromptResponse.usage`.
 * SDK 2.x omits this from its stable TypeScript types.
 */
export interface Usage {
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  cachedReadTokens?: number | null;
  cachedWriteTokens?: number | null;
  thoughtTokens?: number | null;
  [key: string]: unknown;
}

interface ACPClientHandlers {
  requestPermission(
    params: RequestPermissionRequest,
    signal?: AbortSignal,
  ): Promise<RequestPermissionResponse>;
  sessionUpdate(params: SessionNotification): Promise<void>;
  extNotification?(method: string, params: Record<string, unknown>): Promise<void>;
  unknownSessionUpdate?(params: unknown): void;
  readTextFile?(params: ReadTextFileRequest): Promise<{ content: string }>;
  writeTextFile?(params: WriteTextFileRequest): Promise<Record<string, never>>;
  createTerminal?(params: CreateTerminalRequest): Promise<{ terminalId: string }>;
  terminalOutput?(params: TerminalOutputRequest): Promise<TerminalOutputResponse>;
  waitForTerminalExit?(params: WaitForTerminalExitRequest): Promise<TerminalExit>;
  releaseTerminal?(params: ReleaseTerminalRequest): Promise<void>;
  killTerminal?(params: KillTerminalRequest): Promise<Record<string, never>>;
}

const UNKNOWN_SESSION_UPDATE_METHOD = "$paseo/unknown_session_update";
const require = createRequire(import.meta.url);

function readKnownSessionUpdates(): ReadonlySet<string> {
  const schema =
    require("@agentclientprotocol/sdk/schema/v1/schema.json") as AcpSessionUpdateSchema;
  const updates = new Set<string>();
  for (const variant of schema.$defs?.SessionUpdate?.oneOf ?? []) {
    const tag = variant.properties?.sessionUpdate?.const;
    if (typeof tag === "string") updates.add(tag);
  }
  if (updates.size === 0) {
    throw new Error("ACP schema.json did not define any SessionUpdate variants");
  }
  return updates;
}

// SDK 2.x validates session/update against a closed union in SessionUpdateRouter.
// Rewrite unknown variants in-band so they bypass that router in FIFO wire order
// without throwing -32602 or logging console.error.
const KNOWN_SESSION_UPDATES: ReadonlySet<string> = readKnownSessionUpdates();

function isSessionUpdateNotification(
  message: unknown,
): message is AcpSessionUpdateNotificationMessage {
  if (!isRecord(message)) return false;
  return !("id" in message) && message.method === methods.client.session.update;
}

function isUnknownSessionUpdateTag(params: unknown): boolean {
  if (!isRecord(params)) return false;
  const update = params.update;
  if (!isRecord(update)) return false;
  const tag = update.sessionUpdate;
  return typeof tag === "string" && !KNOWN_SESSION_UPDATES.has(tag);
}

function bypassUnknownSessionUpdates(stream: ACPStream): ACPStream {
  return {
    writable: stream.writable,
    readable: stream.readable.pipeThrough(
      // highWaterMark: 0 keeps transform() strictly 1-for-1 with the SDK's reader loop
      // so unknown session/update frames stay in exact FIFO wire order.
      new TransformStream<AnyMessage, AnyMessage>(
        {
          transform(message, controller) {
            if (isSessionUpdateNotification(message) && isUnknownSessionUpdateTag(message.params)) {
              controller.enqueue({ ...message, method: UNKNOWN_SESSION_UPDATE_METHOD });
              return;
            }
            controller.enqueue(message);
          },
        },
        undefined,
        { highWaterMark: 0 },
      ),
    ),
  };
}

function connectACPClient(stream: ACPStream, handlers: ACPClientHandlers): ClientConnection {
  const app = client()
    .onRequest(methods.client.session.requestPermission, ({ params, signal }) =>
      handlers.requestPermission(params, signal),
    )
    .onNotification(methods.client.session.update, ({ params }) => handlers.sessionUpdate(params))
    .onNotification(
      UNKNOWN_SESSION_UPDATE_METHOD,
      (params) => params,
      ({ params }) => {
        handlers.unknownSessionUpdate?.(params);
      },
    )
    .onNotification("*", ({ method, params }) =>
      handlers.extNotification?.(method, isRecord(params) ? params : {}),
    );

  if (handlers.readTextFile) {
    const readTextFile = handlers.readTextFile.bind(handlers);
    app.onRequest(methods.client.fs.readTextFile, ({ params }) => readTextFile(params));
  }
  if (handlers.writeTextFile) {
    const writeTextFile = handlers.writeTextFile.bind(handlers);
    app.onRequest(methods.client.fs.writeTextFile, ({ params }) => writeTextFile(params));
  }
  if (handlers.createTerminal) {
    const createTerminal = handlers.createTerminal.bind(handlers);
    app.onRequest(methods.client.terminal.create, ({ params }) => createTerminal(params));
  }
  if (handlers.terminalOutput) {
    const terminalOutput = handlers.terminalOutput.bind(handlers);
    app.onRequest(methods.client.terminal.output, ({ params }) => terminalOutput(params));
  }
  if (handlers.waitForTerminalExit) {
    const waitForTerminalExit = handlers.waitForTerminalExit.bind(handlers);
    app.onRequest(methods.client.terminal.waitForExit, ({ params }) => waitForTerminalExit(params));
  }
  if (handlers.releaseTerminal) {
    const releaseTerminal = handlers.releaseTerminal.bind(handlers);
    app.onRequest(methods.client.terminal.release, ({ params }) => releaseTerminal(params));
  }
  if (handlers.killTerminal) {
    const killTerminal = handlers.killTerminal.bind(handlers);
    app.onRequest(methods.client.terminal.kill, ({ params }) => killTerminal(params));
  }

  return app.connect(bypassUnknownSessionUpdates(stream));
}

function readFiniteTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readPromptUsage(response: PromptResponse): Usage | undefined {
  const usage = (response as { usage?: unknown }).usage;
  if (!isRecord(usage)) return undefined;
  const inputTokens = readFiniteTokenCount(usage.inputTokens);
  const outputTokens = readFiniteTokenCount(usage.outputTokens);
  const cachedReadTokens = readFiniteTokenCount(usage.cachedReadTokens);
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
  };
}

function readSessionModels(models: unknown): SessionModelState | null {
  const parsed = LegacySessionModelStateSchema.safeParse(models);
  return parsed.success ? parsed.data : null;
}

function assertChildWithPipes(
  child: ChildProcess,
): asserts child is ChildProcessWithoutNullStreams {
  if (!child.stdin || !child.stdout || !child.stderr) {
    throw new Error("Child process did not expose stdio pipes");
  }
}

// Watch process failures as well as spawn errors: SDK 0.17 left initialize
// pending on EOF, while SDK 2.x rejects with a generic closed error before
// `close` drains stderr. Wait for `close` on transport close so the failure
// includes the launcher's diagnostic.
function rejectOnProcessFailure(child: ChildProcess, stderrChunks: string[]): Promise<never> {
  return new Promise<never>((_, reject) => {
    child.once("error", (error) => {
      const stderr = stderrChunks.join("").trim();
      reject(new Error(stderr ? `${String(error)}\n${stderr}` : String(error)));
    });
    child.once("close", (code, signal) => {
      const stderr = stderrChunks.join("").trim();
      const status = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
      reject(
        new Error(
          `ACP agent process exited before initialization completed (${status})${
            stderr ? `\n${stderr}` : ""
          }`,
        ),
      );
    });
  });
}

function awaitInitializeResponse({
  initialize,
  signal,
  processError,
  timeout,
}: {
  initialize: Promise<InitializeResponse>;
  signal: AbortSignal;
  processError: Promise<never>;
  timeout?: Promise<never> | null;
}): Promise<InitializeResponse> {
  const initializeOrProcessError = initialize.catch((error: unknown) => {
    if (signal.aborted && !isACPError(error)) {
      return processError;
    }
    throw error;
  });
  return Promise.race([initializeOrProcessError, processError, ...(timeout ? [timeout] : [])]);
}

function describeACPDisconnect(
  child: ChildProcess | null,
  streamFailure: ProviderStreamLimitError | null = null,
): string {
  if (streamFailure) {
    return streamFailure.message;
  }
  if (child?.signalCode) {
    return `ACP agent disconnected (signal ${child.signalCode})`;
  }
  if (child?.exitCode != null) {
    return `ACP agent disconnected (exit code ${child.exitCode})`;
  }
  return "ACP agent disconnected";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function isACPError(value: unknown): value is ACPError {
  return isRecord(value) && typeof value.message === "string" && typeof value.code === "number";
}

function isACPInvalidParams(error: unknown): boolean {
  return isACPError(error) && error.code === -32602;
}

function extractACPErrorDataMessage(data: unknown): string | null {
  if (typeof data === "string") {
    return data.trim() || null;
  }
  if (!isRecord(data)) {
    return null;
  }

  for (const key of ["details", "errorMessage", "message", "detail", "title"]) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }

  return extractACPErrorDataMessage(data.error);
}

export function summarizeACPRequestError(error: unknown): {
  message: string;
  code?: string;
  diagnostic?: string;
} {
  // Promise rejections are untyped, but the ACP SDK rejects JSON-RPC failures as response.error.
  if (isACPError(error)) {
    const code = String(error.code);
    const detail = extractACPErrorDataMessage(error.data);
    const message =
      detail && detail !== error.message ? `${error.message}: ${detail}` : error.message;
    const data = error.data === undefined ? "" : ` | data=${JSON.stringify(error.data)}`;
    return {
      message,
      code,
      diagnostic: `${message} | code=${code}${data}`,
    };
  }

  if (error instanceof Error) {
    return { message: error.message };
  }

  return { message: String(error) };
}

// Keeps the JSON-RPC code so callers can still tell invalid params from other failures.
class ACPRequestError extends Error {
  readonly code: number;

  constructor(error: ACPError) {
    super(summarizeACPRequestError(error).message, { cause: error });
    this.name = "ACPRequestError";
    this.code = error.code;
  }
}

function toACPRequestError(error: unknown): Error {
  if (!isACPError(error)) {
    return error instanceof Error ? error : new Error(String(error));
  }
  return new ACPRequestError(error);
}

async function resolveACPLaunch(
  commandConfig: ProviderCommand | undefined,
  [defaultBinary, ...defaultArgs]: [string, ...string[]],
): Promise<ResolvedProviderLaunch> {
  const launch = await resolveProviderLaunch({ commandConfig, defaultBinary });
  if (launch.source === "override") {
    return launch;
  }
  return { ...launch, args: [...launch.args, ...defaultArgs] };
}

function resolveTerminalCommand(
  command: string,
  args?: string[],
): { command: string; args: string[]; shell?: boolean } {
  if (args && args.length > 0) {
    return { command, args };
  }

  if (!/\s/.test(command.trim())) {
    return { command, args: [] };
  }

  const shell = buildStringCommandShellInvocation({ command, windowsShell: "cmd" });
  return { command: shell.shell, args: shell.args, shell: false };
}

function formatDurationMs(startedAt: number): string {
  return `${Math.max(0, Date.now() - startedAt)}ms`;
}

function pushACPStderrRow(rows: DiagnosticEntry[], stderrChunks: string[]): void {
  const stderr = stderrChunks.join("").trim();
  if (!stderr) {
    return;
  }
  rows.push({
    label: "ACP stderr",
    value: truncateForDiagnostic(stderr),
  });
}

export const DEFAULT_ACP_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsSessionListing: true,
  supportsDynamicModes: true,
  supportsMcpServers: true,
  supportsAppendSystemPrompt: false,
  supportsReasoningStream: true,
  supportsToolInvocations: true,
  supportsRewindConversation: false,
  supportsRewindFiles: false,
  supportsRewindBoth: false,
};

function acpSessionListRequest(cursor: string | null | undefined, cwd: string | undefined) {
  return {
    ...(cursor ? { cursor } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

const BASE_ACP_CLIENT_CAPABILITIES: ACPClientCapabilities = {
  fs: {
    readTextFile: false,
    writeTextFile: false,
  },
  terminal: true,
};

export type ACPClientCapabilityMeta = Record<string, unknown>;

export function buildACPClientCapabilities(
  meta?: ACPClientCapabilityMeta,
  override?: ACPClientCapabilities,
  options?: { advertiseSubagents?: boolean },
): ACPClientCapabilities {
  const capabilities: ACPClientCapabilities = {
    ...BASE_ACP_CLIENT_CAPABILITIES,
    ...override,
    fs: {
      ...BASE_ACP_CLIENT_CAPABILITIES.fs,
      ...override?.fs,
    },
  };
  if (options?.advertiseSubagents && !("subagents" in (override ?? {}))) {
    capabilities.subagents = {};
  }
  return meta && Object.keys(meta).length > 0 ? { ...capabilities, _meta: meta } : capabilities;
}

// Suppress interactive auth side-effects (e.g. Gemini CLI opening a Google
// sign-in URL in the browser) when probing an ACP agent for models/modes.
// NO_BROWSER is honored by Gemini CLI; other ACP agents ignore it.
const PROBE_ENV: Record<string, string> = { NO_BROWSER: "true" };
const ACP_DIAGNOSTIC_PHASE_TIMEOUT_MS = 20_000;
const ACP_PROBE_CLOSE_TIMEOUT_MS = 2_000;
// Archive and delete await close(). The ACP SDK does not reject a pending
// request when the provider never answers, so these calls must be bounded
// or the provider process is never terminated.
const ACP_CLOSE_REQUEST_TIMEOUT_MS = 2_000;
const ACP_DISCONNECT_EXIT_GRACE_MS = 1_000;
const ACP_INTERRUPT_GRACE_MS = 10_000;
const ACP_INTERRUPT_KILL_GRACE_MS = 2_000;
const ACP_IMPORT_HISTORY_LOAD_TIMEOUT_MS = 30_000;
const ACP_IMPORT_HISTORY_BUDGET_MS = 60_000;

/**
 * An ACP agent publishes its slash-command inventory incrementally. Wait this
 * long without another batch before treating the inventory as complete. MiniMax
 * publishes its skills about 350ms after its built-in commands.
 */
const COMMAND_INVENTORY_QUIET_MS = 600;
const COMMAND_INVENTORY_POLL_MS = 25;

function summarizeMalformedACPStdoutError(error: unknown): { type: string; message: string } {
  return {
    type: error instanceof Error ? error.name : typeof error,
    message: "ACP stdout line was not valid JSON",
  };
}

function normalizeACPIncomingMessage(message: AnyMessage): AnyMessage {
  if (
    "id" in message &&
    !("method" in message) &&
    typeof message.id === "string" &&
    /^\d+$/.test(message.id)
  ) {
    const numericId = Number(message.id);
    if (Number.isSafeInteger(numericId)) {
      return {
        ...message,
        // COMPAT(deepseek-tui-acp-id): added v0.1.78, remove after 2026-11-19
        // once the ACP SDK accepts stringified numeric response IDs.
        id: numericId,
      } as AnyMessage;
    }
  }
  return message;
}

export function createLoggedNdJsonStream(
  output: NodeWritableStream,
  input: NodeReadableStream,
  options: {
    logger: Logger;
    provider: string;
    closeOnStreamLimit?: boolean;
    onStreamLimit?: (error: ProviderStreamLimitError) => void;
  },
): ACPStream {
  return createBoundedNdJsonStream<AnyMessage>(output, input, {
    closeOnStreamLimit: options.closeOnStreamLimit,
    onStreamLimit: options.onStreamLimit,
    onInvalidJson: ({ error }) => {
      options.logger.warn(
        {
          err: summarizeMalformedACPStdoutError(error),
          provider: options.provider,
        },
        "ACP agent emitted non-JSON stdout; ignoring line",
      );
    },
    onParsedMessage: ({ message }) => {
      if (typeof message !== "object" || message === null || Array.isArray(message)) {
        options.logger.warn(
          {
            err: summarizeMalformedACPStdoutError(new TypeError("Expected JSON object message")),
            provider: options.provider,
          },
          "ACP agent emitted non-JSON stdout; ignoring line",
        );
        return undefined;
      }
      return normalizeACPIncomingMessage(message as AnyMessage);
    },
  }) as ACPStream;
}

// Lets a provider that publishes its slash commands through a vendor-specific
// ACP extension notification (rather than the standard
// `available_commands_update` session update) translate that payload into Paseo
// slash commands, without the generic ACP session/client carrying any vendor
// knowledge. Return the parsed commands (possibly empty) for a notification this
// provider owns, or null to ignore notifications it does not handle.
export type ACPExtensionCommandsParser = (
  method: string,
  params: Record<string, unknown>,
) => AgentSlashCommand[] | null;

/**
 * Context handed to an {@link ACPCatalogModelResolver} during `fetchCatalog`. It exposes
 * the already-derived models plus the live probe session so a resolver can refine them
 * (e.g. switch through each model to read back per-model options) without re-implementing
 * the catalog plumbing.
 */
export interface ACPCatalogModelResolverContext {
  connection: Pick<ClientConnection, "agent">;
  sessionId: string;
  models: AgentModelDefinition[];
  configOptions: SessionConfigOption[] | null | undefined;
  runRequest: <T>(request: () => Promise<T>) => Promise<T>;
  transformConfigOptions: (configOptions: SessionConfigOption[]) => SessionConfigOption[];
  logger: Logger;
  provider: string;
}

/**
 * Providers own model discovery through this hook, including extension RPCs. Without a
 * resolver, the base client derives models from the initial session response. The client
 * owns the probe lifetime and refresh deadline; resolvers return the complete model list.
 */
export type ACPCatalogModelResolver = (
  context: ACPCatalogModelResolverContext,
) => Promise<AgentModelDefinition[]>;

async function checkACPLaunch(
  runtimeSettings: ProviderRuntimeSettings | undefined,
  defaultCommand: [string, ...string[]],
  launchEnv?: Record<string, string>,
) {
  const launch = await resolveACPLaunch(runtimeSettings?.command, defaultCommand);
  const availability = await checkProviderLaunchAvailable({
    ...launch,
    env: createProviderEnv({ runtimeSettings, overlays: [launchEnv] }),
  });
  return {
    launch,
    availability,
    command: availability.available ? (availability.resolvedPath ?? launch.command) : undefined,
  };
}

export type ACPProcessSpawner = typeof spawnProcess;

interface ACPAgentClientOptions {
  provider: string;
  // Provider id usage sources match a session against; ACP sessions without one report no usage.
  usageProvider?: string;
  logger: Logger;
  runtimeSettings?: ProviderRuntimeSettings;
  defaultCommand: [string, ...string[]];
  defaultModes?: AgentMode[];
  catalogModelResolver?: ACPCatalogModelResolver;
  modelTransformer?: (models: AgentModelDefinition[]) => AgentModelDefinition[];
  sessionResponseTransformer?: (response: SessionStateResponse) => SessionStateResponse;
  configOptionsTransformer?: (configOptions: SessionConfigOption[]) => SessionConfigOption[];
  configFeatureOptions?: ACPConfigFeatureOption[];
  clientCapabilities?: ACPClientCapabilities;
  clientCapabilityMeta?: ACPClientCapabilityMeta;
  modeIdTransformer?: (modeId: string) => string | null;
  toolSnapshotTransformer?: ACPToolSnapshotTransformer;
  providerModeWriter?: (
    context: ACPProviderModeWriterContext,
  ) => Promise<ACPProviderModeWriteResult>;
  selectInitialModelExplicitly?: boolean;
  beforeModeWriter?: (context: ACPProviderModeWriterContext) => Promise<ACPBeforeModeWriteResult>;
  thinkingOptionWriter?: (
    connection: ClientConnection,
    sessionId: string,
    thinkingOptionId: string,
  ) => Promise<void>;
  capabilities?: AgentCapabilityFlags;
  extensionCommandsParser?: ACPExtensionCommandsParser;
  waitForInitialCommands?: boolean;
  initialCommandsWaitTimeoutMs?: number;
  interruptGraceMs?: number;
  interruptKillGraceMs?: number;
  terminateProcess?: ProcessTerminator;
  spawnProcess?: ACPProcessSpawner;
  now?: () => number;
}

interface ACPAgentSessionOptions {
  provider: string;
  usageProvider?: string;
  logger: Logger;
  runtimeSettings?: ProviderRuntimeSettings;
  defaultCommand: [string, ...string[]];
  defaultModes: AgentMode[];
  modelTransformer?: (models: AgentModelDefinition[]) => AgentModelDefinition[];
  sessionResponseTransformer?: (response: SessionStateResponse) => SessionStateResponse;
  configOptionsTransformer?: (configOptions: SessionConfigOption[]) => SessionConfigOption[];
  configFeatureOptions?: ACPConfigFeatureOption[];
  clientCapabilities?: ACPClientCapabilities;
  clientCapabilityMeta?: ACPClientCapabilityMeta;
  modeIdTransformer?: (modeId: string) => string | null;
  toolSnapshotTransformer?: ACPToolSnapshotTransformer;
  providerModeWriter?: (
    context: ACPProviderModeWriterContext,
  ) => Promise<ACPProviderModeWriteResult>;
  selectInitialModelExplicitly?: boolean;
  beforeModeWriter?: (context: ACPProviderModeWriterContext) => Promise<ACPBeforeModeWriteResult>;
  thinkingOptionWriter?: (
    connection: ClientConnection,
    sessionId: string,
    thinkingOptionId: string,
  ) => Promise<void>;
  capabilities: AgentCapabilityFlags;
  extensionCommandsParser?: ACPExtensionCommandsParser;
  handle?: AgentPersistenceHandle;
  resumePurpose?: AgentResumePurpose;
  configuredModelIds?: readonly string[];
  agentId?: string;
  launchEnv?: Record<string, string>;
  /** Start the agent, and every terminal it asks for, as `[...wrap, command, ...args]`. */
  wrap?: AgentLaunchContext["wrap"];
  waitForInitialCommands?: boolean;
  initialCommandsWaitTimeoutMs?: number;
  interruptGraceMs?: number;
  interruptKillGraceMs?: number;
  terminateProcess?: ProcessTerminator;
  spawnProcess?: ACPProcessSpawner;
}

export interface SpawnedACPProcess {
  child: ChildProcessWithoutNullStreams;
  connection: ClientConnection;
  initialize: InitializeResponse;
  stderrChunks?: string[];
}

type ACPProbeProcess = SpawnedACPProcess & { ownsProcessGroup?: boolean };
type UninitializedACPProcess = Omit<ACPProbeProcess, "initialize"> & {
  initialize?: InitializeResponse;
};

interface ACPProcessTransport {
  child: ChildProcessWithoutNullStreams;
  ownsProcessGroup?: boolean;
  connection: ClientConnection;
  stderrChunks: string[];
  spawnReady: Promise<void>;
  processError: Promise<never>;
}

interface ACPImportPromptPreviews {
  firstPromptPreview: string | null;
  lastPromptPreview: string | null;
  hasConversation: boolean;
}

interface ACPImportPromptCacheEntry extends ACPImportPromptPreviews {
  updatedAt: string | null;
}

class ACPImportHistoryCollector {
  private readonly prompts = new Map<
    string,
    {
      completed: string[];
      current: { messageId: string | null; text: string } | null;
      hasConversation: boolean;
    }
  >();

  begin(sessionId: string): void {
    this.prompts.set(sessionId, { completed: [], current: null, hasConversation: false });
  }

  accept(params: SessionNotification): void {
    const state = this.prompts.get(params.sessionId);
    if (!state) return;
    const update = params.update;
    if (isACPConversationUpdate(update)) state.hasConversation = true;
    if (
      update.sessionUpdate !== "user_message_chunk" ||
      update._meta?.hideFromScrollback === true
    ) {
      this.flushCurrent(state);
      return;
    }

    const text = contentBlockToText(update.content);
    if (!text) return;
    const messageId = update.messageId ?? null;
    if (state.current?.messageId && messageId !== state.current.messageId) {
      this.flushCurrent(state);
    }
    state.current ??= { messageId, text: "" };
    state.current.text += text;
  }

  finish(sessionId: string): ACPImportPromptPreviews {
    const state = this.prompts.get(sessionId);
    if (!state) {
      return { firstPromptPreview: null, lastPromptPreview: null, hasConversation: false };
    }
    this.flushCurrent(state);
    this.prompts.delete(sessionId);
    return {
      firstPromptPreview: normalizeACPImportPromptPreview(state.completed[0] ?? null),
      lastPromptPreview: normalizeACPImportPromptPreview(state.completed.at(-1) ?? null),
      hasConversation: state.hasConversation,
    };
  }

  discard(sessionId: string): void {
    this.prompts.delete(sessionId);
  }

  private flushCurrent(state: {
    completed: string[];
    current: { messageId: string | null; text: string } | null;
    hasConversation: boolean;
  }): void {
    if (state.current?.text.trim()) state.completed.push(state.current.text);
    state.current = null;
  }
}

export type ACPToolSnapshotTransformer = (
  snapshot: ACPToolSnapshot,
  context: { mcpServerNames: readonly string[] },
) => ACPToolSnapshot;

export interface ACPToolSnapshot {
  toolCallId: string;
  title: string;
  /** The agent's own tool name, when it sends one. */
  name?: string;
  mcp?: McpToolIdentity;
  kind?: ToolKind | null;
  status?: ToolCallStatus | null;
  content?: ToolCallContent[] | null;
  locations?: ToolCallLocation[] | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  images?: ToolCallImage[];
  imageContentDigest?: string | null;
}

interface PendingPermission {
  request: AgentPermissionRequest;
  options: PermissionOption[];
  resolve: (response: RequestPermissionResponse) => void;
  reject: (error: Error) => void;
  ownerSessionId: string;
  turnId: string | null;
  toolCallId: string;
  cleanup?: () => void;
}

interface PendingUserMessage {
  text: string;
  messageId?: string;
}

export type SessionStateResponse = (
  | NewSessionResponse
  | LoadSessionResponse
  | ResumeSessionResponse
) & {
  models?: SessionModelState | null;
};

interface TerminalExit {
  exitCode?: number | null;
  signal?: string | null;
}

interface TerminalEntry {
  running: boolean;
  id: string;
  child: ChildProcess;
  output: string;
  truncated: boolean;
  outputByteLimit: number | null;
  exit: TerminalExit | null;
  waitForExit: Promise<TerminalExit>;
  resolveExit: (exit: TerminalExit) => void;
  rejectExit: (error: Error) => void;
}

export interface ConfigOptionSelector {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
  metadata?: AgentMetadata;
  /** The agent's own `_meta` on this option, as sent on the wire. */
  agentMeta?: Record<string, unknown>;
}

export interface ACPConfigFeatureOption {
  id: string;
  configId: string;
  category?: string;
  label: string;
  description?: string;
  tooltip?: string;
  icon?: string;
  emptyOptionLabel?: string;
}

export type SelectConfigOption = Extract<SessionConfigOption, { type: "select" }>;
interface SelectConfigChoice {
  value: string;
  name: string;
  description?: string | null;
  group?: string;
  _meta?: Record<string, unknown> | null;
}
type AvailableACPModel = NonNullable<SessionModelState["availableModels"]>[number];

interface ACPModeSelection {
  availableMode: AgentMode | null;
  configOption: SelectConfigOption | null;
  configChoice: SelectConfigChoice | null;
  hasAvailableModes: boolean;
}

interface ACPModelSelection {
  availableModel: AvailableACPModel | null;
  configOption: SelectConfigOption | null;
  configChoice: SelectConfigChoice | null;
  hasAvailableModels: boolean;
}

export interface ACPProviderModeWriterContext {
  connection: ClientConnection;
  sessionId: string;
  requestedModeId: string;
  currentModeId: string | null;
  selection: ACPModeSelection;
  configOptions: SessionConfigOption[];
  logger: Logger;
}

export interface ACPProviderModeWriteResult {
  handled: boolean;
  currentModeId?: string;
  configOptions?: SessionConfigOption[];
}

export interface ACPBeforeModeWriteResult {
  configOptions?: SessionConfigOption[];
}

export function mapACPUsage(usage: Usage | null | undefined): AgentUsage | undefined {
  if (!usage) {
    return undefined;
  }

  return {
    inputTokens: usage.inputTokens ?? undefined,
    outputTokens: usage.outputTokens ?? undefined,
    cachedInputTokens: usage.cachedReadTokens ?? undefined,
  };
}

export function resolveACPModeSelection({
  modeId,
  availableModes,
  configOptions,
}: {
  modeId: string;
  availableModes: AgentMode[];
  configOptions: SessionConfigOption[] | null | undefined;
}): ACPModeSelection {
  const configOption = findSelectConfigOption({ configOptions, category: "mode" });
  return {
    availableMode: availableModes.find((mode) => mode.id === modeId) ?? null,
    configOption,
    configChoice: findSelectConfigChoice({ option: configOption, value: modeId }),
    hasAvailableModes: availableModes.length > 0,
  };
}

export function resolveACPModelSelection({
  modelId,
  availableModels,
  configOptions,
}: {
  modelId: string;
  availableModels: AvailableACPModel[] | null | undefined;
  configOptions: SessionConfigOption[] | null | undefined;
}): ACPModelSelection {
  const configOption = findSelectConfigOption({ configOptions, category: "model" });
  return {
    availableModel: availableModels?.find((model) => model.modelId === modelId) ?? null,
    configOption,
    configChoice: findSelectConfigChoice({ option: configOption, value: modelId }),
    hasAvailableModels: Boolean(availableModels?.length),
  };
}

export function deriveModesFromACP(
  fallbackModes: AgentMode[],
  modeState?: { availableModes?: SessionMode[] | null; currentModeId?: string | null } | null,
  configOptions?: SessionConfigOption[] | null,
): { modes: AgentMode[]; currentModeId: string | null } {
  if (modeState?.availableModes?.length) {
    return {
      modes: modeState.availableModes.map((mode) => ({
        id: mode.id,
        label: mode.name,
        description: mode.description ?? undefined,
      })),
      currentModeId: modeState.currentModeId ?? null,
    };
  }

  const modeOption = findSelectConfigOption({ configOptions, category: "mode" });
  if (modeOption) {
    const flatOptions = flattenSelectOptions(modeOption.options);
    return {
      modes: flatOptions.map((option) => ({
        id: option.value,
        label: option.name,
        description: option.description ?? undefined,
      })),
      currentModeId: modeOption.currentValue,
    };
  }

  return {
    modes: fallbackModes,
    currentModeId: null,
  };
}

export function deriveModelDefinitionsFromACP(
  provider: string,
  models: SessionModelState | null | undefined,
  configOptions?: SessionConfigOption[] | null,
): AgentModelDefinition[] {
  const sessionThinking = deriveSessionThinking(configOptions);

  if (models?.availableModels?.length) {
    return models.availableModels.map((model) => {
      const isDefault = model.modelId === models.currentModelId;
      const thinking = deriveACPModelThinking({
        metadata: model._meta,
        isDefault,
        sessionThinking,
      });
      return {
        provider,
        id: model.modelId,
        label: model.name,
        description: model.description ?? undefined,
        isDefault,
        thinkingOptions: thinking.thinkingOptions,
        defaultThinkingOptionId: thinking.defaultThinkingOptionId,
      };
    });
  }

  const modelOptions = deriveSelectorOptions(configOptions, "model");
  return modelOptions.map((option) => {
    const thinking = deriveACPModelThinking({
      metadata: option.agentMeta,
      isDefault: option.isDefault === true,
      sessionThinking,
    });
    return {
      provider,
      id: option.id,
      label: option.label,
      description: option.description,
      isDefault: option.isDefault,
      thinkingOptions: thinking.thinkingOptions,
      defaultThinkingOptionId: thinking.defaultThinkingOptionId,
      metadata: option.metadata,
    };
  });
}

type ACPModelThinking = Pick<AgentModelDefinition, "thinkingOptions" | "defaultThinkingOptionId">;

const NO_THINKING: ACPModelThinking = {
  thinkingOptions: undefined,
  defaultThinkingOptionId: undefined,
};

// Some ACP agents describe each model's reasoning levels in the model's `_meta`.
const ACPReasoningEffortSchema = z.object({
  id: z.string().min(1),
  value: z.string().min(1).optional(),
  label: z.string(),
  description: z.string().nullish(),
  default: z.boolean().optional(),
});
type ACPReasoningEffort = z.infer<typeof ACPReasoningEffortSchema>;

const ACPModelReasoningSchema = z.object({
  supportsReasoningEffort: z.boolean().optional(),
  reasoningEffort: z.string().min(1).nullish(),
  reasoningEfforts: z.array(ACPReasoningEffortSchema).optional(),
  // Mistral Vibe lists a model's level ids as plain strings.
  thinking_levels: z.array(z.string().min(1)).optional(),
});

const ACPEffortOptionsSchema = z.array(z.object({ value: z.string().min(1), name: z.string() }));

function deriveEffortOptions(
  input: unknown,
  session: ACPModelThinking,
): ACPReasoningEffort[] | undefined {
  const { data: options } = ACPEffortOptionsSchema.safeParse(input);
  if (!options?.length) return undefined;
  const efforts: ACPReasoningEffort[] = options.map(({ value, name }) => ({
    id: value,
    label: name,
  }));
  const enabled = session.thinkingOptions?.find((option) => option.id === "enabled");
  if (enabled && !efforts.some((effort) => effort.id === enabled.id)) {
    efforts.push({ id: enabled.id, label: enabled.label, description: enabled.description });
  }
  return efforts;
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function deriveSessionThinking(
  configOptions: SessionConfigOption[] | null | undefined,
): ACPModelThinking {
  const thinkingOptions = deriveSelectorOptions(configOptions, "thought_level");
  if (thinkingOptions.length === 0) {
    return NO_THINKING;
  }
  return {
    thinkingOptions,
    defaultThinkingOptionId: thinkingOptions.find((option) => option.isDefault)?.id,
  };
}

// A model's own reasoning metadata describes that model. A model that reports none
// keeps the session's thought_level options, which describe the startup model.
function deriveACPModelThinking(input: {
  metadata: Record<string, unknown> | null | undefined;
  isDefault: boolean;
  sessionThinking: ACPModelThinking;
}): ACPModelThinking {
  const { metadata, isDefault, sessionThinking } = input;
  const parsed = ACPModelReasoningSchema.safeParse(metadata ?? {});
  if (!parsed.success) {
    return sessionThinking;
  }
  const { supportsReasoningEffort, reasoningEffort, thinking_levels } = parsed.data;
  const reasoningEfforts: ACPReasoningEffort[] | undefined =
    parsed.data.reasoningEfforts ??
    thinking_levels?.map((level) => ({ id: level, label: capitalize(level) })) ??
    deriveEffortOptions(metadata?.effortOptions, sessionThinking);
  if (supportsReasoningEffort === false || reasoningEfforts?.length === 0) {
    return NO_THINKING;
  }
  if (!reasoningEfforts) {
    return sessionThinking;
  }

  const ids = reasoningEfforts.map((effort) => effort.value ?? effort.id);
  if (new Set(ids).size !== ids.length) {
    return sessionThinking;
  }
  const markedDefault = reasoningEfforts.find((effort) => effort.default);
  const defaultCandidates = [
    isDefault ? sessionThinking.defaultThinkingOptionId : undefined,
    reasoningEffort,
    markedDefault ? (markedDefault.value ?? markedDefault.id) : undefined,
    // Vibe lists only level ids, so a model without a default keeps the level the agent is
    // currently on, when it offers that level.
    parsed.data.reasoningEfforts ? undefined : sessionThinking.defaultThinkingOptionId,
  ];
  const defaultThinkingOptionId =
    defaultCandidates.find((id) => id && ids.includes(id)) ?? undefined;
  return {
    thinkingOptions: reasoningEfforts.map((effort, index) => ({
      id: ids[index],
      label: effort.label,
      description: effort.description ?? undefined,
      isDefault: ids[index] === defaultThinkingOptionId,
    })),
    defaultThinkingOptionId,
  };
}

export function deriveControlsFromACP(
  configOptions: SessionConfigOption[] | null | undefined,
  featureOptions: ACPConfigFeatureOption[],
): AgentOptionControl[] {
  return featureOptions.flatMap((featureOption) => {
    const option = findSelectConfigFeatureOption(configOptions, featureOption);
    if (!option) {
      return [];
    }

    return [
      {
        type: "select",
        key: featureOption.id,
        label: featureOption.label,
        description: featureOption.description,
        tooltip: featureOption.tooltip,
        icon: featureOption.icon,
        choices: deriveConfigFeatureSelectOptions(option, featureOption).map((choice) => ({
          value: choice.id,
          label: choice.label,
          description: choice.description,
        })),
      },
    ];
  });
}

/** The feature selects as the agent reports them, keyed by feature id. */
function featureValuesFromACP(
  configOptions: SessionConfigOption[] | null | undefined,
  featureOptions: ACPConfigFeatureOption[],
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const featureOption of featureOptions) {
    const current = findSelectConfigFeatureOption(configOptions, featureOption)?.currentValue;
    if (current != null) values[featureOption.id] = current;
  }
  return values;
}

function isACPAutoAcceptEnabled(config: AgentSessionConfig): boolean {
  return config.providerOptions?.[ACP_AUTO_ACCEPT_FEATURE_ID] === true;
}

const ACP_AUTO_ACCEPT_CONTROL: AgentOptionControl = {
  type: "toggle",
  key: ACP_AUTO_ACCEPT_FEATURE_ID,
  label: "Auto Accept",
  description: "Automatically approves ACP permission prompts.",
  tooltip: "Auto accept permission prompts",
  icon: "shield-check",
};

function resolveACPCreateConfig(
  input: ResolveAgentCreateConfigInput,
): ResolveAgentCreateConfigResult {
  const isUnattendedCreate = input.unattended || input.parent?.isUnattended === true;
  const providerOptions =
    isUnattendedCreate && input.providerOptions?.[ACP_AUTO_ACCEPT_FEATURE_ID] === undefined
      ? { ...input.providerOptions, [ACP_AUTO_ACCEPT_FEATURE_ID]: true }
      : input.providerOptions;

  if (
    input.requestedMode === undefined &&
    isUnattendedCreate &&
    input.parent !== null &&
    input.parent.provider !== input.provider
  ) {
    return { modeId: undefined, providerOptions };
  }

  return resolveDefaultAgentCreateConfig({ ...input, providerOptions });
}

function isACPCreateConfigUnattended(input: AgentCreateConfigUnattendedInput): boolean {
  return (
    isDefaultAgentCreateConfigUnattended(input) ||
    input.config.providerOptions?.[ACP_AUTO_ACCEPT_FEATURE_ID] === true
  );
}

let cachedAcpClientInfo: { name: string; title: string; version: string } | null = null;

function resolveAcpClientInfo(): { name: string; title: string; version: string } {
  if (!cachedAcpClientInfo) {
    cachedAcpClientInfo = {
      name: "paseo",
      title: "Paseo",
      version: resolveDaemonVersion(import.meta.url),
    };
  }
  return cachedAcpClientInfo;
}

export class ACPAgentClient implements AgentClient {
  readonly provider: string;
  readonly catalogRefresh: ProviderCatalogRefreshMode = "on_demand";
  private readonly usageProvider?: string;
  readonly capabilities: AgentCapabilityFlags;
  readonly resolveCreateConfig = resolveACPCreateConfig;
  readonly isCreateConfigUnattended = isACPCreateConfigUnattended;

  protected readonly logger: Logger;
  protected readonly runtimeSettings?: ProviderRuntimeSettings;
  protected readonly defaultCommand: [string, ...string[]];
  protected readonly defaultModes: AgentMode[];
  private readonly catalogModelResolver?: ACPCatalogModelResolver;
  private readonly modelTransformer?: (models: AgentModelDefinition[]) => AgentModelDefinition[];
  private readonly sessionResponseTransformer?: (
    response: SessionStateResponse,
  ) => SessionStateResponse;
  private readonly configOptionsTransformer?: (
    configOptions: SessionConfigOption[],
  ) => SessionConfigOption[];
  private readonly configFeatureOptions: ACPConfigFeatureOption[];
  private readonly clientCapabilities?: ACPClientCapabilities;
  private readonly clientCapabilityMeta?: ACPClientCapabilityMeta;
  private readonly modeIdTransformer?: (modeId: string) => string | null;
  private readonly toolSnapshotTransformer?: ACPToolSnapshotTransformer;
  private readonly providerModeWriter?: (
    context: ACPProviderModeWriterContext,
  ) => Promise<ACPProviderModeWriteResult>;
  private readonly selectInitialModelExplicitly: boolean;
  private readonly beforeModeWriter?: (
    context: ACPProviderModeWriterContext,
  ) => Promise<ACPBeforeModeWriteResult>;
  private readonly thinkingOptionWriter?: (
    connection: ClientConnection,
    sessionId: string,
    thinkingOptionId: string,
  ) => Promise<void>;
  private readonly waitForInitialCommands: boolean;
  private readonly initialCommandsWaitTimeoutMs: number;
  private readonly interruptGraceMs?: number;
  private readonly interruptKillGraceMs?: number;
  private readonly extensionCommandsParser?: ACPExtensionCommandsParser;
  private readonly importPromptCache = new Map<string, ACPImportPromptCacheEntry>();
  private readonly now: () => number;
  protected readonly terminateProcess: ProcessTerminator;
  private readonly spawnChildProcess: ACPProcessSpawner;

  constructor(options: ACPAgentClientOptions) {
    this.provider = options.provider;
    this.usageProvider = options.usageProvider;
    this.terminateProcess = options.terminateProcess ?? terminateWithTreeKill;
    this.spawnChildProcess = options.spawnProcess ?? spawnProcess;
    this.capabilities = {
      supportsAppendSystemPrompt: false,
      ...(options.capabilities ?? DEFAULT_ACP_CAPABILITIES),
    };
    this.logger = options.logger.child({
      module: "agent",
      provider: options.provider,
    });
    this.runtimeSettings = options.runtimeSettings;
    this.defaultCommand = options.defaultCommand;
    this.defaultModes = options.defaultModes ?? [];
    this.catalogModelResolver = options.catalogModelResolver;
    this.modelTransformer = options.modelTransformer;
    this.sessionResponseTransformer = options.sessionResponseTransformer;
    this.configOptionsTransformer = options.configOptionsTransformer;
    this.configFeatureOptions = options.configFeatureOptions ?? [];
    this.clientCapabilities = options.clientCapabilities;
    this.clientCapabilityMeta = options.clientCapabilityMeta;
    this.modeIdTransformer = options.modeIdTransformer;
    this.toolSnapshotTransformer = options.toolSnapshotTransformer;
    this.providerModeWriter = options.providerModeWriter;
    this.selectInitialModelExplicitly = options.selectInitialModelExplicitly ?? false;
    this.beforeModeWriter = options.beforeModeWriter;
    this.thinkingOptionWriter = options.thinkingOptionWriter;
    this.waitForInitialCommands = options.waitForInitialCommands ?? false;
    this.initialCommandsWaitTimeoutMs = options.initialCommandsWaitTimeoutMs ?? 1500;
    this.interruptGraceMs = options.interruptGraceMs;
    this.interruptKillGraceMs = options.interruptKillGraceMs;
    this.extensionCommandsParser = options.extensionCommandsParser;
    this.now = options.now ?? Date.now;
  }

  resolveCapabilities(providerOptions?: ProviderOptions): AgentCapabilityFlags {
    const parsed = ACPProviderOptionsSchema.safeParse(providerOptions ?? {});
    if (!parsed.success || parsed.data.supportsMcpServers === undefined) {
      return this.capabilities;
    }
    return {
      ...this.capabilities,
      supportsMcpServers: parsed.data.supportsMcpServers,
    };
  }

  async createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
    options?: AgentCreateSessionOptions,
  ): Promise<AgentSession> {
    this.assertProvider(config);
    const providerOptions = ACPProviderOptionsSchema.parse(config.providerOptions ?? {});
    const session = new ACPAgentSession(
      { ...config, provider: this.provider },
      {
        provider: this.provider,
        usageProvider: this.usageProvider,
        logger: this.logger,
        runtimeSettings: this.runtimeSettings,
        defaultCommand: this.defaultCommand,
        defaultModes: this.defaultModes,
        modelTransformer: this.modelTransformer,
        sessionResponseTransformer: this.sessionResponseTransformer,
        configOptionsTransformer: this.configOptionsTransformer,
        configFeatureOptions: this.configFeatureOptions,
        clientCapabilities: providerOptions.clientCapabilities ?? this.clientCapabilities,
        clientCapabilityMeta: this.clientCapabilityMeta,
        modeIdTransformer: this.modeIdTransformer,
        toolSnapshotTransformer: this.toolSnapshotTransformer,
        providerModeWriter: this.providerModeWriter,
        selectInitialModelExplicitly: this.selectInitialModelExplicitly,
        beforeModeWriter: this.beforeModeWriter,
        thinkingOptionWriter: this.thinkingOptionWriter,
        capabilities: this.resolveCapabilities(providerOptions),
        configuredModelIds: options?.configuredModelIds,
        agentId: launchContext?.agentId,
        launchEnv: launchContext?.env,
        wrap: launchContext?.wrap,
        extensionCommandsParser: this.extensionCommandsParser,
        waitForInitialCommands: this.waitForInitialCommands,
        initialCommandsWaitTimeoutMs: this.initialCommandsWaitTimeoutMs,
        interruptGraceMs: this.interruptGraceMs,
        interruptKillGraceMs: this.interruptKillGraceMs,
        terminateProcess: this.terminateProcess,
        spawnProcess: this.spawnChildProcess,
      },
    );
    await session.initializeNewSession();
    return session;
  }

  async resumeSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    launchContext?: AgentLaunchContext,
    options?: AgentResumeSessionOptions,
  ): Promise<ACPAgentSession> {
    if (handle.provider !== this.provider) {
      throw new Error(`Cannot resume ${handle.provider} handle with ${this.provider} provider`);
    }

    const storedConfig = coerceSessionConfigMetadata(handle.metadata);
    const mergedConfig = resolveResumeSessionConfig({
      provider: this.provider,
      metadata: storedConfig,
      overrides,
      authoritativeConfig: options?.authoritativeConfig,
    });
    const providerOptions = ACPProviderOptionsSchema.parse(mergedConfig.providerOptions ?? {});
    const session = new ACPAgentSession(mergedConfig, {
      provider: this.provider,
      usageProvider: this.usageProvider,
      logger: this.logger,
      runtimeSettings: this.runtimeSettings,
      defaultCommand: this.defaultCommand,
      defaultModes: this.defaultModes,
      modelTransformer: this.modelTransformer,
      sessionResponseTransformer: this.sessionResponseTransformer,
      configOptionsTransformer: this.configOptionsTransformer,
      configFeatureOptions: this.configFeatureOptions,
      clientCapabilities: providerOptions.clientCapabilities ?? this.clientCapabilities,
      clientCapabilityMeta: this.clientCapabilityMeta,
      modeIdTransformer: this.modeIdTransformer,
      toolSnapshotTransformer: this.toolSnapshotTransformer,
      providerModeWriter: this.providerModeWriter,
      beforeModeWriter: this.beforeModeWriter,
      thinkingOptionWriter: this.thinkingOptionWriter,
      capabilities: this.resolveCapabilities(providerOptions),
      handle,
      resumePurpose: options?.purpose,
      configuredModelIds: options?.configuredModelIds,
      agentId: launchContext?.agentId,
      launchEnv: launchContext?.env,
      wrap: launchContext?.wrap,
      extensionCommandsParser: this.extensionCommandsParser,
      waitForInitialCommands: this.waitForInitialCommands,
      initialCommandsWaitTimeoutMs: this.initialCommandsWaitTimeoutMs,
      interruptGraceMs: this.interruptGraceMs,
      interruptKillGraceMs: this.interruptKillGraceMs,
      terminateProcess: this.terminateProcess,
      spawnProcess: this.spawnChildProcess,
    });
    await session.initializeResumedSession();
    return session;
  }

  async fetchCatalog(
    options: FetchCatalogOptions,
    context?: ProviderRefreshContext,
  ): Promise<ProviderCatalog> {
    const cwd = options.scope === "global" ? homedir() : options.cwd;
    let probe: UninitializedACPProcess | null = null;
    let probeSessionId: string | null = null;
    let probeSessionPromise: Promise<NewSessionResponse> | null = null;
    let closePromise: Promise<void> | null = null;
    const closeProbe = (): Promise<void> => {
      if (!probe) return Promise.resolve();
      closePromise ??= (async () => {
        if (!probeSessionId && probeSessionPromise) {
          try {
            probeSessionId = (
              await withTimeout(
                probeSessionPromise,
                ACP_PROBE_CLOSE_TIMEOUT_MS,
                `ACP probe session/new cleanup timed out after ${ACP_PROBE_CLOSE_TIMEOUT_MS}ms`,
              )
            ).sessionId;
          } catch (error) {
            this.logger.debug(
              { err: error },
              "ACP probe session/new did not finish during cleanup",
            );
          }
        }
        await this.closeProbe(probe, probeSessionId);
      })();
      return closePromise;
    };
    const handleAbort = () => void closeProbe().catch(() => undefined);
    context?.signal.addEventListener("abort", handleAbort, { once: true });

    try {
      const initializedProbe = await runProviderRefreshActivity(context, "initialize", () =>
        raceProviderRefreshAbort(
          context?.signal,
          this.spawnProcess(PROBE_ENV, {
            providerOptions: options.providerOptions,
            onSpawned: (spawned) => {
              probe = spawned;
              if (context?.signal.aborted) void closeProbe().catch(() => undefined);
            },
          }),
        ),
      );
      probe = initializedProbe;
      probeSessionPromise = this.runACPRequest(() =>
        initializedProbe.connection.agent.request(methods.agent.session.new, {
          cwd,
          mcpServers: [],
        }),
      );
      const response = await runProviderRefreshActivity(context, "session/new", () =>
        raceProviderRefreshAbort(context?.signal, probeSessionPromise!),
      );
      probeSessionId = response.sessionId;
      const transformed = this.transformSessionResponse(response);
      const derivedModels = deriveModelDefinitionsFromACP(
        this.provider,
        transformed.models,
        transformed.configOptions,
      );
      const models = this.catalogModelResolver
        ? await runProviderRefreshActivity(context, "catalog.resolve", () =>
            raceProviderRefreshAbort(
              context?.signal,
              this.catalogModelResolver?.({
                connection: initializedProbe.connection,
                sessionId: response.sessionId,
                models: derivedModels,
                configOptions: transformed.configOptions,
                runRequest: (request) => this.runACPRequest(request),
                transformConfigOptions: (configOptions) =>
                  this.configOptionsTransformer
                    ? this.configOptionsTransformer(configOptions)
                    : configOptions,
                logger: this.logger,
                provider: this.provider,
              }) ?? Promise.resolve(derivedModels),
            ),
          )
        : derivedModels;
      const modeInfo = deriveModesFromACP(
        this.defaultModes,
        transformed.modes,
        transformed.configOptions,
      );
      return {
        models: this.modelTransformer ? this.modelTransformer(models) : models,
        modes: modeInfo.modes,
      };
    } finally {
      context?.signal.removeEventListener("abort", handleAbort);
      await closeProbe();
    }
  }

  async listControls(config: AgentSessionConfig): Promise<AgentDraftControls> {
    const options = config.providerOptions ?? {};
    if (this.configFeatureOptions.length === 0) {
      return { controls: [ACP_AUTO_ACCEPT_CONTROL], options };
    }

    this.assertProvider(config);
    const probe = await this.spawnProcess(PROBE_ENV);
    let probeSessionId: string | null = null;
    try {
      const response = await this.runACPRequest(() =>
        probe.connection.agent.request(methods.agent.session.new, {
          cwd: config.cwd,
          mcpServers: [],
        }),
      );
      probeSessionId = response.sessionId;
      const transformed = this.transformSessionResponse(response);
      return {
        controls: [
          ACP_AUTO_ACCEPT_CONTROL,
          ...deriveControlsFromACP(transformed.configOptions, this.configFeatureOptions),
        ],
        // The probe opened with the agent's own defaults, which a session would overwrite with
        // the set values, so those stand over the probe's reading.
        options: {
          ...featureValuesFromACP(transformed.configOptions, this.configFeatureOptions),
          ...options,
        },
      };
    } finally {
      await this.closeProbe(probe, probeSessionId);
    }
  }

  async listImportableSessions(
    options?: ListImportableSessionsOptions,
  ): Promise<ImportableProviderSession[]> {
    const history = new ACPImportHistoryCollector();
    const signal = options?.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    const probe = await this.spawnProcess(PROBE_ENV, {
      signal,
      deferCleanupOnError: true,
      ownsProcessGroup: true,
      client: this.buildProbeClient((params) => history.accept(params)),
    });
    try {
      return await this.listImportableSessionsFromProbe(probe, history, options, signal);
    } finally {
      if (signal.aborted) {
        await this.closeProbe(probe);
      } else {
        this.finishListingProbeCleanup(this.closeProbe(probe));
      }
    }
  }

  private async listImportableSessionsFromProbe(
    probe: SpawnedACPProcess,
    history: ACPImportHistoryCollector,
    options: ListImportableSessionsOptions | undefined,
    signal: AbortSignal,
  ): Promise<ImportableProviderSession[]> {
    signal.throwIfAborted();
    if (!probe.initialize.agentCapabilities?.sessionCapabilities?.list) {
      return [];
    }

    const sessions: ImportableProviderSession[] = [];
    const resultLimit = options?.limit ?? Number.POSITIVE_INFINITY;
    const scanLimit = Math.min(options?.scanLimit ?? 500, 500);
    const canLoadHistory = probe.initialize.agentCapabilities.loadSession === true;
    const historyDeadline = this.now() + ACP_IMPORT_HISTORY_BUDGET_MS;
    let scanned = 0;
    let cursor: string | null | undefined;
    for (;;) {
      signal.throwIfAborted();
      const page: ListSessionsResponse = await raceProviderRefreshAbort(
        signal,
        this.runACPRequest(() =>
          probe.connection.agent.request(
            methods.agent.session.list,
            acpSessionListRequest(cursor, options?.cwd),
          ),
        ),
      );
      for (const session of page.sessions) {
        signal.throwIfAborted();
        if (scanned >= scanLimit || sessions.length >= resultLimit) break;
        scanned += 1;
        const descriptor = await this.describeImportableSession(
          probe,
          history,
          session,
          canLoadHistory,
          historyDeadline,
          signal,
        );
        if (descriptor) sessions.push(descriptor);
      }
      cursor = page.nextCursor ?? null;
      if (!cursor) break;
      if (scanned >= scanLimit || sessions.length >= resultLimit) break;
    }

    signal.throwIfAborted();
    return sessions;
  }

  private async describeImportableSession(
    probe: SpawnedACPProcess,
    history: ACPImportHistoryCollector,
    session: ListSessionsResponse["sessions"][number],
    canLoadHistory: boolean,
    historyDeadline: number,
    signal: AbortSignal,
  ): Promise<ImportableProviderSession | null> {
    const loadedPreviews = canLoadHistory
      ? await this.loadImportPromptPreviews(probe, history, session, historyDeadline, signal)
      : null;
    if (loadedPreviews?.hasConversation === false) return null;
    return {
      providerHandleId: session.sessionId,
      cwd: session.cwd,
      title: session.title ?? null,
      firstPromptPreview: loadedPreviews?.firstPromptPreview ?? null,
      lastPromptPreview: loadedPreviews?.lastPromptPreview ?? null,
      lastActivityAt: session.updatedAt ? new Date(session.updatedAt) : new Date(0),
    };
  }

  private async loadImportPromptPreviews(
    probe: SpawnedACPProcess,
    history: ACPImportHistoryCollector,
    session: ListSessionsResponse["sessions"][number],
    historyDeadline: number,
    signal: AbortSignal,
  ): Promise<ACPImportPromptPreviews | null> {
    signal.throwIfAborted();
    const updatedAt = session.updatedAt ?? null;
    const cached = this.importPromptCache.get(session.sessionId);
    if (updatedAt !== null && cached?.updatedAt === updatedAt) {
      return {
        firstPromptPreview: cached.firstPromptPreview,
        lastPromptPreview: cached.lastPromptPreview,
        hasConversation: cached.hasConversation,
      };
    }

    const remainingMs = historyDeadline - this.now();
    if (remainingMs <= 0) return null;
    const loadTimeoutMs = Math.min(ACP_IMPORT_HISTORY_LOAD_TIMEOUT_MS, remainingMs);

    history.begin(session.sessionId);
    try {
      await withTimeout(
        raceProviderRefreshAbort(
          signal,
          this.runACPRequest(() =>
            probe.connection.agent.request(methods.agent.session.load, {
              sessionId: session.sessionId,
              cwd: session.cwd,
              mcpServers: [],
            }),
          ),
        ),
        loadTimeoutMs,
        `ACP import history load timed out after ${loadTimeoutMs}ms`,
      );
      const previews = history.finish(session.sessionId);
      if (updatedAt !== null) {
        this.importPromptCache.set(session.sessionId, { updatedAt, ...previews });
      }
      return previews;
    } catch (error) {
      history.discard(session.sessionId);
      signal.throwIfAborted();
      this.logger.debug(
        { err: error, sessionId: session.sessionId },
        "ACP import history load failed; keeping the session visible",
      );
      return null;
    } finally {
      if (!signal.aborted) {
        await this.closeLoadedSession(probe, session.sessionId, historyDeadline, signal);
      }
    }
  }

  private async closeLoadedSession(
    probe: SpawnedACPProcess,
    sessionId: string,
    historyDeadline: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (!probe.initialize.agentCapabilities?.sessionCapabilities?.close) return;
    const remainingMs = historyDeadline - this.now();
    if (remainingMs <= 0) return;
    const closeTimeoutMs = Math.min(ACP_PROBE_CLOSE_TIMEOUT_MS, remainingMs);
    try {
      await withTimeout(
        raceProviderRefreshAbort(
          signal,
          probe.connection.agent.request(methods.agent.session.close, { sessionId }),
        ),
        closeTimeoutMs,
        `ACP loaded session/close timed out after ${closeTimeoutMs}ms`,
      );
    } catch (error) {
      signal.throwIfAborted();
      this.logger.debug({ err: error, sessionId }, "ACP loaded session close failed");
    }
  }

  async importSession(input: ImportProviderSessionInput, context: ImportProviderSessionContext) {
    let readNativeTitle = (): string | null => null;
    const imported = await importSessionFromPersistence({
      provider: this.provider,
      request: input,
      context,
      resumeSession: async (handle, overrides, launchContext, options) => {
        const session = await this.resumeSession(handle, overrides, launchContext, options);
        readNativeTitle = () => session.nativeTitle;
        return session;
      },
    });
    const importedTitle = imported.config.title ?? readNativeTitle();
    return importedTitle
      ? { ...imported, config: { ...imported.config, title: importedTitle } }
      : imported;
  }

  async getCatalogCacheKey(_options: FetchCatalogOptions): Promise<string> {
    const env = createProviderEnv({ runtimeSettings: this.runtimeSettings });
    const sortedEnv = Object.entries(env).sort(([a], [b]) => a.localeCompare(b));
    let command: string;
    let args: string[];
    try {
      const launch = await resolveACPLaunch(this.runtimeSettings?.command, this.defaultCommand);
      const availability = await checkProviderLaunchAvailable(
        {
          ...launch,
          env,
        },
        undefined,
        { probe: false },
      );
      command = availability.resolvedPath
        ? path.resolve(availability.resolvedPath)
        : `unresolved:${launch.command}`;
      args = launch.args;
    } catch {
      command = `unresolved:${this.defaultCommand[0]}`;
      args = this.defaultCommand.slice(1);
    }
    return createHash("sha256")
      .update(JSON.stringify(["acp:global/1", command, args, sortedEnv]))
      .digest("hex");
  }

  async getCatalogBinaryFingerprint(_options: FetchCatalogOptions): Promise<string | undefined> {
    try {
      const env = createProviderEnv({ runtimeSettings: this.runtimeSettings });
      const prefix = await resolveProviderLaunch({
        commandConfig: this.runtimeSettings?.command,
        defaultBinary: this.defaultCommand[0],
      });
      const availability = await checkProviderLaunchAvailable(
        {
          ...prefix,
          env,
        },
        undefined,
        { probe: false },
      );
      if (!availability.resolvedPath) return undefined;
      return await readFileStamp(path.resolve(availability.resolvedPath));
    } catch {
      return undefined;
    }
  }

  async isAvailable(): Promise<boolean> {
    try {
      await this.resolveLaunchCommand();
      return true;
    } catch {
      return false;
    }
  }

  protected async spawnProcess(
    launchEnv?: Record<string, string>,
    options?: {
      initializeTimeoutMs?: number;
      providerOptions?: Record<string, unknown>;
      onSpawned?: (probe: UninitializedACPProcess) => void;
      client?: ACPClientHandlers;
      signal?: AbortSignal;
      deferCleanupOnError?: boolean;
      ownsProcessGroup?: boolean;
    },
  ): Promise<ACPProbeProcess> {
    const configuredOptions = ACPProviderOptionsSchema.parse(options?.providerOptions ?? {});
    const signal = options?.signal;
    signal?.throwIfAborted();
    let transport: ACPProcessTransport | undefined;
    let closePromise: Promise<void> | undefined;
    const closeTransport = (): Promise<void> => {
      if (!transport) return Promise.resolve();
      closePromise ??= terminateChildProcess(transport, 2_000, this.terminateProcess);
      return closePromise;
    };
    try {
      const spawned = await raceProviderRefreshAbort(
        signal,
        this.spawnTransport(launchEnv, options?.client, options?.ownsProcessGroup).then(
          async (spawnedTransport) => {
            transport = spawnedTransport;
            // Cancellation can close the process before initialize observes its failure.
            void spawnedTransport.processError.catch(() => undefined);
            if (signal?.aborted) {
              await closeTransport();
              signal.throwIfAborted();
            }
            return spawnedTransport;
          },
        ),
      );
      const probe: UninitializedACPProcess = {
        child: spawned.child,
        ownsProcessGroup: spawned.ownsProcessGroup,
        connection: spawned.connection,
        stderrChunks: spawned.stderrChunks,
      };
      options?.onSpawned?.(probe);
      signal?.throwIfAborted();
      const initialize = await raceProviderRefreshAbort(
        signal,
        this.initializeTransport(
          spawned,
          options?.initializeTimeoutMs,
          configuredOptions.clientCapabilities,
        ),
      );
      const initializedProbe: ACPProbeProcess = {
        ...probe,
        initialize,
      };
      probe.initialize = initialize;
      return initializedProbe;
    } catch (error) {
      const cleanup = closeTransport();
      if (options?.deferCleanupOnError && !signal?.aborted) {
        this.finishListingProbeCleanup(cleanup);
      } else {
        await cleanup;
      }
      throw error;
    }
  }

  private finishListingProbeCleanup(cleanup: Promise<void>): void {
    // Deliver the provider's result while its probe finishes shutting down.
    void cleanup.catch((error) => {
      this.logger.warn(
        { err: error, provider: this.provider },
        "Failed to close ACP listing probe",
      );
    });
  }

  protected async spawnTransport(
    launchEnv?: Record<string, string>,
    clientHandlers: ACPClientHandlers = this.buildProbeClient(),
    ownsProcessGroup = false,
  ): Promise<ACPProcessTransport> {
    const { command, args } = await this.resolveLaunchCommand(launchEnv);
    const detached = ownsProcessGroup && process.platform !== "win32";
    const child = this.spawnChildProcess(command, args, {
      cwd: process.cwd(),
      detached,
      ...createProviderEnvSpec({
        runtimeSettings: this.runtimeSettings,
        overlays: [launchEnv],
      }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    assertChildWithPipes(child);

    const stderrChunks: string[] = [];
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(chunk.toString());
    });

    const processErrorPromise = rejectOnProcessFailure(child, stderrChunks);
    const spawnReadyPromise = new Promise<void>((resolve) => {
      child.once("spawn", () => {
        resolve();
      });
    });

    let rejectStreamFailure!: (error: ProviderStreamLimitError) => void;
    const streamFailurePromise = new Promise<never>((_resolve, reject) => {
      rejectStreamFailure = reject;
    });
    streamFailurePromise.catch(() => undefined);
    const stream = createLoggedNdJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout),
      {
        logger: this.logger,
        provider: this.provider,
        closeOnStreamLimit: true,
        onStreamLimit: (error) => {
          rejectStreamFailure(error);
          void this.terminateTransportChildQuietly(child, detached);
        },
      },
    );
    const connection = connectACPClient(stream, clientHandlers);

    return {
      child,
      ownsProcessGroup: detached,
      connection,
      stderrChunks,
      spawnReady: spawnReadyPromise,
      processError: Promise.race([processErrorPromise, streamFailurePromise]),
    };
  }

  private async terminateTransportChildQuietly(
    child: ChildProcessWithoutNullStreams,
    ownsProcessGroup: boolean,
  ): Promise<void> {
    try {
      await terminateChildProcess({ child, ownsProcessGroup }, 2_000, this.terminateProcess);
    } catch {
      // Best-effort cleanup after stream limit rejection.
    }
  }

  protected async initializeTransport(
    transport: ACPProcessTransport,
    initializeTimeoutMs?: number,
    clientCapabilities?: ACPClientCapabilities,
  ): Promise<InitializeResponse> {
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const initializeTimeoutPromise = initializeTimeoutMs
      ? new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            reject(new Error(`ACP initialize timed out after ${initializeTimeoutMs}ms`));
          }, initializeTimeoutMs);
        })
      : null;

    try {
      const initRequest: InitializeRequest = {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: buildACPClientCapabilities(
          this.clientCapabilityMeta,
          clientCapabilities ?? this.clientCapabilities,
        ),
        clientInfo: resolveAcpClientInfo(),
      };
      return await this.runACPRequest(() =>
        awaitInitializeResponse({
          initialize: transport.connection.agent.request(methods.agent.initialize, initRequest),
          signal: transport.connection.signal,
          processError: transport.processError,
          timeout: initializeTimeoutPromise,
        }),
      );
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
    }
  }

  protected buildProbeClient(
    onSessionUpdate?: (params: SessionNotification) => void | Promise<void>,
  ): ACPClientHandlers {
    return {
      async requestPermission(): Promise<RequestPermissionResponse> {
        return { outcome: { outcome: "cancelled" } };
      },
      // Catalog and diagnostic probes do not consume vendor extension notifications.
      async extNotification() {},
      async sessionUpdate(params): Promise<void> {
        await onSessionUpdate?.(params);
      },
      async readTextFile(params: ReadTextFileRequest) {
        const content = await fs.readFile(params.path, "utf8");
        return { content };
      },
      async writeTextFile(params: WriteTextFileRequest) {
        await fs.mkdir(path.dirname(params.path), { recursive: true });
        await fs.writeFile(params.path, params.content, "utf8");
        return {};
      },
      async createTerminal() {
        throw new Error("ACP model probe does not support terminal execution");
      },
    };
  }

  protected async closeProbe(
    probe: UninitializedACPProcess,
    sessionId: string | null = null,
  ): Promise<void> {
    try {
      if (sessionId && probe.initialize?.agentCapabilities?.sessionCapabilities?.close) {
        await withTimeout(
          probe.connection.agent.request(methods.agent.session.close, { sessionId }),
          ACP_PROBE_CLOSE_TIMEOUT_MS,
          `ACP probe session/close timed out after ${ACP_PROBE_CLOSE_TIMEOUT_MS}ms`,
        );
      }
    } catch (error) {
      this.logger.debug({ err: error, sessionId }, "ACP probe closeSession failed during cleanup");
    } finally {
      await terminateChildProcess(probe, 2_000, this.terminateProcess);
    }
  }

  protected async runACPRequest<T>(request: () => Promise<T>): Promise<T> {
    try {
      return await request();
    } catch (error) {
      throw toACPRequestError(error);
    }
  }

  protected async buildACPProbeDiagnosticRows(
    options: {
      cwd?: string;
      phaseTimeoutMs?: number;
    } = {},
  ): Promise<DiagnosticEntry[]> {
    const rows: DiagnosticEntry[] = [];
    const phaseTimeoutMs = options.phaseTimeoutMs ?? ACP_DIAGNOSTIC_PHASE_TIMEOUT_MS;
    const cwd = options.cwd ?? homedir();
    let transport: ACPProcessTransport | null = null;
    let initialize: InitializeResponse | null = null;
    let probeSessionId: string | null = null;

    try {
      const spawnStartedAt = Date.now();
      try {
        transport = await this.spawnTransport(PROBE_ENV);
        await withTimeout(
          Promise.race([transport.spawnReady, transport.processError]),
          phaseTimeoutMs,
          `ACP spawn timed out after ${phaseTimeoutMs}ms`,
        );
        rows.push({
          label: "ACP spawn",
          value: `ok (${formatDurationMs(spawnStartedAt)})`,
        });
      } catch (error) {
        rows.push({
          label: "ACP spawn",
          value: `error: ${toDiagnosticErrorMessage(error)}`,
        });
        return rows;
      }
      const activeTransport = transport;

      const initializeStartedAt = Date.now();
      try {
        initialize = await this.initializeTransport(activeTransport, phaseTimeoutMs);
        rows.push({
          label: "ACP initialize",
          value: `ok (${formatDurationMs(initializeStartedAt)})`,
        });
      } catch (error) {
        rows.push({
          label: "ACP initialize",
          value: `error: ${toDiagnosticErrorMessage(error)}`,
        });
        pushACPStderrRow(rows, activeTransport.stderrChunks);
        return rows;
      }

      const sessionStartedAt = Date.now();
      try {
        const response = await withTimeout(
          this.runACPRequest(() =>
            activeTransport.connection.agent.request(methods.agent.session.new, {
              cwd,
              mcpServers: [],
            }),
          ),
          phaseTimeoutMs,
          `ACP session/new timed out after ${phaseTimeoutMs}ms`,
        );
        probeSessionId = response.sessionId;
        const transformed = this.transformSessionResponse(response);
        const models = deriveModelDefinitionsFromACP(
          this.provider,
          transformed.models,
          transformed.configOptions,
        );
        const modeInfo = deriveModesFromACP(
          this.defaultModes,
          transformed.modes,
          transformed.configOptions,
        );
        rows.push({
          label: "ACP session/new",
          value: `ok (${formatDurationMs(sessionStartedAt)}; models=${models.length}; modes=${
            modeInfo.modes.length
          })`,
        });
      } catch (error) {
        rows.push({
          label: "ACP session/new",
          value: `error: ${toDiagnosticErrorMessage(error)}`,
        });
        pushACPStderrRow(rows, activeTransport.stderrChunks);
        return rows;
      }

      pushACPStderrRow(rows, activeTransport.stderrChunks);
      return rows;
    } finally {
      if (transport) {
        const cleanupStartedAt = Date.now();
        try {
          await this.closeProbe(
            {
              child: transport.child,
              connection: transport.connection,
              stderrChunks: transport.stderrChunks,
              ...(initialize ? { initialize } : {}),
            },
            probeSessionId,
          );
          rows.push({
            label: "ACP cleanup",
            value: `ok (${formatDurationMs(cleanupStartedAt)})`,
          });
        } catch (error) {
          rows.push({
            label: "ACP cleanup",
            value: `error: ${toDiagnosticErrorMessage(error)}`,
          });
        }
      }
    }
  }

  protected checkLaunch(launchEnv?: Record<string, string>) {
    return checkACPLaunch(this.runtimeSettings, this.defaultCommand, launchEnv);
  }

  private async resolveLaunchCommand(launchEnv?: Record<string, string>) {
    const { launch, command } = await this.checkLaunch(launchEnv);
    if (!command) {
      throw await this.missingCommandError(launch);
    }
    return { command, args: launch.args };
  }

  protected async missingCommandError(launch: ResolvedProviderLaunch): Promise<Error> {
    const message = `${this.provider} command '${launch.command}' not found`;
    return launch.source === "override"
      ? new Error(message)
      : defaultProviderExecutableError(launch.command, message);
  }

  async resolveUsageLaunch(): Promise<ProviderLaunch | undefined> {
    const { command, args } = await resolveACPLaunch(
      this.runtimeSettings?.command,
      this.defaultCommand,
    );
    return {
      command,
      args,
      env: createProviderEnv({ baseEnv: process.env, runtimeSettings: this.runtimeSettings }),
    };
  }

  private assertProvider(config: AgentSessionConfig): void {
    if (config.provider !== this.provider) {
      throw new Error(`Expected ${this.provider} config, received ${config.provider}`);
    }
  }

  protected transformSessionResponse(response: SessionStateResponse): SessionStateResponse {
    const normalized: SessionStateResponse = {
      ...response,
      models: readSessionModels(response.models),
    };
    const transformed = this.sessionResponseTransformer
      ? this.sessionResponseTransformer(normalized)
      : normalized;
    if (!this.configOptionsTransformer || !transformed.configOptions) {
      return transformed;
    }
    return {
      ...transformed,
      configOptions: this.configOptionsTransformer(transformed.configOptions),
    };
  }
}

export class ACPAgentSession implements AgentSession, ACPClientHandlers {
  readonly provider: string;
  private readonly baseCapabilities: AgentCapabilityFlags;

  private readonly logger: Logger;
  private readonly runtimeSettings?: ProviderRuntimeSettings;
  private readonly defaultCommand: [string, ...string[]];
  private readonly defaultModes: AgentMode[];
  protected readonly modelTransformer?: (models: AgentModelDefinition[]) => AgentModelDefinition[];
  private readonly sessionResponseTransformer?: (
    response: SessionStateResponse,
  ) => SessionStateResponse;
  private readonly configOptionsTransformer?: (
    configOptions: SessionConfigOption[],
  ) => SessionConfigOption[];
  private readonly configFeatureOptions: ACPConfigFeatureOption[];
  private readonly configuredModelIds: ReadonlySet<string>;
  private readonly clientCapabilities?: ACPClientCapabilities;
  private readonly clientCapabilityMeta?: ACPClientCapabilityMeta;
  private readonly modeIdTransformer?: (modeId: string) => string | null;
  private readonly toolSnapshotTransformer?: ACPToolSnapshotTransformer;
  private readonly providerModeWriter?: (
    context: ACPProviderModeWriterContext,
  ) => Promise<ACPProviderModeWriteResult>;
  private readonly selectInitialModelExplicitly: boolean;
  private readonly beforeModeWriter?: (
    context: ACPProviderModeWriterContext,
  ) => Promise<ACPBeforeModeWriteResult>;
  private readonly thinkingOptionWriter?: (
    connection: ClientConnection,
    sessionId: string,
    thinkingOptionId: string,
  ) => Promise<void>;
  private readonly agentId?: string;
  private readonly launchEnv?: Record<string, string>;
  private readonly wrap?: AgentLaunchContext["wrap"];
  private readonly usageProvider?: string;
  private readonly usageSessionKey = randomUUID();
  private readonly harnessEnvironment: Record<string, string>;
  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly subagents: AcpSubagentSessions;
  private readonly toolCallsBySession = new Map<string, Map<string, ACPToolSnapshot>>();
  private readonly canceledToolCallsBySession = new Map<string, Set<string>>();
  private readonly pendingUserMessageBySession = new Map<string, PendingUserMessage>();
  private readonly fallbackAssistantMessageIdBySession = new Map<string, string>();
  private readonly sessionUpdateQueues = new Map<string, Promise<void>>();
  private readonly pendingLiveSubagentEvents: AgentStreamEvent[] = [];
  private readonly terminalEntries = new Map<string, TerminalEntry>();
  private readonly persistedHistory: Array<
    | Extract<AgentStreamEvent, { type: "timeline" }>
    | Extract<AgentStreamEvent, { type: "provider_subagent" }>
  > = [];
  private readonly initialHandle?: AgentPersistenceHandle;
  private readonly resumePurpose: AgentResumePurpose;

  private readonly config: AgentSessionConfig;
  private child: ChildProcessWithoutNullStreams | null = null;
  private connection: ClientConnection | null = null;
  private agentCapabilities: ACPAgentCapabilities | null = null;
  private sessionId: string | null = null;
  private readonly earlySessionUpdates: SessionNotification[] = [];
  private currentMode: string | null = null;
  private availableModes: AgentMode[];
  private sessionModeState: SessionStateResponse["modes"] = null;
  private currentModel: string | null = null;
  private availableModels: AvailableACPModel[] | null = null;
  private thinkingOptionId: string | null = null;
  private currentTitle: string | null = null;
  private lastActivityAt: string | null = null;
  private configOptions: SessionConfigOption[] = [];
  /** How the opened session differs from the options it was given. */
  openOptionsPatch: Record<string, unknown> = {};
  /** Selects the provider moves while Paseo is opening or applying options belong to that result, not to events. */
  private optionsTransactionDepth = 0;
  private cachedCommands: AgentSlashCommand[] = [];
  /** When the last command batch arrived; null while nothing has been published. */
  private commandsUpdatedAt: number | null = null;
  private commandsReadySettled = false;
  private waitForInitialCommands: boolean;
  private initialCommandsWaitTimeoutMs: number;
  private readonly extensionCommandsParser?: ACPExtensionCommandsParser;
  private currentTurnUsage: AgentUsage | undefined;
  private activeForegroundTurnId: string | null = null;
  private activeTurn: {
    turnId: string;
    settled: Promise<void>;
    resolveSettled: () => void;
  } | null = null;
  private submittedUserMessageTurnId: string | null = null;
  private activeInterrupt: Promise<void> | null = null;
  private retiringForInterrupt = false;
  private retiredAfterInterrupt = false;
  private closed = false;
  private streamFailure: ProviderStreamLimitError | null = null;
  private streamFailurePromise: Promise<never> | null = null;
  private historyPending = false;
  private historyRuntimeReleased = false;
  private bootstrapThreadEventPending = false;
  private readonly interruptGraceMs: number;
  private readonly interruptKillGraceMs: number;
  private readonly terminateProcess: ProcessTerminator;
  private readonly spawnChildProcess: ACPProcessSpawner;

  constructor(config: AgentSessionConfig, options: ACPAgentSessionOptions) {
    this.provider = options.provider;
    this.interruptGraceMs = options.interruptGraceMs ?? ACP_INTERRUPT_GRACE_MS;
    this.interruptKillGraceMs = options.interruptKillGraceMs ?? ACP_INTERRUPT_KILL_GRACE_MS;
    this.terminateProcess = options.terminateProcess ?? terminateWithTreeKill;
    this.spawnChildProcess = options.spawnProcess ?? spawnProcess;
    this.baseCapabilities = { ...options.capabilities };
    this.logger = options.logger.child({ module: "agent", provider: options.provider });
    this.subagents = this.createSubagentSessions();
    this.runtimeSettings = options.runtimeSettings;
    this.defaultCommand = options.defaultCommand;
    this.defaultModes = options.defaultModes;
    this.modelTransformer = options.modelTransformer;
    this.sessionResponseTransformer = options.sessionResponseTransformer;
    this.configOptionsTransformer = options.configOptionsTransformer;
    this.configFeatureOptions = options.configFeatureOptions ?? [];
    this.configuredModelIds = new Set(options.configuredModelIds);
    this.clientCapabilities = options.clientCapabilities;
    this.clientCapabilityMeta = options.clientCapabilityMeta;
    this.modeIdTransformer = options.modeIdTransformer;
    this.toolSnapshotTransformer = options.toolSnapshotTransformer;
    this.providerModeWriter = options.providerModeWriter;
    this.selectInitialModelExplicitly = options.selectInitialModelExplicitly ?? false;
    this.beforeModeWriter = options.beforeModeWriter;
    this.thinkingOptionWriter = options.thinkingOptionWriter;
    this.availableModes = options.defaultModes;
    this.agentId = options.agentId;
    this.launchEnv = options.launchEnv;
    this.wrap = options.wrap;
    this.usageProvider = options.usageProvider;
    this.harnessEnvironment = createProviderEnv({
      runtimeSettings: options.runtimeSettings,
      overlays: [options.launchEnv],
    });
    this.initialHandle = options.handle;
    this.resumePurpose = options.resumePurpose ?? "interactive";
    this.config = { ...config, provider: options.provider };
    this.currentMode = config.modeId ?? null;
    this.currentModel = config.model ?? null;
    this.thinkingOptionId = config.thinkingOptionId ?? null;
    this.currentTitle = config.title?.trim() || null;
    this.waitForInitialCommands = options.waitForInitialCommands ?? false;
    this.initialCommandsWaitTimeoutMs = options.initialCommandsWaitTimeoutMs ?? 1500;
    this.extensionCommandsParser = options.extensionCommandsParser;
  }

  get nativeTitle(): string | null {
    return this.currentTitle;
  }

  get capabilities(): AgentCapabilityFlags {
    return {
      ...this.baseCapabilities,
      supportsHttpMcpServers:
        this.baseCapabilities.supportsMcpServers &&
        this.agentCapabilities?.mcpCapabilities?.http !== false,
    };
  }

  get id(): string | null {
    return this.sessionId;
  }

  usageSession(): AgentUsageSession | null {
    if (this.closed || !this.usageProvider) return null;
    return {
      provider: this.usageProvider,
      model: this.currentModel ?? undefined,
      env: this.harnessEnvironment,
      sessionKey: this.usageSessionKey,
    };
  }

  async initializeNewSession(): Promise<void> {
    try {
      const spawned = await this.spawnProcess();
      this.child = spawned.child;
      this.connection = spawned.connection;
      this.agentCapabilities = spawned.initialize.agentCapabilities ?? null;

      const response = await this.runACPRequest(() =>
        this.connection!.agent.request(methods.agent.session.new, {
          cwd: this.config.cwd,
          mcpServers: this.acpMcpServers(),
        }),
      );
      this.sessionId = response.sessionId;
      this.subagents.open(response.sessionId, this.config.cwd);
      this.bootstrapThreadEventPending = true;
      this.applySessionState(response);
      for (const update of this.earlySessionUpdates.splice(0)) {
        await this.sessionUpdate(update);
      }
      await this.applyConfiguredOverrides();
    } catch (error) {
      await this.closeAfterInitializationFailure(error);
    }
  }

  /**
   * IMPORTANT: Some ACP providers (e.g., Devin CLI) require all three params
   * (sessionId, cwd, mcpServers) to be present in session/load or
   * session/resume — even when mcpServers is an empty array — and
   * return "Invalid params" if any are omitted. Never drop cwd or mcpServers
   * from these calls regardless of capabilities.
   */
  async initializeResumedSession(): Promise<void> {
    try {
      const handle = this.initialHandle;
      if (!handle) {
        throw new Error("Resume requested without persistence handle");
      }

      const spawned = await this.spawnProcess();
      this.child = spawned.child;
      this.connection = spawned.connection;
      this.agentCapabilities = spawned.initialize.agentCapabilities ?? null;
      this.sessionId = handle.sessionId;
      this.bootstrapThreadEventPending = true;

      const sessionCapabilities = this.agentCapabilities?.sessionCapabilities;
      if (this.agentCapabilities?.loadSession) {
        this.subagents.open(handle.sessionId, this.config.cwd);
        this.subagents.beginReplay();
        const response: LoadSessionResponse = await this.runACPRequest(() =>
          this.connection!.agent.request(methods.agent.session.load, {
            sessionId: handle.sessionId,
            cwd: this.config.cwd,
            mcpServers: this.acpMcpServers(),
          }),
        );
        await this.drainSessionUpdates();
        this.flushAllPendingUserMessages();
        this.subagents.endReplay();
        this.historyPending = this.persistedHistory.length > 0;
        this.applySessionState(response);
      } else if (sessionCapabilities?.resume) {
        this.subagents.open(handle.sessionId, this.config.cwd);
        const response = await this.runACPRequest(() =>
          this.connection!.agent.request(methods.agent.session.resume, {
            sessionId: handle.sessionId,
            cwd: this.config.cwd,
            mcpServers: this.acpMcpServers(),
          }),
        );
        this.applySessionState(response);
      } else {
        throw new Error(`${this.provider} does not support ACP session resume`);
      }

      await this.applyConfiguredOverrides();

      if (this.resumePurpose === "history") {
        await this.releaseHistoryRuntime();
      }
    } catch (error) {
      await this.closeAfterInitializationFailure(error);
    }
  }

  // History resumes exist to replay persisted events into the canonical
  // timeline; the provider process is released once replay finishes so
  // archived agents hold no resident runtime. Interactive work goes through
  // reloadAgentSession, which spawns a fresh process.
  private async releaseHistoryRuntime(): Promise<void> {
    const child = this.child;
    if (child) {
      const result = await this.terminateProcess(child, {
        gracefulTimeoutMs: 2_000,
        forceTimeoutMs: 2_000,
      });
      if (result === "kill-timeout") {
        // Keep the child registered so close() can retry the shutdown.
        this.logger.warn("ACP history resume could not release the provider process");
        return;
      }
    }
    this.historyRuntimeReleased = true;
    this.connection = null;
    this.child = null;
    this.settleCommandsReady();
  }

  private canResumeSession(): boolean {
    return Boolean(
      this.agentCapabilities?.loadSession || this.agentCapabilities?.sessionCapabilities?.resume,
    );
  }

  private async closeAfterInitializationFailure(error: unknown): Promise<never> {
    try {
      await this.close();
    } catch (closeError) {
      this.logger.warn(
        { err: closeError, initializationError: error },
        "Failed to close ACP process after session initialization failure",
      );
    }
    throw error;
  }

  async run(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<AgentRunResult> {
    const result = await runProviderTurn({
      prompt,
      runOptions: options,
      startTurn: (p, o) => this.startTurn(p, o),
      subscribe: (callback) => this.subscribe(callback),
      getSessionId: () => this.sessionId ?? "",
      reduceFinalText: appendOrReplaceGrowingAssistantMessage,
    });

    if (!this.sessionId) {
      throw new Error("ACP session did not expose a session id");
    }

    return result;
  }

  async startTurn(
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<{ turnId: string }> {
    this.assertSessionUsable();
    if (!this.connection || !this.sessionId) {
      throw new Error(`${this.provider} session is not initialized`);
    }
    if (this.connection.signal.aborted) {
      if (this.streamFailure) {
        throw this.streamFailure;
      }
      const disconnect = describeACPDisconnect(this.child);
      // The caller reopens a resumable session from persistence, on a new process.
      if (this.canResumeSession()) {
        throw new StaleProviderSessionError(this.sessionId, `after ${disconnect}`);
      }
      throw new Error(disconnect);
    }
    if (this.activeForegroundTurnId) {
      throw new Error("A foreground turn is already active");
    }

    this.flushPendingMessages(this.sessionId);
    const turnId = randomUUID();
    const messageId = options?.clientMessageId ?? randomUUID();
    this.activeForegroundTurnId = turnId;
    this.activeTurn = this.createActiveTurnWaiter(turnId);
    this.clearFallbackAssistantMessageId(this.sessionId);
    this.submittedUserMessageTurnId = null;
    this.emitBootstrapThreadEvent();
    this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
    this.emitSubmittedUserMessage(prompt, messageId, turnId, options?.clientMessageId);

    const connection = this.connection;
    const child = this.child;
    let disconnectHandled = false;
    const failOnDisconnect = () => {
      if (disconnectHandled) return;
      disconnectHandled = true;
      void this.failDisconnectedTurn(turnId, child);
    };
    connection.signal.addEventListener("abort", failOnDisconnect, { once: true });
    const promptRequest: PromptRequest & { messageId: string } = {
      sessionId: this.sessionId,
      messageId,
      prompt: toACPContentBlocks(prompt),
    };
    void connection.agent
      .request(methods.agent.session.prompt, promptRequest)
      .then((response) => {
        const complete = () => {
          if (this.closed || this.retiringForInterrupt || this.activeForegroundTurnId !== turnId) {
            return;
          }
          this.handlePromptResponse(response, turnId);
        };
        if (this.sessionUpdateQueues.size === 0) {
          complete();
          return;
        }
        return this.drainSessionUpdates().then(complete);
      })
      .catch((error) => {
        if (this.closed || this.retiringForInterrupt || this.activeForegroundTurnId !== turnId) {
          return;
        }
        // SDK 2.x rejects pending prompts on transport close before the child exit
        // event fires; let failDisconnectedTurn own exit status and tool cancellation.
        if (connection.signal.aborted && !isACPError(error)) {
          failOnDisconnect();
          return;
        }
        const fail = () => {
          if (this.closed || this.retiringForInterrupt || this.activeForegroundTurnId !== turnId) {
            return;
          }
          const summary = summarizeACPRequestError(error);
          this.finishTurn({
            type: "turn_failed",
            provider: this.provider,
            error: summary.message,
            code: summary.code,
            diagnostic: this.collectDiagnostic(summary.diagnostic ?? summary.message),
            turnId,
          });
        };
        if (this.sessionUpdateQueues.size === 0) {
          fail();
          return;
        }
        return this.drainSessionUpdates().then(fail);
      })
      .finally(() => connection.signal.removeEventListener("abort", failOnDisconnect));

    return { turnId };
  }

  // The SDK aborts the connection and rejects pending prompts before the child's
  // exit event, so wait for the exit status before failing the turn.
  private async failDisconnectedTurn(turnId: string, child: ChildProcess | null): Promise<void> {
    await setImmediate();
    if (child && child.exitCode === null && child.signalCode === null) {
      await once(child, "exit", {
        signal: AbortSignal.timeout(ACP_DISCONNECT_EXIT_GRACE_MS),
      }).catch(() => undefined);
    }
    await this.drainSessionUpdates();
    if (this.closed || this.retiringForInterrupt || this.activeForegroundTurnId !== turnId) {
      return;
    }
    this.synthesizeCanceledToolCalls();
    const error = describeACPDisconnect(child, this.streamFailure);
    this.finishTurn({
      type: "turn_failed",
      provider: this.provider,
      error,
      diagnostic: this.collectDiagnostic(error),
      turnId,
    });
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    if (this.sessionId) {
      callback({
        type: "thread_started",
        provider: this.provider,
        sessionId: this.sessionId,
      });
    }
    if (this.pendingLiveSubagentEvents.length > 0) {
      const pending = this.pendingLiveSubagentEvents.splice(0);
      for (const event of pending) {
        callback(event);
      }
    }
    return () => {
      this.subscribers.delete(callback);
    };
  }

  replayedSubagents(): Extract<AgentStreamEvent, { type: "provider_subagent" }>[] {
    return this.persistedHistory.filter((event) => event.type === "provider_subagent");
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
    if (!this.historyPending || this.persistedHistory.length === 0) {
      return;
    }
    const history = [...this.persistedHistory];
    this.persistedHistory.length = 0;
    this.historyPending = false;
    for (const event of history) {
      yield event;
    }
  }

  async getRuntimeInfo(): Promise<AgentRuntimeInfo> {
    return this.runtimeInfo();
  }

  async getAvailableModes(): Promise<AgentMode[]> {
    return [...this.availableModes];
  }

  async getCurrentMode(): Promise<string | null> {
    return this.currentMode;
  }

  get controls(): AgentOptionControl[] {
    return [
      ACP_AUTO_ACCEPT_CONTROL,
      ...deriveControlsFromACP(this.configOptions, this.configFeatureOptions),
    ];
  }

  private settleCommandsReady(): void {
    this.commandsReadySettled = true;
  }

  /**
   * Providers publish their command inventory incrementally. MiniMax sends its
   * built-in commands twice, then a third batch about 350ms later that merges in
   * every discovered skill. Returning after the first batch loses the skills.
   *
   * Wait for the inventory to go quiet rather than for the first batch. The
   * quiet window must exceed the gap between a provider's own batches; 600ms
   * covers MiniMax with margin. `initialCommandsWaitTimeoutMs` still bounds the
   * whole wait for providers that publish once or never publish at all.
   */
  private async waitForCommandsToSettle(): Promise<void> {
    const deadline = Date.now() + this.initialCommandsWaitTimeoutMs;
    while (!this.commandsReadySettled && !this.closed) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      const quietFor = this.commandsUpdatedAt === null ? 0 : Date.now() - this.commandsUpdatedAt;
      if (quietFor >= COMMAND_INVENTORY_QUIET_MS) return;
      await new Promise<void>((resolve) =>
        setTimeout(resolve, Math.min(remaining, COMMAND_INVENTORY_POLL_MS)),
      );
    }
  }

  async listCommands(): Promise<AgentSlashCommand[]> {
    if (this.commandsReadySettled || this.closed || !this.waitForInitialCommands) {
      return this.cachedCommands;
    }

    await this.waitForCommandsToSettle();
    this.settleCommandsReady();
    return this.cachedCommands;
  }

  async setMode(modeId: string): Promise<void> {
    this.assertSessionUsable();
    if (!this.connection || !this.sessionId) {
      throw new Error("ACP session not initialized");
    }

    const selection = this.resolveModeSelection(modeId);
    await this.setModeWithSelection({ modeId, selection });
  }

  // Mode/model selection updates stay after ACP RPC success; this intentionally diverges from Zed's optimistic rollback path (acp.rs:3080-3104).
  private async setModeWithSelection({
    modeId,
    selection,
  }: {
    modeId: string;
    selection: ACPModeSelection;
  }): Promise<void> {
    if (!this.connection || !this.sessionId) {
      throw new Error("ACP session not initialized");
    }

    const context = this.createProviderModeWriterContext(modeId, selection);
    const providerModeWriter = this.providerModeWriter;
    const providerResult = providerModeWriter
      ? await this.runACPRequest(() => providerModeWriter(context))
      : { handled: false };
    if (providerResult.handled) {
      this.currentMode = providerResult.currentModeId ?? modeId;
      if (providerResult.configOptions) {
        this.configOptions = this.transformConfigOptions(providerResult.configOptions);
        this.syncThinkingAfterConfigChange("mode");
      }
      this.availableModes = this.modesFromConfig().modes;
      this.pushEvent({
        type: "mode_changed",
        provider: this.provider,
        currentModeId: this.currentMode,
        availableModes: [...this.availableModes],
      });
      return;
    }

    if (selection.hasAvailableModes) {
      if (!selection.availableMode) {
        this.warnInvalidSelection(
          modeId,
          `is not valid ${this.provider} mode. Available options: ${this.availableModes
            .map((mode) => mode.id)
            .join(", ")}`,
        );
        return;
      }
    } else {
      const modeOption = selection.configOption;
      if (!modeOption) {
        throw new Error(`${this.provider} does not expose ACP mode switching`);
      }
      if (!selection.configChoice) {
        this.warnInvalidSelection(
          modeId,
          `is not valid ${this.provider} mode config option. Available options: ${flattenSelectOptions(
            modeOption.options,
          )
            .map((option) => option.value)
            .join(", ")}`,
        );
        return;
      }
    }

    const beforeModeWriter = this.beforeModeWriter;
    if (beforeModeWriter) {
      const beforeResult = await this.runACPRequest(() => beforeModeWriter(context));
      if (beforeResult?.configOptions) {
        this.configOptions = this.transformConfigOptions(beforeResult.configOptions);
      }
    }

    if (selection.hasAvailableModes) {
      const { connection, sessionId } = this;
      await this.runACPRequest(() =>
        connection.agent.request(methods.agent.session.setMode, { sessionId, modeId }),
      );
      this.currentMode = modeId;
      this.pushEvent({
        type: "mode_changed",
        provider: this.provider,
        currentModeId: this.currentMode,
        availableModes: [...this.availableModes],
      });
      return;
    }

    const modeOption = selection.configOption;
    if (!modeOption) {
      throw new Error(`${this.provider} does not expose ACP mode switching`);
    }

    const { connection, sessionId } = this;
    const before = this.featureValues();
    const response = await this.runACPRequest(() =>
      connection.agent.request(methods.agent.session.setConfigOption, {
        sessionId,
        configId: modeOption.id,
        value: modeId,
      }),
    );
    this.currentMode = this.applyConfigOptionResponse({
      response,
      configId: modeOption.id,
      category: "mode",
      requestedValue: modeId,
      label: "mode",
    });
    this.syncThinkingAfterConfigChange("mode");
    this.reportFeatureChanges(before);
    this.availableModes = this.modesFromConfig().modes;
    this.pushEvent({
      type: "mode_changed",
      provider: this.provider,
      currentModeId: this.currentMode,
      availableModes: [...this.availableModes],
    });
  }

  private syncThinkingAfterConfigChange(change: "mode" | "model"): void {
    const level = deriveCurrentConfigValue(this.configOptions, "thought_level");
    if ((level === null && change === "mode") || level === this.thinkingOptionId) return;
    this.thinkingOptionId = level;
    this.pushEvent({
      type: "thinking_option_changed",
      provider: this.provider,
      thinkingOptionId: level,
    });
  }

  private createProviderModeWriterContext(
    requestedModeId: string,
    selection: ACPModeSelection,
  ): ACPProviderModeWriterContext {
    if (!this.connection || !this.sessionId) {
      throw new Error("ACP session not initialized");
    }
    return {
      connection: this.connection,
      sessionId: this.sessionId,
      requestedModeId,
      currentModeId: this.currentMode,
      selection,
      configOptions: this.configOptions,
      logger: this.logger,
    };
  }

  async setModel(modelId: string | null): Promise<{ model: string | null }> {
    this.assertSessionUsable();
    if (!this.connection || !this.sessionId) {
      throw new Error("ACP session not initialized");
    }
    if (!modelId) {
      this.currentModel = null;
      return { model: this.currentModel };
    }

    await this.setModelWithSelection({ modelId, selection: this.resolveModelSelection(modelId) });
    return { model: this.currentModel };
  }

  private resolveModelSelection(modelId: string): ACPModelSelection {
    const selection = resolveACPModelSelection({
      modelId,
      availableModels: this.availableModels,
      configOptions: this.configOptions,
    });
    if (selection.availableModel || !this.configuredModelIds.has(modelId)) {
      return selection;
    }
    // A model the user added in provider config is applied even when the agent does not advertise it.
    return { ...selection, availableModel: { modelId, name: modelId } };
  }

  private async setModelWithSelection({
    modelId,
    selection,
  }: {
    modelId: string;
    selection: ACPModelSelection;
  }): Promise<void> {
    if (!this.connection || !this.sessionId) {
      throw new Error("ACP session not initialized");
    }

    const { connection, sessionId } = this;
    const modelOption = selection.configOption;
    if (!selection.configChoice || !modelOption) {
      if (selection.availableModel) {
        await this.runACPRequest(() =>
          connection.agent.request("session/set_model", { sessionId, modelId }),
        );
        this.currentModel = modelId;
        this.pushEvent({
          type: "model_changed",
          provider: this.provider,
          runtimeInfo: this.runtimeInfo(),
        });
        return;
      }
      if (selection.hasAvailableModels && !selection.availableModel) {
        this.warnInvalidSelection(
          modelId,
          `is not a valid ${this.provider} model. Available options: ${this.availableModels
            ?.map((model) => model.modelId)
            .join(", ")}`,
        );
        return;
      }
      if (!modelOption) {
        throw new Error(this.modelSelectionUnavailableMessage());
      }
      this.warnInvalidSelection(
        modelId,
        `is not a valid ${this.provider} model config option. Available options: ${flattenSelectOptions(
          modelOption.options,
        )
          .map((option) => option.value)
          .join(", ")}`,
      );
      return;
    }

    const before = this.featureValues();
    const response = await this.runACPRequest(() =>
      connection.agent.request(methods.agent.session.setConfigOption, {
        sessionId,
        configId: modelOption.id,
        value: modelId,
      }),
    );
    this.currentModel = this.applyConfigOptionResponse({
      response,
      configId: modelOption.id,
      category: "model",
      requestedValue: modelId,
      label: "model",
    });
    this.syncThinkingAfterConfigChange("model");
    this.reportFeatureChanges(before);
    this.pushEvent({
      type: "model_changed",
      provider: this.provider,
      runtimeInfo: this.runtimeInfo(),
    });
  }

  async setThinkingOption(thinkingOptionId: string | null): Promise<void> {
    this.assertSessionUsable();
    if (!this.connection || !this.sessionId) {
      throw new Error("ACP session not initialized");
    }
    if (!thinkingOptionId) {
      this.thinkingOptionId = null;
      return;
    }

    const thinkingOptionWriter = this.thinkingOptionWriter;
    if (thinkingOptionWriter) {
      const { connection, sessionId } = this;
      await this.runACPRequest(() => thinkingOptionWriter(connection, sessionId, thinkingOptionId));
      this.thinkingOptionId = thinkingOptionId;
      this.pushEvent({
        type: "thinking_option_changed",
        provider: this.provider,
        thinkingOptionId: this.thinkingOptionId,
      });
      return;
    }

    const option = findSelectConfigOption({
      configOptions: this.configOptions,
      category: "thought_level",
      value: thinkingOptionId,
    });
    if (!option) {
      throw new Error(`${this.provider} does not expose ACP thought-level selection`);
    }
    const { connection, sessionId } = this;
    const before = this.featureValues();
    const response = await this.runACPRequest(() =>
      connection.agent.request(methods.agent.session.setConfigOption, {
        sessionId,
        configId: option.id,
        value: thinkingOptionId,
      }),
    );
    this.thinkingOptionId = this.applyConfigOptionResponse({
      response,
      configId: option.id,
      category: "thought_level",
      requestedValue: thinkingOptionId,
      label: "thought-level",
    });
    this.reportFeatureChanges(before);
    this.pushEvent({
      type: "thinking_option_changed",
      provider: this.provider,
      thinkingOptionId: this.thinkingOptionId,
    });
  }

  /**
   * Applies only the options the patch sets; returns the selects that ended up different.
   * Provider notifications that arrive meanwhile are part of that result. When a write is
   * rejected, what the provider moved is reported as an event, since nothing is stored.
   * The agent manager sends one apply at a time per session.
   */
  async applyOptions(options: ProviderOptions): Promise<Record<string, unknown>> {
    this.assertSessionUsable();
    assertChangesAreLive({
      provider: this.config.provider,
      patch: options,
      current: this.config.providerOptions,
      live: [ACP_AUTO_ACCEPT_FEATURE_ID, ...this.configFeatureOptions.map(({ id }) => id)],
    });
    ACPProviderOptionsSchema.parse(
      applyProviderOptionsPatch({ options: this.config.providerOptions, patch: options }),
    );
    const before = this.featureValues();
    const requested: Record<string, unknown> = {};
    try {
      await this.inOptionsTransaction(async () => {
        for (const [id, value] of Object.entries(options)) {
          const featureOption = this.configFeatureOptions.find((candidate) => candidate.id === id);
          if (!featureOption) continue;
          // A removal asks for the select's empty choice; a provider without one rejects it. The
          // choice it lands on is reported against the `null` that was asked, so the options
          // hold the value the session runs with.
          requested[id] = value;
          const option = findSelectConfigFeatureOption(this.configOptions, featureOption);
          if (!option || (value ?? "") !== option.currentValue) {
            await this.setConfigFeature(id, value);
          }
        }
      });
    } catch (error) {
      this.reportFeatureChanges(before);
      throw error;
    }
    // Auto Accept is Paseo's own setting, so it changes only once every write has been accepted.
    if (ACP_AUTO_ACCEPT_FEATURE_ID in options) {
      this.config.providerOptions = {
        ...this.config.providerOptions,
        [ACP_AUTO_ACCEPT_FEATURE_ID]: options[ACP_AUTO_ACCEPT_FEATURE_ID] === true,
      };
    }
    return this.featureDifferences({ ...before, ...requested });
  }

  private async inOptionsTransaction<T>(run: () => Promise<T>): Promise<T> {
    this.optionsTransactionDepth += 1;
    try {
      return await run();
    } finally {
      this.optionsTransactionDepth -= 1;
    }
  }

  /** The selects as the provider reports them now. */
  private featureValues(): Record<string, string> {
    return featureValuesFromACP(this.configOptions, this.configFeatureOptions);
  }

  /** The selects whose value is not what `expected` says, including ones it does not name. */
  private featureDifferences(expected: Record<string, unknown>): Record<string, string> {
    return Object.fromEntries(
      Object.entries(this.featureValues()).filter(([id, value]) => expected[id] !== value),
    );
  }

  /** Reports the selects the provider moved on its own, compared with their values `before`. */
  private reportFeatureChanges(before: Record<string, string>): void {
    if (this.optionsTransactionDepth > 0) return;
    const patch = this.featureDifferences(before);
    if (Object.keys(patch).length > 0) {
      this.pushEvent({ type: "options_changed", provider: this.provider, patch });
    }
  }

  private async setConfigFeature(featureId: string, value: unknown): Promise<void> {
    this.assertSessionUsable();
    if (!this.connection || !this.sessionId) {
      throw new Error("ACP session not initialized");
    }

    if (featureId === ACP_AUTO_ACCEPT_FEATURE_ID) {
      this.config.providerOptions = {
        ...this.config.providerOptions,
        [ACP_AUTO_ACCEPT_FEATURE_ID]: value === true,
      };
      return;
    }

    const featureOption = this.configFeatureOptions.find((option) => option.id === featureId);
    if (!featureOption) {
      throw new Error(`Unknown ${this.provider} feature: ${featureId}`);
    }

    const option = findSelectConfigFeatureOption(this.configOptions, featureOption);
    if (!option) {
      throw new Error(this.featureUnavailableMessage(featureId));
    }

    const requestedValue = normalizeConfigFeatureValue(value);
    const choice = findSelectConfigChoice({ option, value: requestedValue });
    if (!choice) {
      throw new Error(
        `${this.provider} feature '${featureId}' does not include option '${requestedValue}'`,
      );
    }

    const { connection, sessionId } = this;
    const response = await this.runACPRequest(() =>
      connection.agent.request(methods.agent.session.setConfigOption, {
        sessionId,
        configId: option.id,
        value: requestedValue,
      }),
    );
    this.applyConfigOptionResponse({
      response,
      configId: option.id,
      category: featureOption.category,
      requestedValue,
      label: featureOption.label,
    });
  }

  private applyConfigOptionResponse({
    response,
    configId,
    category,
    requestedValue,
    label,
  }: {
    response: { configOptions: SessionConfigOption[] };
    configId: string;
    category?: string;
    requestedValue: string;
    label: string;
  }): string {
    this.configOptions = this.transformConfigOptions(response.configOptions);
    const responseOption =
      category === undefined
        ? findSelectConfigOptionById({ configOptions: this.configOptions, id: configId })
        : findSelectConfigOption({
            configOptions: this.configOptions,
            category,
            id: configId,
          });
    if (responseOption?.currentValue != null) {
      return responseOption.currentValue;
    }
    this.logger.warn(
      { configId, value: requestedValue },
      `ACP setSessionConfigOption response did not include the requested ${label} option currentValue; using requested value`,
    );
    return requestedValue;
  }

  getPendingPermissions(): AgentPermissionRequest[] {
    return Array.from(this.pendingPermissions.values(), (entry) => entry.request);
  }

  async respondToPermission(requestId: string, response: AgentPermissionResponse): Promise<void> {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      throw new Error(`No pending permission request with id '${requestId}'`);
    }

    const selectedOption = selectPermissionOption(pending.options, response);
    if (response.selectedActionId !== undefined && !selectedOption) {
      throw new Error(
        `ACP permission action '${response.selectedActionId}' does not exist or does not match '${response.behavior}' behavior`,
      );
    }

    this.pendingPermissions.delete(requestId);
    pending.cleanup?.();
    pending.resolve(
      selectedOption
        ? {
            outcome: {
              outcome: "selected",
              optionId: selectedOption.optionId,
            },
          }
        : { outcome: { outcome: "cancelled" } },
    );

    this.pushEvent({
      type: "permission_resolved",
      provider: this.provider,
      requestId,
      resolution: response,
      turnId: pending.turnId ?? undefined,
    });

    if (response.behavior === "deny" && response.interrupt && this.connection && this.sessionId) {
      await this.connection.agent.notify(methods.agent.session.cancel, {
        sessionId: this.sessionId,
      });
    }
  }

  describePersistence(): AgentPersistenceHandle | null {
    if (!this.sessionId) {
      return null;
    }
    const { providerOptions: _providerOptions, ...persistedConfig } = this.config;
    return {
      provider: this.provider,
      sessionId: this.sessionId,
      nativeHandle: this.sessionId,
      metadata: {
        ...persistedConfig,
        title: this.currentTitle,
      },
    };
  }

  async interrupt(): Promise<void> {
    if (this.activeInterrupt) {
      return this.activeInterrupt;
    }
    if (this.closed || !this.connection || !this.sessionId) {
      return;
    }

    this.cancelPendingPermissions((pending) => pending.ownerSessionId === this.sessionId);

    const turnId = this.activeForegroundTurnId;
    if (!turnId) {
      await withTimeout(
        this.connection.agent.notify(methods.agent.session.cancel, {
          sessionId: this.sessionId,
        }),
        ACP_CLOSE_REQUEST_TIMEOUT_MS,
        `ACP cancel timed out after ${ACP_CLOSE_REQUEST_TIMEOUT_MS}ms`,
      ).catch((error) => {
        this.logger.debug({ err: error }, "ACP session/cancel notification failed");
      });
      return;
    }

    const interrupting = this.interruptActiveTurn(turnId).finally(() => {
      if (this.activeInterrupt === interrupting) {
        this.activeInterrupt = null;
      }
    });
    this.activeInterrupt = interrupting;
    return interrupting;
  }

  private async interruptActiveTurn(turnId: string): Promise<void> {
    const connection = this.connection;
    const sessionId = this.sessionId;
    if (!connection || !sessionId) {
      return;
    }

    const turn =
      this.activeTurn?.turnId === turnId ? this.activeTurn : this.createActiveTurnWaiter(turnId);
    this.activeTurn = turn;

    // Fire session/cancel without awaiting it before the grace timer so a stalled
    // child stdin pipe cannot block escalation past the cancel window.
    void connection.agent.notify(methods.agent.session.cancel, { sessionId }).catch((error) => {
      this.logger.debug({ err: error, turnId }, "ACP session/cancel notification failed");
    });

    const settledInTime = await settlesWithin(turn.settled, this.interruptGraceMs);
    if (settledInTime || this.closed || this.activeForegroundTurnId !== turnId) {
      return;
    }

    await this.retireHungTurn(turnId);
  }

  private async retireHungTurn(turnId: string): Promise<void> {
    this.retiringForInterrupt = true;
    const child = this.child;
    try {
      await this.terminateRunningTerminals(this.interruptKillGraceMs);
      if (child) {
        await this.terminateChildWithStdioCleanup(child, this.interruptKillGraceMs);
      }
      this.child = null;
      this.connection = null;
      this.retiredAfterInterrupt = true;
      this.synthesizeCanceledToolCalls();
      this.disconnectSubagents();
      this.toolCallsBySession.clear();
      this.canceledToolCallsBySession.clear();
    } finally {
      this.retiringForInterrupt = false;
    }

    if (this.closed) {
      return;
    }

    // The process is dead, so withdraw pending permissions across all sessions.
    this.cancelPendingPermissions();
    this.finishTurn({
      type: "turn_canceled",
      provider: this.provider,
      reason: "Interrupted after cancel timeout",
      turnId,
    });

    if (!this.canResumeSession()) {
      this.pushEvent({
        type: "turn_failed",
        provider: this.provider,
        error: this.nonResumableRetirementMessage(),
      });
    }
  }

  private nonResumableRetirementMessage(): string {
    return `Stopped unresponsive ${this.provider} process after cancel timed out. This provider does not support session resume; start a new agent or reload to continue.`;
  }

  private assertSessionUsable(): void {
    if (this.closed) {
      throw new Error(`${this.provider} session is closed`);
    }
    if (!this.retiredAfterInterrupt) {
      return;
    }
    if (!this.canResumeSession()) {
      throw new Error(this.nonResumableRetirementMessage());
    }
    throw new StaleProviderSessionError(
      this.sessionId ?? this.provider,
      "after cancel timeout retirement",
    );
  }

  private createActiveTurnWaiter(turnId: string): {
    turnId: string;
    settled: Promise<void>;
    resolveSettled: () => void;
  } {
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    return { turnId, settled, resolveSettled };
  }

  private async terminateRunningTerminals(timeoutMs: number): Promise<void> {
    const terminalTerminations = Array.from(this.terminalEntries.values())
      .filter((terminal) => terminal.running)
      .map((terminal) =>
        this.terminateProcess(terminal.child, {
          gracefulTimeoutMs: timeoutMs,
          forceTimeoutMs: timeoutMs,
        }),
      );
    await Promise.all(terminalTerminations);
    this.terminalEntries.clear();
  }

  private async terminateChildWithStdioCleanup(
    child: ChildProcessWithoutNullStreams,
    timeoutMs: number,
  ): Promise<void> {
    try {
      await this.terminateProcess(child, {
        gracefulTimeoutMs: timeoutMs,
        forceTimeoutMs: timeoutMs,
      });
    } finally {
      child.stdin?.destroy?.();
      child.stdout?.destroy?.();
      child.stderr?.destroy?.();
    }
  }

  async canStopRuntime(): Promise<boolean> {
    const rootPendingUserMessage =
      this.sessionId !== null ? this.pendingUserMessageBySession.has(this.sessionId) : false;
    return (
      this.activeForegroundTurnId === null &&
      this.pendingPermissions.size === 0 &&
      !rootPendingUserMessage &&
      !this.subagents.hasActiveChildren() &&
      !Array.from(this.terminalEntries.values()).some((terminal) => terminal.running)
    );
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.activeTurn?.resolveSettled();
    this.activeTurn = null;

    this.disconnectSubagents();
    this.settleCommandsReady();
    this.cancelPendingPermissions();

    if (this.connection && this.sessionId) {
      try {
        if (this.activeForegroundTurnId) {
          await withTimeout(
            this.connection.agent.notify(methods.agent.session.cancel, {
              sessionId: this.sessionId,
            }),
            ACP_CLOSE_REQUEST_TIMEOUT_MS,
            `ACP cancel timed out after ${ACP_CLOSE_REQUEST_TIMEOUT_MS}ms`,
          );
        }
      } catch {}

      try {
        if (this.agentCapabilities?.sessionCapabilities?.close) {
          await withTimeout(
            this.connection.agent.request(methods.agent.session.close, {
              sessionId: this.sessionId,
            }),
            ACP_CLOSE_REQUEST_TIMEOUT_MS,
            `ACP closeSession timed out after ${ACP_CLOSE_REQUEST_TIMEOUT_MS}ms`,
          );
        }
      } catch (error) {
        this.logger.debug({ err: error }, "ACP closeSession failed during shutdown");
      }
    }

    await this.terminateRunningTerminals(2_000);

    if (this.child) {
      await this.terminateProcess(this.child, { gracefulTimeoutMs: 2_000, forceTimeoutMs: 2_000 });
    }

    this.subscribers.clear();
    this.pendingLiveSubagentEvents.length = 0;
    this.connection = null;
    this.child = null;
    this.activeForegroundTurnId = null;
  }

  async requestPermission(
    params: RequestPermissionRequest,
    signal?: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    if (signal?.aborted) {
      return { outcome: { outcome: "cancelled" } };
    }
    const canAutoAccept =
      isACPAutoAcceptEnabled(this.config) && !isACPChooserRequest(params.options);
    if (canAutoAccept) {
      const allowOption = selectPermissionOption(params.options, { behavior: "allow" });
      if (allowOption) {
        this.logger.info(
          { toolCallId: params.toolCall.toolCallId, optionId: allowOption.optionId },
          "Auto-accepting ACP permission request",
        );
        return {
          outcome: { outcome: "selected", optionId: allowOption.optionId },
        };
      }
    }

    const isRootSession = params.sessionId === this.sessionId;
    const child = this.subagents.getChild(params.sessionId);
    const turnId = isRootSession ? this.activeForegroundTurnId : null;

    const pendingSessionUpdate = this.sessionUpdateQueues.get(params.sessionId);
    if (pendingSessionUpdate) {
      await pendingSessionUpdate.catch(() => undefined);
      if (this.closed || signal?.aborted) {
        return { outcome: { outcome: "cancelled" } };
      }
    }

    // Match Zed acp.rs:3189-3220 when Paseo is not handling the request locally.
    const requestId = randomUUID();
    const previousToolCall = this.getToolCallMap(params.sessionId).get(params.toolCall.toolCallId);
    const toolSnapshot = this.transformToolSnapshot(
      previousToolCall ??
        mergeToolSnapshot({
          toolCallId: params.toolCall.toolCallId,
          update: params.toolCall,
          mcpServerNames: this.mcpServerNames(),
        }),
    );
    const request = mapPermissionRequest({
      provider: this.provider,
      requestId,
      params,
      snapshot: toolSnapshot,
      child,
    });

    const promise = new Promise<RequestPermissionResponse>((resolve, reject) => {
      const onAbort = signal
        ? () => {
            if (this.closed || this.retiringForInterrupt || this.connection?.signal.aborted) return;
            this.cancelPendingPermissions((pending) => pending.request.id === requestId);
          }
        : undefined;
      this.pendingPermissions.set(requestId, {
        request,
        options: params.options,
        resolve,
        reject,
        ownerSessionId: params.sessionId,
        turnId,
        toolCallId: params.toolCall.toolCallId,
        cleanup: signal && onAbort ? () => signal.removeEventListener("abort", onAbort) : undefined,
      });
      if (signal && onAbort) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });

    this.pushEvent({
      type: "permission_requested",
      provider: this.provider,
      request,
      turnId: turnId ?? undefined,
    });
    return promise;
  }

  async sessionUpdate(params: SessionNotification): Promise<void> {
    this.logger.trace(
      {
        agentId: this.agentId,
        provider: this.provider,
        sessionId: params.sessionId,
        rawEvent: params,
      },
      "provider.acp.raw_event",
    );
    if (!this.sessionId) {
      this.earlySessionUpdates.push(params);
      return;
    }

    const update = params.update;
    const keys =
      update.sessionUpdate === "subagent_update" && update.sessionId !== params.sessionId
        ? [params.sessionId, update.sessionId]
        : [params.sessionId];
    const prior = Promise.all(
      keys.map((key) =>
        (this.sessionUpdateQueues.get(key) ?? Promise.resolve()).catch(() => undefined),
      ),
    );
    const next = prior.then(() => this.processSessionUpdate(params));
    const settled = next.finally(() => {
      for (const key of keys) {
        if (this.sessionUpdateQueues.get(key) === settled) {
          this.sessionUpdateQueues.delete(key);
        }
      }
    });
    for (const key of keys) {
      this.sessionUpdateQueues.set(key, settled);
    }
    return next;
  }

  private async drainSessionUpdates(): Promise<void> {
    while (this.sessionUpdateQueues.size > 0) {
      await Promise.allSettled(Array.from(this.sessionUpdateQueues.values()));
    }
  }

  private async processSessionUpdate(params: SessionNotification): Promise<void> {
    if (this.closed || !this.sessionId) {
      return;
    }

    const update = params.update;
    if (
      update.sessionUpdate === "subagent_update" ||
      update.sessionUpdate === "session_message" ||
      update.sessionUpdate === "session_message_chunk"
    ) {
      this.deliverTranslatedEvents(this.flushPendingUserMessage(params.sessionId));
      if (update.sessionUpdate === "subagent_update") {
        this.deliverTranslatedEvents(this.flushPendingUserMessage(update.sessionId));
      }
      this.subagents.receive(params.sessionId, update);
      return;
    }

    if (params.sessionId !== this.sessionId) {
      if (this.subagents.getChild(params.sessionId)) {
        this.subagents.flushSession(params.sessionId);
        const events = await this.handleChildSessionUpdate(params.sessionId, update);
        if (this.closed) {
          return;
        }
        this.deliverTranslatedEvents(events);
        return;
      }
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
        return;
      }
      if (update.status !== "completed" && update.status !== "failed") return;
      this.cancelPendingPermissions(
        (pending) =>
          pending.ownerSessionId === params.sessionId && pending.toolCallId === update.toolCallId,
      );
      return;
    }

    this.subagents.flushSession(this.sessionId);
    const events = await this.translateSessionUpdate(update);
    if (this.closed) {
      return;
    }
    this.logger.trace(
      {
        agentId: this.agentId,
        provider: this.provider,
        sessionId: this.sessionId,
        turnId: this.activeForegroundTurnId ?? undefined,
        rawEvent: params,
        events,
      },
      "provider.acp.parsed_event",
    );
    this.deliverTranslatedEvents(events);
  }

  private deliverTranslatedEvents(events: AgentStreamEvent[]): void {
    if (this.subagents.isReplaying) {
      for (const event of events) {
        if (event.type === "timeline" || event.type === "provider_subagent") {
          this.persistedHistory.push(event);
        }
      }
      return;
    }

    for (const event of events) {
      // A child's live events wait for the first subscriber instead of being lost.
      if (event.type === "provider_subagent" && this.subscribers.size === 0) {
        this.pendingLiveSubagentEvents.push(event);
        continue;
      }
      this.pushEvent(event);
    }
  }

  unknownSessionUpdate(params: unknown): void {
    this.logger.trace(
      {
        agentId: this.agentId,
        provider: this.provider,
        sessionId:
          isRecord(params) && typeof params.sessionId === "string" ? params.sessionId : undefined,
        rawEvent: params,
      },
      "provider.acp.raw_event",
    );
  }

  async extNotification(method: string, params: Record<string, unknown>): Promise<void> {
    this.logger.trace(
      {
        agentId: this.agentId,
        provider: this.provider,
        sessionId: typeof params.sessionId === "string" ? params.sessionId : undefined,
        method,
        rawEvent: params,
      },
      "provider.acp.extension_notification",
    );

    const parsedCommands = this.extensionCommandsParser?.(method, params);
    if (parsedCommands) {
      this.applyResolvedCommands(parsedCommands, {
        sessionId: typeof params.sessionId === "string" ? params.sessionId : undefined,
      });
    }
  }

  // Cache an asynchronously-delivered slash-command batch from a provider that
  // supplies an extensionCommandsParser (e.g. a vendor extension notification).
  // An empty batch is the provider saying it has no commands, so it settles the
  // waiter immediately instead of letting it wait out the quiet window. An
  // optional sessionId scopes the batch to this session; notifications
  // addressed to a different session are ignored.
  private applyResolvedCommands(
    commands: AgentSlashCommand[],
    options?: { sessionId?: string },
  ): void {
    if (
      options?.sessionId !== undefined &&
      this.sessionId !== null &&
      options.sessionId !== this.sessionId
    ) {
      return;
    }

    if (commands.length > 0) {
      this.commandsUpdatedAt = Date.now();
      this.cachedCommands = commands;
      // A non-empty batch may be followed by more. Let the quiet window decide
      // when the inventory is complete rather than settling here; an empty
      // batch is the provider saying it has nothing, which must still unblock
      // the waiter immediately.
      return;
    }
    this.settleCommandsReady();
  }

  async readTextFile(params: ReadTextFileRequest): Promise<{ content: string }> {
    const start = Math.max((params.line ?? 1) - 1, 0);
    if (!params.limit || params.limit < 0) {
      const raw = await fs.readFile(params.path, "utf8");
      if (!params.line && !params.limit) return { content: raw };
      const end = params.limit ? start + params.limit : undefined;
      return { content: raw.split(/\r?\n/).slice(start, end).join("\n") };
    }

    const lines: string[] = [];
    let index = 0;
    let pending = "";
    for await (const chunk of createReadStream(params.path, { encoding: "utf8" })) {
      let cursor = 0;
      for (
        let newline = chunk.indexOf("\n");
        newline !== -1;
        newline = chunk.indexOf("\n", cursor)
      ) {
        if (index >= start) {
          const line = pending + chunk.slice(cursor, newline);
          lines.push(line.endsWith("\r") ? line.slice(0, -1) : line);
          if (lines.length === params.limit) return { content: lines.join("\n") };
        }
        pending = "";
        index++;
        cursor = newline + 1;
      }
      if (index >= start) pending += chunk.slice(cursor);
    }
    if (index >= start) lines.push(pending);
    return { content: lines.join("\n") };
  }

  async writeTextFile(params: WriteTextFileRequest): Promise<Record<string, never>> {
    await fs.mkdir(path.dirname(params.path), { recursive: true });
    await fs.writeFile(params.path, params.content, "utf8");
    return {};
  }

  async createTerminal(params: CreateTerminalRequest): Promise<{ terminalId: string }> {
    if (this.sessionId !== null && !this.subagents.isKnownSession(params.sessionId)) {
      throw new Error(`Unknown ACP session '${params.sessionId}'`);
    }
    const terminalId = randomUUID();
    const env = Object.fromEntries(
      (params.env ?? []).map((entry: EnvVariable) => [entry.name, entry.value]),
    );
    const terminalCommand = resolveTerminalCommand(params.command, params.args);
    // The terminal is a sibling of the agent process, not a child, so it inherits
    // nothing from it. Carry the agent's launch environment the way spawnProcess
    // does, keeping the requested terminal environment on top.
    const commandEnvOverlays =
      terminalCommand.shell === false
        ? [this.launchEnv, env, createStringCommandShellEnvOverlay()]
        : [this.launchEnv, env];
    // A terminal runs commands for the agent, so it runs behind the agent's wrap too.
    const cwd = params.cwd ?? this.subagents.getEffectiveCwd(params.sessionId) ?? this.config.cwd;
    const child = spawnProcess(terminalCommand.command, terminalCommand.args, {
      wrap: this.wrap,
      cwd,
      ...createProviderEnvSpec({
        runtimeSettings: this.runtimeSettings,
        overlays: commandEnvOverlays,
      }),
      shell: terminalCommand.shell,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let resolveExit!: (exit: TerminalExit) => void;
    let rejectExit!: (error: Error) => void;
    const waitForExit = new Promise<TerminalExit>((resolve, reject) => {
      resolveExit = resolve;
      rejectExit = reject;
    });
    waitForExit.catch(() => undefined);

    const entry: TerminalEntry = {
      running: true,
      id: terminalId,
      child,
      output: "",
      truncated: false,
      outputByteLimit: params.outputByteLimit ?? null,
      exit: null,
      waitForExit,
      resolveExit,
      rejectExit,
    };

    child.stdout!.on("data", (chunk: Buffer | string) =>
      appendTerminalOutput(entry, chunk.toString()),
    );
    child.stderr!.on("data", (chunk: Buffer | string) =>
      appendTerminalOutput(entry, chunk.toString()),
    );
    child.once("error", (error) => {
      const spawnError = error instanceof Error ? error : new Error(String(error));
      appendTerminalOutput(entry, `${spawnError.message}\n`);
      // A failed spawn has no exit event. Other process errors do not prove exit.
      if (child.pid === undefined) entry.running = false;
      rejectExit(spawnError);
    });
    child.once("exit", (code, signal) => {
      const exit = { exitCode: code, signal };
      entry.running = false;
      entry.exit = exit;
      resolveExit(exit);
    });

    this.terminalEntries.set(terminalId, entry);
    return { terminalId };
  }

  async terminalOutput(params: TerminalOutputRequest): Promise<TerminalOutputResponse> {
    const entry = this.getTerminalEntry(params.terminalId);
    return {
      output: entry.output,
      truncated: entry.truncated,
      exitStatus: entry.exit ?? undefined,
    };
  }

  async waitForTerminalExit(params: WaitForTerminalExitRequest): Promise<TerminalExit> {
    const entry = this.getTerminalEntry(params.terminalId);
    return entry.waitForExit;
  }

  async releaseTerminal(params: ReleaseTerminalRequest): Promise<void> {
    const entry = this.getTerminalEntry(params.terminalId);
    if (entry.running) {
      await this.terminateProcess(entry.child, { gracefulTimeoutMs: 2_000, forceTimeoutMs: 2_000 });
    }
    this.terminalEntries.delete(params.terminalId);
  }

  async killTerminal(params: KillTerminalRequest): Promise<Record<string, never>> {
    const entry = this.getTerminalEntry(params.terminalId);
    if (entry.running) {
      await this.terminateProcess(entry.child, { gracefulTimeoutMs: 2_000, forceTimeoutMs: 2_000 });
    }
    return {};
  }

  // Loading an archived agent's history runs nothing in its working directory, which
  // may have been removed with its worktree. session/load still names the original
  // directory; only the process starts from the home directory.
  private resolveProcessCwd(): Promise<string> {
    return resolveResumeProcessCwd(this.config.cwd, this.resumePurpose);
  }

  private async spawnProcess(): Promise<SpawnedACPProcess> {
    const { launch, command } = await checkACPLaunch(
      this.runtimeSettings,
      this.defaultCommand,
      this.launchEnv,
    );
    if (!command) {
      throw new Error(`${this.provider} command '${launch.command}' not found`);
    }

    const child = this.spawnChildProcess(command, launch.args, {
      wrap: this.wrap,
      cwd: await this.resolveProcessCwd(),
      ...createProviderEnvSpec({
        runtimeSettings: this.runtimeSettings,
        overlays: [this.launchEnv],
      }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    assertChildWithPipes(child);

    const stderrChunks: string[] = [];
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(chunk.toString());
    });
    const processError = rejectOnProcessFailure(child, stderrChunks);
    child.once("exit", (code, signal) => {
      if (
        this.closed ||
        this.historyRuntimeReleased ||
        this.retiringForInterrupt ||
        this.child !== child
      ) {
        return;
      }
      this.logger.warn(
        { pid: child.pid, code, signal, idle: !this.activeForegroundTurnId },
        "ACP agent process exited unexpectedly",
      );
      this.disconnectSubagents();
      this.cancelPendingPermissions();
      if (this.activeForegroundTurnId) {
        this.synthesizeCanceledToolCalls();
        this.finishTurn({
          type: "turn_failed",
          provider: this.provider,
          error:
            this.streamFailure?.message ??
            `ACP agent exited unexpectedly (${code ?? "null"}${signal ? `, ${signal}` : ""})`,
          diagnostic: stderrChunks.join("").trim() || undefined,
          turnId: this.activeForegroundTurnId,
        });
      }
    });

    this.streamFailure = null;
    let rejectStreamFailure!: (error: ProviderStreamLimitError) => void;
    const streamFailurePromise = new Promise<never>((_resolve, reject) => {
      rejectStreamFailure = reject;
    });
    streamFailurePromise.catch(() => undefined);
    this.streamFailurePromise = streamFailurePromise;
    const stream = createLoggedNdJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout),
      {
        logger: this.logger,
        provider: this.provider,
        closeOnStreamLimit: true,
        onStreamLimit: (error) => {
          this.streamFailure ??= error;
          rejectStreamFailure(error);
          void this.terminateSessionChildQuietly(child);
        },
      },
    );
    const connection = connectACPClient(stream, this);
    // Take ownership before initialize so the outer initialization guard can
    // close the process even when the ACP handshake itself rejects.
    this.child = child;
    this.connection = connection;
    // Clear pending permissions across all sessions when the transport closes even if the
    // subprocess has not exited yet (e.g. stdout EOF while idle or mid-turn).
    connection.signal.addEventListener(
      "abort",
      () => {
        if (this.connection !== connection || this.closed || this.retiringForInterrupt) return;
        this.disconnectSubagents();
        this.cancelPendingPermissions();
      },
      { once: true },
    );
    const initRequest: InitializeRequest = {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: buildACPClientCapabilities(
        this.clientCapabilityMeta,
        this.clientCapabilities,
        { advertiseSubagents: true },
      ),
      clientInfo: resolveAcpClientInfo(),
    };
    const initialize = await this.runACPRequest(() =>
      awaitInitializeResponse({
        initialize: connection.agent.request(methods.agent.initialize, initRequest),
        signal: connection.signal,
        processError,
      }),
    );

    return { child, connection, initialize };
  }

  private async terminateSessionChildQuietly(child: ChildProcessWithoutNullStreams): Promise<void> {
    try {
      await this.terminateChildWithStdioCleanup(child, 2_000);
    } catch {
      // Best-effort cleanup after stream limit rejection.
    }
  }

  private async runACPRequest<T>(request: () => Promise<T>): Promise<T> {
    if (this.streamFailure) {
      throw this.streamFailure;
    }
    const streamFailurePromise = this.streamFailurePromise;
    try {
      const pending = request();
      if (!streamFailurePromise) {
        return await pending;
      }
      pending.catch(() => undefined);
      return await Promise.race([pending, streamFailurePromise]);
    } catch (error) {
      throw toACPRequestError(error);
    }
  }

  private mcpServerNames(): string[] {
    return Object.keys(this.config.mcpServers ?? {});
  }

  private transformToolSnapshot(snapshot: ACPToolSnapshot): ACPToolSnapshot {
    return (
      this.toolSnapshotTransformer?.(snapshot, { mcpServerNames: this.mcpServerNames() }) ??
      snapshot
    );
  }

  private acpMcpServers(): McpServer[] {
    if (!this.baseCapabilities.supportsMcpServers) {
      return [];
    }
    const servers = normalizeMcpServers(this.config.mcpServers);
    if (this.agentCapabilities?.mcpCapabilities?.http === false) {
      return servers.filter((server) => !("type" in server && server.type === "http"));
    }
    return servers;
  }

  private applySessionState(response: SessionStateResponse): void {
    const normalized: SessionStateResponse = {
      ...response,
      models: readSessionModels(response.models),
    };
    const transformed = this.sessionResponseTransformer
      ? this.sessionResponseTransformer(normalized)
      : normalized;

    this.configOptions = this.transformConfigOptions(transformed.configOptions ?? []);
    this.sessionModeState = transformed.modes ?? null;

    const modeInfo = deriveModesFromACP(this.defaultModes, transformed.modes, this.configOptions);
    this.availableModes = modeInfo.modes;
    this.currentMode = modeInfo.currentModeId ?? this.currentMode;

    this.availableModels = transformed.models?.availableModels ?? null;
    this.currentModel =
      transformed.models?.currentModelId ?? deriveCurrentConfigValue(this.configOptions, "model");
    this.thinkingOptionId =
      deriveCurrentConfigValue(this.configOptions, "thought_level") ?? this.thinkingOptionId;
  }

  private transformConfigOptions(configOptions: SessionConfigOption[]): SessionConfigOption[] {
    return this.configOptionsTransformer
      ? this.configOptionsTransformer(configOptions)
      : configOptions;
  }

  private transformModeId(modeId: string): string | null {
    return this.modeIdTransformer ? this.modeIdTransformer(modeId) : modeId;
  }

  private applyConfiguredOverrides(): Promise<void> {
    return this.inOptionsTransaction(() => this.writeConfiguredOverrides());
  }

  private async writeConfiguredOverrides(): Promise<void> {
    const configuredModeId = this.config.modeId;
    if (configuredModeId && configuredModeId !== this.currentMode) {
      const selection = this.resolveModeSelection(configuredModeId);
      await this.setModeWithSelection({ modeId: configuredModeId, selection });
    }
    const configuredModelId = this.config.model;
    let switchedModel = false;
    const previousModel = this.currentModel;
    const differentModel = configuredModelId !== previousModel;
    if (configuredModelId && (differentModel || this.selectInitialModelExplicitly)) {
      try {
        await this.setModelWithSelection({
          modelId: configuredModelId,
          selection: this.resolveModelSelection(configuredModelId),
        });
        switchedModel = differentModel;
      } catch (error) {
        if (!this.isModelSelectionUnavailableError(error)) {
          throw error;
        }
        this.logger.warn(
          { value: configuredModelId },
          `${this.provider} does not expose ACP model selection; using provider default model`,
        );
      }
    }
    await this.applyConfiguredThinkingOption(this.currentModel !== previousModel);
    const configuredFeatureValues = this.config.providerOptions ?? {};
    for (const featureOption of this.configFeatureOptions) {
      if (!Object.prototype.hasOwnProperty.call(configuredFeatureValues, featureOption.id)) {
        continue;
      }
      try {
        await this.setConfigFeature(featureOption.id, configuredFeatureValues[featureOption.id]);
      } catch (error) {
        if (!this.isStaleFeatureValueError(error, featureOption.id, switchedModel)) {
          throw error;
        }
        this.logger.warn(
          { err: error, featureId: featureOption.id, model: this.currentModel },
          `${this.provider} cannot apply ACP feature '${featureOption.id}' to the current model; using the provider default`,
        );
      }
    }
    // The options are the state, so every select the session opened with is reported, including
    // ones nobody set (a native default is stored like any other value).
    this.openOptionsPatch = this.featureDifferences(configuredFeatureValues);
  }

  private async applyConfiguredThinkingOption(modelChanged: boolean): Promise<void> {
    const requested = this.config.thinkingOptionId;
    if (!requested || requested === this.thinkingOptionId) {
      return;
    }
    if (modelChanged && !this.initialHandle && !this.thinkingOptionWriter) {
      const option = findSelectConfigOption({
        configOptions: this.configOptions,
        category: "thought_level",
        value: requested,
      });
      if (!findSelectConfigChoice({ option, value: requested })) {
        return;
      }
    }

    try {
      await this.setThinkingOption(requested);
    } catch (error) {
      if (!this.initialHandle || this.thinkingOptionWriter || !isACPInvalidParams(error)) {
        throw error;
      }

      const option = findSelectConfigOption({
        configOptions: this.configOptions,
        category: "thought_level",
        value: requested,
      });
      if (!option || findSelectConfigChoice({ option, value: requested })) {
        throw error;
      }

      this.logger.warn(
        { requested, current: this.thinkingOptionId, model: this.currentModel },
        "Saved ACP thinking option is unavailable on resume; keeping the provider's current value",
      );
    }
  }

  /**
   * A stored feature value is a preference carried over from whichever model the user
   * last configured, so the session it lands on may have no such option. Paseo's own
   * guard says so when the session's options are accurate. A model switch answers with
   * an empty response, leaving Paseo holding the previous model's options, and then the
   * provider is the one that rejects the write as invalid params. Outside those two
   * cases the write failed for a reason the user needs to see.
   */
  private isStaleFeatureValueError(
    error: unknown,
    featureId: string,
    switchedModel: boolean,
  ): boolean {
    if (this.isFeatureUnavailableError(error, featureId)) {
      return true;
    }
    return switchedModel && isACPInvalidParams(error);
  }

  private warnInvalidSelection(value: string, message: string): void {
    this.logger.warn({ value }, message);
  }

  private modelSelectionUnavailableMessage(): string {
    return `${this.provider} does not expose ACP model selection`;
  }

  private isModelSelectionUnavailableError(error: unknown): boolean {
    return error instanceof Error && error.message === this.modelSelectionUnavailableMessage();
  }

  private featureUnavailableMessage(featureId: string): string {
    return `${this.provider} does not expose ACP feature '${featureId}'`;
  }

  private isFeatureUnavailableError(error: unknown, featureId: string): boolean {
    return error instanceof Error && error.message === this.featureUnavailableMessage(featureId);
  }

  private async translateSessionUpdate(update: SessionUpdate): Promise<AgentStreamEvent[]> {
    const rootSessionId = this.sessionId!;
    const shared = await this.translateSharedTimelineUpdate(rootSessionId, update);
    if (shared !== null) {
      return shared;
    }

    const pendingUserEvents = this.flushPendingUserMessage(rootSessionId);
    switch (update.sessionUpdate) {
      case "current_mode_update":
        this.handleCurrentModeUpdate(update);
        return [
          ...pendingUserEvents,
          {
            type: "mode_changed",
            provider: this.provider,
            currentModeId: this.currentMode,
            availableModes: [...this.availableModes],
          },
        ];
      case "config_option_update":
        return [...pendingUserEvents, ...this.handleConfigOptionUpdate(update)];
      case "session_info_update":
        this.handleSessionInfoUpdate(update);
        return pendingUserEvents;
      case "usage_update":
        this.handleUsageUpdate(update);
        return pendingUserEvents;
      case "available_commands_update":
        this.commandsUpdatedAt = Date.now();
        this.cachedCommands = update.availableCommands.map((command) => ({
          name: command.name,
          description: command.description,
          argumentHint: command.input?.hint ?? "",
          kind: "command",
        }));
        // An empty batch means the agent has no commands and would otherwise
        // wait out the whole quiet window. A non-empty batch may be one of
        // several, so completion belongs to the quiet window.
        if (update.availableCommands.length === 0) {
          this.settleCommandsReady();
        }
        return pendingUserEvents;
      default:
        return pendingUserEvents;
    }
  }

  private async translateSharedTimelineUpdate(
    sessionId: string,
    update: SessionUpdate,
  ): Promise<AgentStreamEvent[] | null> {
    if (update.sessionUpdate === "user_message_chunk") {
      return this.handleUserMessageChunk(sessionId, update);
    }

    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const pendingUserEvents = this.flushPendingUserMessage(sessionId);
        const item = this.createMessageTimelineItem(sessionId, "assistant_message", update);
        return item
          ? [...pendingUserEvents, this.wrapSessionTimeline(sessionId, item)]
          : pendingUserEvents;
      }
      case "agent_thought_chunk": {
        const pendingUserEvents = this.flushPendingUserMessage(sessionId);
        this.clearFallbackAssistantMessageId(sessionId);
        const item = this.createMessageTimelineItem(sessionId, "reasoning", update);
        return item
          ? [...pendingUserEvents, this.wrapSessionTimeline(sessionId, item)]
          : pendingUserEvents;
      }
      case "tool_call": {
        const pendingUserEvents = this.flushPendingUserMessage(sessionId);
        this.clearFallbackAssistantMessageId(sessionId);
        return [
          ...pendingUserEvents,
          ...(await this.handleToolCallUpdate(sessionId, update.toolCallId, update, undefined)),
        ];
      }
      case "tool_call_update": {
        const pendingUserEvents = this.flushPendingUserMessage(sessionId);
        return [
          ...pendingUserEvents,
          ...(await this.handleToolCallUpdate(
            sessionId,
            update.toolCallId,
            update,
            this.getToolCallMap(sessionId).get(update.toolCallId),
          )),
        ];
      }
      case "plan": {
        const pendingUserEvents = this.flushPendingUserMessage(sessionId);
        this.clearFallbackAssistantMessageId(sessionId);
        return [
          ...pendingUserEvents,
          this.wrapSessionTimeline(sessionId, mapPlanToTimeline(update)),
        ];
      }
      default:
        return null;
    }
  }

  private async handleChildSessionUpdate(
    childSessionId: string,
    update: SessionUpdate,
  ): Promise<AgentStreamEvent[]> {
    // Child commands, config options, usage, mode, and session info must never
    // mutate or add cost to the parent session.
    return (
      (await this.translateSharedTimelineUpdate(childSessionId, update)) ??
      this.flushPendingUserMessage(childSessionId)
    );
  }

  /** The canceled rows that close the still-running tool calls among `snapshots`. */
  private canceledToolRows(snapshots: Iterable<ACPToolSnapshot>): ToolCallTimelineItem[] {
    const rows: ToolCallTimelineItem[] = [];
    for (const snapshot of snapshots) {
      const mapped = mapToolSnapshotToTimeline({
        snapshot,
        terminals: this.terminalEntries,
        subagents: this.subagents,
      });
      if (mapped.status === "running") {
        rows.push({ ...mapped, status: "canceled", error: null });
      }
    }
    return rows;
  }

  private markOpenChildToolCallsCanceled(childSessionId: string): AgentStreamEvent[] {
    const canceledSet = this.getCanceledToolCallSet(childSessionId);
    const events: AgentStreamEvent[] = [];
    for (const row of this.canceledToolRows(this.getToolCallMap(childSessionId).values())) {
      if (canceledSet.has(row.callId)) continue;
      canceledSet.add(row.callId);
      events.push(this.wrapSubagentTimeline(childSessionId, row));
    }
    return events;
  }

  private wrapSessionTimeline(sessionId: string, item: AgentTimelineItem): AgentStreamEvent {
    return sessionId === this.sessionId
      ? this.wrapTimeline(item)
      : this.wrapSubagentTimeline(sessionId, item);
  }

  private createSubagentSessions(): AcpSubagentSessions {
    return new AcpSubagentSessions({
      onWarning: (message) => this.logger.warn({ provider: this.provider }, message),
      sink: {
        upsert: (patch) => this.deliverTranslatedEvents([this.wrapSubagentUpsert(patch)]),
        row: (childSessionId, row) => this.deliverSubagentRow(childSessionId, row),
        cancelPermissions: (childSessionId) =>
          this.cancelPendingPermissions((pending) => pending.ownerSessionId === childSessionId),
        cancelOpenToolCalls: (childSessionId) =>
          this.deliverTranslatedEvents(this.markOpenChildToolCallsCanceled(childSessionId)),
      },
    });
  }

  private deliverSubagentRow(childSessionId: string | null, row: AcpSubagentRow): void {
    if (childSessionId !== null) {
      this.deliverTranslatedEvents([this.wrapSubagentTimeline(childSessionId, row)]);
      return;
    }
    const event = this.wrapTimeline(row);
    // A child's message to the parent waits for the first subscriber like its other events.
    if (!this.subagents.isReplaying && this.subscribers.size === 0) {
      this.pendingLiveSubagentEvents.push(event);
      return;
    }
    this.deliverTranslatedEvents([event]);
  }

  /** The agent process is gone: shows what is buffered and settles its active children. */
  private disconnectSubagents(): void {
    this.flushAllPendingUserMessages();
    this.subagents.disconnect();
  }

  private flushPendingMessages(sessionId: string): void {
    this.deliverTranslatedEvents(this.flushPendingUserMessage(sessionId));
    this.subagents.flushSession(sessionId);
  }

  private flushAllPendingUserMessages(): void {
    for (const sessionId of Array.from(this.pendingUserMessageBySession.keys())) {
      this.deliverTranslatedEvents(this.flushPendingUserMessage(sessionId));
    }
  }

  private getToolCallMap(sessionId: string): Map<string, ACPToolSnapshot> {
    let map = this.toolCallsBySession.get(sessionId);
    if (!map) {
      map = new Map();
      this.toolCallsBySession.set(sessionId, map);
    }
    return map;
  }

  private getCanceledToolCallSet(sessionId: string): Set<string> {
    let set = this.canceledToolCallsBySession.get(sessionId);
    if (!set) {
      set = new Set();
      this.canceledToolCallsBySession.set(sessionId, set);
    }
    return set;
  }

  private clearFallbackAssistantMessageId(sessionId: string): void {
    this.fallbackAssistantMessageIdBySession.delete(sessionId);
  }

  private wrapSubagentUpsert(patch: AcpSubagentUpsertPatch): AgentStreamEvent {
    return {
      type: "provider_subagent",
      provider: this.provider,
      event: {
        type: "upsert",
        ...patch,
      },
    };
  }

  private wrapSubagentTimeline(childSessionId: string, item: AgentTimelineItem): AgentStreamEvent {
    return {
      type: "provider_subagent",
      provider: this.provider,
      event: {
        type: "timeline",
        id: childSessionId,
        item,
      },
    };
  }

  private handleUserMessageChunk(
    sessionId: string,
    update: Extract<SessionUpdate, { sessionUpdate: "user_message_chunk" }>,
  ): AgentStreamEvent[] {
    const isRoot = sessionId === this.sessionId;
    this.clearFallbackAssistantMessageId(sessionId);
    if (update._meta?.hideFromScrollback === true) {
      return this.flushPendingUserMessage(sessionId);
    }
    if (
      isRoot &&
      this.activeForegroundTurnId &&
      this.submittedUserMessageTurnId === this.activeForegroundTurnId
    ) {
      return [];
    }

    const chunkText = contentBlockToText(update.content);
    if (!chunkText) {
      return [];
    }

    const messageId = update.messageId ?? undefined;
    const pending = this.pendingUserMessageBySession.get(sessionId);
    const startsNewMessage = Boolean(
      pending?.messageId && messageId && pending.messageId !== messageId,
    );
    const events = startsNewMessage ? this.flushPendingUserMessage(sessionId) : [];
    const current = this.pendingUserMessageBySession.get(sessionId) ?? {
      text: "",
      ...(messageId ? { messageId } : {}),
    };
    if (!current.messageId && messageId) {
      current.messageId = messageId;
    }
    current.text += chunkText;
    this.pendingUserMessageBySession.set(sessionId, current);
    return events;
  }

  private flushPendingUserMessage(sessionId: string): AgentStreamEvent[] {
    const pending = this.pendingUserMessageBySession.get(sessionId);
    if (!pending) {
      return [];
    }
    this.pendingUserMessageBySession.delete(sessionId);
    const item: AgentTimelineItem = {
      type: "user_message",
      text: pending.text,
      ...(pending.messageId ? { messageId: pending.messageId } : {}),
    };
    return [this.wrapSessionTimeline(sessionId, item)];
  }

  private async resolveToolSnapshotImages({
    toolCallId,
    update,
    previous,
    snapshot,
  }: {
    toolCallId: string;
    update: ToolCall | ToolCallUpdate;
    previous: ACPToolSnapshot | undefined;
    snapshot: ACPToolSnapshot;
  }): Promise<{ images?: ToolCallImage[]; imageContentDigest?: string | null }> {
    if (update.content === undefined && snapshot.content === previous?.content) {
      return {
        images: previous?.images,
        imageContentDigest: previous?.imageContentDigest,
      };
    }

    const extracted = extractAcpToolCallImages(snapshot.content);
    const digest = digestExtractedAcpImages(extracted);
    const hadImages = (previous?.images?.length ?? 0) > 0;
    if (digest === null) {
      return {
        images: hadImages ? [] : undefined,
        imageContentDigest: null,
      };
    }
    if (previous && previous.imageContentDigest === digest) {
      return {
        images: previous.images,
        imageContentDigest: digest,
      };
    }
    const materialized = await materializeToolCallImages(
      extracted.map((image) => ({
        data: image.base64,
        mimeType: image.mimeType,
      })),
      {
        logger: this.logger,
        callId: toolCallId,
      },
    );
    return {
      images: materialized ?? (hadImages ? [] : undefined),
      imageContentDigest: digest,
    };
  }

  private async handleToolCallUpdate(
    ownerSessionId: string,
    toolCallId: string,
    update: ToolCall | ToolCallUpdate,
    previous: ACPToolSnapshot | undefined,
  ): Promise<AgentStreamEvent[]> {
    const canceledSet = this.canceledToolCallsBySession.get(ownerSessionId);
    if ((update.status === "completed" || update.status === "failed") && canceledSet) {
      canceledSet.delete(toolCallId);
    }

    if (update.status === "completed" || update.status === "failed") {
      this.cancelPendingPermissions(
        (pending) => pending.ownerSessionId === ownerSessionId && pending.toolCallId === toolCallId,
      );
    }

    const baseSnapshot = this.transformToolSnapshot(
      mergeToolSnapshot({
        toolCallId,
        update,
        previous,
        mcpServerNames: this.mcpServerNames(),
      }),
    );
    const resolvedImages = await this.resolveToolSnapshotImages({
      toolCallId,
      update,
      previous,
      snapshot: baseSnapshot,
    });
    if (this.closed) {
      return [];
    }
    const snapshot: ACPToolSnapshot = {
      ...baseSnapshot,
      ...(resolvedImages.images !== undefined ? { images: resolvedImages.images } : {}),
      ...(resolvedImages.imageContentDigest !== undefined
        ? { imageContentDigest: resolvedImages.imageContentDigest }
        : {}),
    };
    this.getToolCallMap(ownerSessionId).set(toolCallId, snapshot);

    const events: AgentStreamEvent[] = [];
    this.subagents.linkToolCall(ownerSessionId, toolCallId, snapshot.content);

    const mapped = mapToolSnapshotToTimeline({
      snapshot,
      terminals: this.terminalEntries,
      subagents: this.subagents,
    });
    const item: ToolCallTimelineItem = canceledSet?.has(toolCallId)
      ? { ...mapped, status: "canceled", error: null }
      : mapped;
    events.push(this.wrapSessionTimeline(ownerSessionId, item));
    return events;
  }

  private createMessageTimelineItem(
    sessionId: string,
    type: "assistant_message" | "reasoning",
    update: Extract<
      SessionUpdate,
      { sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" }
    >,
  ):
    | { type: "assistant_message"; text: string; messageId: string }
    | { type: "reasoning"; text: string }
    | null {
    const chunkText = contentBlockToText(update.content);
    if (!chunkText) {
      return null;
    }
    if (type === "assistant_message") {
      return {
        type: "assistant_message",
        text: chunkText,
        messageId: this.resolveAssistantMessageId(sessionId, update.messageId),
      };
    }
    return { type: "reasoning", text: chunkText };
  }

  private resolveAssistantMessageId(
    sessionId: string,
    messageId: string | null | undefined,
  ): string {
    if (messageId) {
      this.clearFallbackAssistantMessageId(sessionId);
      return messageId;
    }
    let fallback = this.fallbackAssistantMessageIdBySession.get(sessionId);
    if (!fallback) {
      fallback = randomUUID();
      this.fallbackAssistantMessageIdBySession.set(sessionId, fallback);
    }
    return fallback;
  }

  private handleCurrentModeUpdate(update: CurrentModeUpdate): void {
    this.currentMode = this.transformModeId(update.currentModeId);
  }

  private modesFromConfig() {
    let modes = this.sessionModeState;
    if (modes) {
      let currentModeId = this.currentMode ?? modes.currentModeId;
      const configMode = findSelectConfigOption({
        configOptions: this.configOptions,
        category: "mode",
      });
      // Copilot config updates name real modes; Hermes config values are a separate policy namespace.
      if (configMode && modes.availableModes.some((mode) => mode.id === configMode.currentValue)) {
        currentModeId = configMode.currentValue;
      }
      modes = { ...modes, currentModeId };
    }
    return deriveModesFromACP(this.defaultModes, modes, this.configOptions);
  }

  private resolveModeSelection(modeId: string): ACPModeSelection {
    const hasSessionModes = Boolean(this.sessionModeState?.availableModes.length);
    const modeConfig = findSelectConfigOption({
      configOptions: this.configOptions,
      category: "mode",
    });
    const configOnly = !hasSessionModes && modeConfig !== null;
    const availableModes = configOnly ? [] : this.availableModes;
    return resolveACPModeSelection({ modeId, availableModes, configOptions: this.configOptions });
  }

  private handleConfigOptionUpdate(update: ConfigOptionUpdate): AgentStreamEvent[] {
    const before = this.featureValues();
    this.configOptions = this.transformConfigOptions(update.configOptions);
    const modeInfo = this.modesFromConfig();
    const nextMode = modeInfo.currentModeId;
    const nextModel = deriveCurrentConfigValue(this.configOptions, "model");
    const nextThinkingOptionId = deriveCurrentConfigValue(this.configOptions, "thought_level");

    this.availableModes = modeInfo.modes;
    this.currentMode = nextMode ?? this.currentMode;
    this.currentModel = nextModel ?? this.currentModel;
    this.thinkingOptionId = nextThinkingOptionId ?? this.thinkingOptionId;
    this.reportFeatureChanges(before);

    const events: AgentStreamEvent[] = [];
    if (nextMode !== null) {
      events.push({
        type: "mode_changed",
        provider: this.provider,
        currentModeId: this.currentMode,
        availableModes: [...this.availableModes],
      });
    }
    if (nextModel !== null) {
      events.push({
        type: "model_changed",
        provider: this.provider,
        runtimeInfo: this.runtimeInfo(),
      });
    }
    if (nextThinkingOptionId !== null) {
      events.push({
        type: "thinking_option_changed",
        provider: this.provider,
        thinkingOptionId: this.thinkingOptionId,
      });
    }
    return events;
  }

  private handleSessionInfoUpdate(update: SessionInfoUpdate): void {
    if ("title" in update) {
      this.currentTitle =
        typeof update.title === "string" && update.title.trim() ? update.title.trim() : null;
    }
    if ("updatedAt" in update) {
      this.lastActivityAt = update.updatedAt ?? null;
    }
  }

  // ACP reports context occupancy out of band from the prompt response, so the
  // composer's context meter cannot read it from `turn_completed`. Forward it as
  // the same `usage_updated` snapshot the native adapters emit, preserving the
  // turn usage this session already recorded. The guards match the meter's own
  // validity rules, so a provider cannot push a window the meter would reject.
  private handleUsageUpdate(update: UsageUpdate): void {
    const contextWindowMaxTokens =
      Number.isFinite(update.size) && update.size > 0 ? update.size : undefined;
    const contextWindowUsedTokens =
      Number.isFinite(update.used) && update.used >= 0 ? update.used : undefined;
    if (contextWindowMaxTokens === undefined || contextWindowUsedTokens === undefined) {
      return;
    }
    this.pushEvent({
      type: "usage_updated",
      provider: this.provider,
      usage: {
        ...this.currentTurnUsage,
        contextWindowMaxTokens,
        contextWindowUsedTokens,
      },
      turnId: this.activeForegroundTurnId ?? undefined,
    });
  }

  private handlePromptResponse(response: PromptResponse, turnId: string): void {
    this.currentTurnUsage = mapACPUsage(readPromptUsage(response)) ?? this.currentTurnUsage;

    switch (response.stopReason) {
      case "cancelled":
        this.synthesizeCanceledToolCalls();
        this.finishTurn({
          type: "turn_canceled",
          provider: this.provider,
          reason: "Interrupted",
          turnId,
        });
        break;
      case "end_turn":
      case "max_tokens":
      case "max_turn_requests":
      case "refusal":
      default:
        this.finishTurn({
          type: "turn_completed",
          provider: this.provider,
          usage: this.currentTurnUsage,
          turnId,
        });
        break;
    }
  }

  private wrapTimeline(item: AgentTimelineItem): AgentStreamEvent {
    return {
      type: "timeline",
      provider: this.provider,
      item,
      turnId: this.activeForegroundTurnId ?? undefined,
    };
  }

  private pushEvent(event: AgentStreamEvent): void {
    this.logger.trace(
      {
        agentId: this.agentId,
        provider: this.provider,
        sessionId: this.sessionId,
        turnId: getAgentStreamEventTurnId(event) ?? this.activeForegroundTurnId ?? undefined,
        event,
      },
      "provider.acp.event_emit",
    );
    for (const subscriber of this.subscribers) {
      subscriber(event);
    }
  }

  private emitSubmittedUserMessage(
    prompt: AgentPromptInput,
    messageId: string,
    turnId: string,
    clientMessageId?: string,
  ): void {
    const text = extractPromptText(prompt);
    if (text.trim().length === 0) {
      return;
    }
    this.submittedUserMessageTurnId = turnId;
    this.pushEvent({
      type: "timeline",
      provider: this.provider,
      turnId,
      item: {
        type: "user_message",
        text,
        messageId,
        ...(clientMessageId ? { clientMessageId } : {}),
      },
    });
  }

  private runtimeInfo(): AgentRuntimeInfo {
    return {
      provider: this.provider,
      sessionId: this.sessionId,
      model: this.currentModel,
      thinkingOptionId: this.thinkingOptionId,
      modeId: this.currentMode,
      extra: {
        title: this.currentTitle,
        updatedAt: this.lastActivityAt,
      },
    };
  }

  private finishTurn(
    event: Extract<AgentStreamEvent, { type: "turn_completed" | "turn_failed" | "turn_canceled" }>,
  ): void {
    if (this.sessionId) {
      this.flushPendingMessages(this.sessionId);
    }
    // Failed and canceled turns clear every root-owned request in the manager. Answer the
    // same set here so an outside-turn root request cannot keep the provider blocked, while
    // leaving non-root session permissions alive.
    this.cancelPendingPermissions(
      (pending) =>
        pending.ownerSessionId === this.sessionId &&
        (event.type !== "turn_completed" || pending.turnId === event.turnId),
    );
    const settledTurn =
      this.activeTurn && (!event.turnId || this.activeTurn.turnId === event.turnId)
        ? this.activeTurn
        : null;
    if (settledTurn) {
      this.activeTurn = null;
    }
    this.activeForegroundTurnId = null;
    if (this.sessionId) {
      this.clearFallbackAssistantMessageId(this.sessionId);
    }
    if (this.submittedUserMessageTurnId === event.turnId) {
      this.submittedUserMessageTurnId = null;
    }
    this.pushEvent(event);
    settledTurn?.resolveSettled();
  }

  private cancelPendingPermissions(
    matches: (pending: PendingPermission) => boolean = () => true,
  ): void {
    for (const [requestId, pending] of this.pendingPermissions) {
      if (!matches(pending)) continue;
      this.pendingPermissions.delete(requestId);
      pending.cleanup?.();
      pending.resolve({ outcome: { outcome: "cancelled" } });
      this.pushEvent({
        type: "permission_resolved",
        provider: this.provider,
        requestId,
        resolution: { behavior: "deny", message: "Permission request canceled" },
        turnId: pending.turnId ?? undefined,
      });
    }
  }

  private emitBootstrapThreadEvent(): void {
    if (!this.bootstrapThreadEventPending || !this.sessionId) {
      return;
    }
    this.bootstrapThreadEventPending = false;
    this.pushEvent({
      type: "thread_started",
      provider: this.provider,
      sessionId: this.sessionId,
    });
  }

  private synthesizeCanceledToolCalls(): void {
    if (!this.sessionId) {
      return;
    }
    for (const row of this.canceledToolRows(this.getToolCallMap(this.sessionId).values())) {
      this.pushEvent(this.wrapTimeline(row));
    }
  }

  private collectDiagnostic(message: string): string | undefined {
    const parts: string[] = [message];
    if (this.child?.exitCode != null) {
      parts.push(`exitCode=${this.child.exitCode}`);
    }
    if (this.child?.signalCode) {
      parts.push(`signal=${this.child.signalCode}`);
    }
    return parts.length > 0 ? parts.join(" | ") : undefined;
  }

  private getTerminalEntry(terminalId: string): TerminalEntry {
    const entry = this.terminalEntries.get(terminalId);
    if (!entry) {
      throw new Error(`Unknown terminal '${terminalId}'`);
    }
    return entry;
  }
}

export function findSelectConfigOption({
  configOptions,
  category,
  id,
  value,
}: {
  configOptions: SessionConfigOption[] | null | undefined;
  category: string;
  id?: string;
  value?: string;
}): SelectConfigOption | null {
  const matching = configOptions?.filter(
    (entry): entry is SelectConfigOption =>
      entry.type === "select" && entry.category === category && (!id || entry.id === id),
  );
  if (category === "thought_level" && matching && matching.length > 1) {
    // Some models offer a thinking toggle and a separate effort selector.
    // Display the levels, but send stored toggle values to the selector that accepts them.
    const candidates = value
      ? matching.filter((option) => findSelectConfigChoice({ option, value }))
      : matching;
    const levels = candidates.find((option) =>
      flattenSelectOptions(option.options).some(
        (choice) => choice.value !== "true" && choice.value !== "false",
      ),
    );
    return levels ?? candidates[0] ?? matching[0] ?? null;
  }
  return matching?.[0] ?? null;
}

function findSelectConfigOptionById({
  configOptions,
  id,
}: {
  configOptions: SessionConfigOption[] | null | undefined;
  id: string;
}): SelectConfigOption | null {
  const option = configOptions?.find(
    (entry): entry is SelectConfigOption => entry.type === "select" && entry.id === id,
  );
  return option ?? null;
}

function findSelectConfigFeatureOption(
  configOptions: SessionConfigOption[] | null | undefined,
  featureOption: ACPConfigFeatureOption,
): SelectConfigOption | null {
  const option = configOptions?.find(
    (entry): entry is SelectConfigOption =>
      entry.type === "select" &&
      entry.id === featureOption.configId &&
      (featureOption.category === undefined || entry.category === featureOption.category),
  );
  return option ?? null;
}

function findSelectConfigChoice({
  option,
  value,
}: {
  option: SelectConfigOption | null;
  value: string;
}): SelectConfigChoice | null {
  if (!option) {
    return null;
  }
  return flattenSelectOptions(option.options).find((choice) => choice.value === value) ?? null;
}

function flattenSelectOptions(options: SelectConfigOption["options"]): SelectConfigChoice[] {
  const flattened: SelectConfigChoice[] = [];
  for (const option of options) {
    if ("value" in option) {
      flattened.push(option);
      continue;
    }
    for (const groupOption of option.options) {
      flattened.push({ ...groupOption, group: option.group });
    }
  }
  return flattened;
}

function deriveConfigFeatureSelectOptions(
  option: SelectConfigOption,
  featureOption: ACPConfigFeatureOption,
): ConfigOptionSelector[] {
  return flattenSelectOptions(option.options).map((choice) => ({
    id: choice.value,
    label: normalizeConfigFeatureOptionLabel(choice, featureOption),
    description: choice.description ?? undefined,
    isDefault: choice.value === option.currentValue,
    metadata: choice.group ? { group: choice.group } : undefined,
  }));
}

function normalizeConfigFeatureOptionLabel(
  choice: SelectConfigChoice,
  featureOption: ACPConfigFeatureOption,
): string {
  const name = choice.name.trim();
  if (name) {
    return name;
  }
  if (choice.value === "" && featureOption.emptyOptionLabel) {
    return featureOption.emptyOptionLabel;
  }
  return choice.value;
}

function normalizeConfigFeatureValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === null) {
    return "";
  }
  throw new Error(`ACP feature value must be a string`);
}

export function deriveSelectorOptions(
  configOptions: SessionConfigOption[] | null | undefined,
  category: string,
): ConfigOptionSelector[] {
  const option = findSelectConfigOption({ configOptions, category });
  if (!option) {
    return [];
  }

  return flattenSelectOptions(option.options).map((value) => ({
    id: value.value,
    label: value.name,
    description: value.description ?? undefined,
    isDefault: value.value === option.currentValue,
    metadata: value.group ? { group: value.group } : undefined,
    agentMeta: value._meta ?? undefined,
  }));
}

function deriveCurrentConfigValue(
  configOptions: SessionConfigOption[] | null | undefined,
  category: string,
): string | null {
  const option = findSelectConfigOption({ configOptions, category });
  return option?.currentValue ?? null;
}

function normalizeMcpServers(servers?: Record<string, McpServerConfig>): McpServer[] {
  if (!servers) {
    return [];
  }

  return Object.entries(servers).map(([name, config]) => {
    if (config.type === "stdio") {
      return {
        name,
        command: config.command,
        args: config.args ?? [],
        env: Object.entries(config.env ?? {}).map(([envName, value]) => ({
          name: envName,
          value,
        })),
      } satisfies McpServer;
    }

    if (config.type === "http") {
      return {
        type: "http",
        name,
        url: config.url,
        headers: Object.entries(config.headers ?? {}).map(([headerName, value]) => ({
          name: headerName,
          value,
        })),
      } satisfies McpServer;
    }

    return {
      type: "sse",
      name,
      url: config.url,
      headers: Object.entries(config.headers ?? {}).map(([headerName, value]) => ({
        name: headerName,
        value,
      })),
    } satisfies McpServer;
  });
}

function toACPContentBlocks(prompt: AgentPromptInput): ContentBlock[] {
  if (typeof prompt === "string") {
    return [{ type: "text", text: prompt }];
  }

  const contentBlocks: ContentBlock[] = [];
  for (const block of prompt) {
    switch (block.type) {
      case "text":
        contentBlocks.push({ type: "text", text: block.text });
        break;
      case "image":
        contentBlocks.push({ type: "image", data: block.data, mimeType: block.mimeType });
        break;
      default:
        contentBlocks.push({ type: "text", text: renderPromptAttachmentAsText(block) });
        break;
    }
  }
  return contentBlocks;
}

function extractPromptText(prompt: AgentPromptInput): string {
  if (typeof prompt === "string") {
    return prompt;
  }
  return prompt
    .filter(
      (block): block is Extract<AgentPromptContentBlock, { type: "text" }> => block.type === "text",
    )
    .map((block) => block.text)
    .join("");
}

function normalizeACPImportPromptPreview(text: string | null): string | null {
  const normalized = text?.trim().replace(/\s+/g, " ") ?? "";
  if (!normalized) return null;
  return normalized.length > 160 ? normalized.slice(0, 160) : normalized;
}

function isACPConversationUpdate(update: SessionUpdate): boolean {
  return (
    update.sessionUpdate === "user_message_chunk" ||
    update.sessionUpdate === "agent_message_chunk" ||
    update.sessionUpdate === "agent_thought_chunk" ||
    update.sessionUpdate === "tool_call" ||
    update.sessionUpdate === "tool_call_update" ||
    update.sessionUpdate === "plan"
  );
}

function coalesceDefined<T>(next: T | undefined, previous: T | undefined, fallback: T): T {
  if (next !== undefined) {
    return next;
  }
  if (previous !== undefined) {
    return previous;
  }
  return fallback;
}

// The typed `name` arrived after this SDK version; the other key is Zed's earlier convention.
const ACPToolNameSchema = z.union([
  z.object({ name: z.string().min(1) }).transform((update) => update.name),
  z
    .object({ _meta: z.object({ tool_name: z.string().min(1) }) })
    .transform((update) => update._meta.tool_name),
]);

/** Later updates often omit the name, so a call keeps the one it was first given. */
function readToolIdentity({
  update,
  previous,
  mcpServerNames,
}: {
  update: ToolCall | ToolCallUpdate;
  previous?: ACPToolSnapshot;
  mcpServerNames: readonly string[];
}): Pick<ACPToolSnapshot, "name" | "mcp"> {
  const name = ACPToolNameSchema.safeParse(update).data ?? previous?.name;
  const mcp = (name ? parseMcpToolName(name, mcpServerNames) : undefined) ?? previous?.mcp;
  return { ...(name ? { name } : {}), ...(mcp ? { mcp } : {}) };
}

function mergeToolSnapshot({
  toolCallId,
  update,
  previous,
  mcpServerNames,
}: {
  toolCallId: string;
  update: ToolCall | ToolCallUpdate;
  previous?: ACPToolSnapshot;
  mcpServerNames: readonly string[];
}): ACPToolSnapshot {
  return {
    toolCallId,
    ...readToolIdentity({ update, previous, mcpServerNames }),
    title: update.title ?? previous?.title ?? toolCallId,
    kind: update.kind ?? previous?.kind ?? null,
    status: update.status ?? previous?.status ?? null,
    content: coalesceDefined(update.content, previous?.content, null),
    locations: coalesceDefined(update.locations, previous?.locations, null),
    rawInput: update.rawInput !== undefined ? update.rawInput : previous?.rawInput,
    rawOutput: update.rawOutput !== undefined ? update.rawOutput : previous?.rawOutput,
  };
}

function mapPlanToTimeline(plan: Plan): AgentTimelineItem {
  return {
    type: "todo",
    items: plan.entries.map((entry) => ({
      text: entry.content,
      status: entry.status,
      completed: entry.status === "completed",
    })),
  };
}

interface ToolSnapshotContext {
  snapshot: ACPToolSnapshot;
  terminals: Map<string, TerminalEntry>;
  subagents?: Pick<AcpSubagentSessions, "getChild">;
}

interface ExtractedAcpToolImage {
  readonly base64: string;
  readonly mimeType: string;
}

const SYNTHETIC_READ_IMAGE_STATUS_LINE = /^Read image file:\s*\S[^\r\n]*$/i;

function isSyntheticReadImageStatusLine(content: string | undefined): boolean {
  if (content === undefined) {
    return false;
  }
  const trimmed = content.trim();
  return (
    trimmed.length > 0 &&
    !trimmed.includes("\n") &&
    !trimmed.includes("\r") &&
    SYNTHETIC_READ_IMAGE_STATUS_LINE.test(trimmed)
  );
}

function nonEmptyAcpString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function stripAcpBase64DataUriPrefix(raw: string): { base64: string; mimeType?: string } {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("data:")) {
    return { base64: trimmed };
  }
  const separator = trimmed.indexOf(";base64,");
  if (separator < 0 || separator >= 256) {
    return { base64: trimmed };
  }
  return {
    mimeType: trimmed.slice(5, separator),
    base64: trimmed.slice(separator + 8),
  };
}

function extractAcpImageContentBlock(block: Record<string, unknown>): ExtractedAcpToolImage | null {
  const rawData = nonEmptyAcpString(block.data);
  if (!rawData) {
    return null;
  }
  const parsed = stripAcpBase64DataUriPrefix(rawData);
  const suppliedMime = nonEmptyAcpString(block.mimeType) ?? parsed.mimeType;
  const mimeType = normalizeRasterImageMimeType(suppliedMime);
  if (!mimeType || !parsed.base64) {
    return null;
  }
  return { base64: parsed.base64, mimeType };
}

function extractAcpBlobResourceBlock(block: Record<string, unknown>): ExtractedAcpToolImage | null {
  if (!isRecord(block.resource)) {
    return null;
  }
  const rawBlob = nonEmptyAcpString(block.resource.blob);
  if (!rawBlob) {
    return null;
  }
  const parsed = stripAcpBase64DataUriPrefix(rawBlob);
  const explicitMime = nonEmptyAcpString(block.resource.mimeType) ?? parsed.mimeType;
  let mimeType: string | null = null;
  if (explicitMime !== undefined) {
    mimeType = normalizeRasterImageMimeType(explicitMime);
  } else if (typeof block.resource.uri === "string") {
    mimeType = getRasterImageMimeTypeFromPath(block.resource.uri);
  }
  if (!mimeType || !parsed.base64) {
    return null;
  }
  return { base64: parsed.base64, mimeType };
}

function extractAcpToolCallImages(
  content: ToolCallContent[] | null | undefined,
): ExtractedAcpToolImage[] {
  if (!content) {
    return [];
  }
  const extracted: ExtractedAcpToolImage[] = [];
  for (const item of content) {
    if (item.type !== "content" || !isRecord(item.content)) {
      continue;
    }
    const block = item.content;
    let image: ExtractedAcpToolImage | null = null;
    if (block.type === "image") {
      image = extractAcpImageContentBlock(block);
    } else if (block.type === "resource") {
      image = extractAcpBlobResourceBlock(block);
    }
    if (image) {
      extracted.push(image);
    }
  }
  return extracted;
}

function digestExtractedAcpImages(images: readonly ExtractedAcpToolImage[]): string | null {
  if (images.length === 0) {
    return null;
  }
  const hash = createHash("sha256");
  for (const image of images) {
    hash.update(image.mimeType);
    hash.update("\0");
    hash.update(image.base64);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function isAcpToolImageContentBlock(block: unknown): boolean {
  if (!isRecord(block)) {
    return false;
  }
  if (block.type === "image") {
    return true;
  }
  if (block.type === "resource") {
    return extractAcpBlobResourceBlock(block) !== null;
  }
  return false;
}

function mapToolSnapshotToTimeline({
  snapshot,
  terminals,
  subagents,
}: ToolSnapshotContext): ToolCallTimelineItem {
  const status = mapToolStatus(snapshot.status);
  let detail = mapToolDetail({ snapshot, terminals, subagents });
  let images = snapshot.images;
  if (
    images === undefined &&
    status === "completed" &&
    detail.type === "read" &&
    getRasterImageMimeTypeFromPath(detail.filePath) !== null
  ) {
    images = sanitizeToolCallImages([{ source: detail.filePath }]);
  }
  if (
    detail.type === "read" &&
    (images?.length ?? 0) > 0 &&
    isSyntheticReadImageStatusLine(detail.content)
  ) {
    detail = {
      ...detail,
      content: undefined,
    };
  }
  const base = {
    type: "tool_call" as const,
    callId: snapshot.toolCallId,
    name: snapshot.kind ?? snapshot.title,
    ...(snapshot.mcp ? { mcp: snapshot.mcp } : {}),
    detail,
    ...(images !== undefined ? { images } : {}),
    metadata: {
      kind: snapshot.kind ?? undefined,
      title: snapshot.title,
    },
  };
  if (status === "failed") {
    return {
      ...base,
      status: "failed",
      error: { message: readErrorMessage(snapshot.rawOutput) },
    };
  }
  if (status === "completed") {
    return {
      ...base,
      status: "completed",
      error: null,
    };
  }
  return {
    ...base,
    status: "running",
    error: null,
  };
}

function mapToolStatus(status: ToolCallStatus | null | undefined): ToolCallTimelineItem["status"] {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "pending":
    case "in_progress":
    default:
      return "running";
  }
}

interface MapToolDetailContext {
  snapshot: ACPToolSnapshot;
  firstLocation: string | undefined;
  textContent: string | undefined;
  diffContent: ReturnType<typeof extractDiffContent>;
  terminalContent: ReturnType<typeof extractTerminalContent>;
  rawInput: ReturnType<typeof readRecord>;
  rawOutput: ReturnType<typeof readRecord>;
}

function mapToolDetail({ snapshot, terminals, subagents }: ToolSnapshotContext): ToolCallDetail {
  const subAgentDetail = resolveSubAgentToolCallDetail({
    content: snapshot.content,
    fallbackTitle: snapshot.title,
    lookupChild: (childSessionId) => subagents?.getChild(childSessionId),
  });
  if (subAgentDetail) return subAgentDetail;

  const context: MapToolDetailContext = {
    snapshot,
    firstLocation: snapshot.locations?.[0]?.path,
    textContent: extractToolText(snapshot.content),
    diffContent: extractDiffContent(snapshot.content),
    terminalContent: extractTerminalContent(snapshot.content, terminals),
    rawInput: readRecord(snapshot.rawInput),
    rawOutput: readRecord(snapshot.rawOutput),
  };

  switch (snapshot.kind) {
    case "read":
      return buildReadToolDetail(context);
    case "edit":
    case "delete":
      return buildEditToolDetail(context);
    case "search":
      return buildSearchAcpToolDetail(context);
    case "execute":
      return buildShellToolDetail(context);
    case "fetch":
      return buildFetchToolDetail(context);
    case "think":
      return {
        type: "plain_text",
        label: snapshot.title,
        icon: "brain",
        text: context.textContent ?? stringifyUnknown(snapshot.rawOutput),
      };
    case "switch_mode":
      return {
        type: "plain_text",
        label: snapshot.title,
        icon: "sparkles",
        text: context.textContent ?? stringifyUnknown(snapshot.rawInput),
      };
    default:
      return buildDefaultToolDetail(context);
  }
}

function buildReadToolDetail(context: MapToolDetailContext): ToolCallDetail {
  const { snapshot, firstLocation, textContent, rawInput, rawOutput } = context;
  return {
    type: "read",
    filePath: firstLocation ?? readString(rawInput, ["path", "filePath", "file"]) ?? snapshot.title,
    content: textContent ?? readString(rawOutput, ["content", "text"]),
    offset: readNumber(rawInput, ["offset", "line"]),
    limit: readNumber(rawInput, ["limit"]),
  };
}

function buildEditToolDetail(context: MapToolDetailContext): ToolCallDetail {
  const { snapshot, firstLocation, textContent, diffContent, rawInput } = context;
  return {
    type: "edit",
    filePath: firstLocation ?? readString(rawInput, ["path", "filePath", "file"]) ?? snapshot.title,
    oldString: diffContent?.oldText ?? readString(rawInput, ["oldText", "oldString"]),
    newString:
      snapshot.kind === "delete"
        ? ""
        : (diffContent?.newText ?? readString(rawInput, ["newText", "newString"])),
    unifiedDiff: textContent ?? undefined,
  };
}

function buildSearchAcpToolDetail(context: MapToolDetailContext): ToolCallDetail {
  const { snapshot, textContent, rawInput, rawOutput } = context;
  const webAction = readWebSearchAction(rawOutput);
  const webResults = collectWebSearchResults(rawOutput, webAction, snapshot.content);
  return {
    type: "search",
    query:
      readString(rawInput, ["query", "pattern"]) ??
      readString(webAction, ["query"]) ??
      readString(webAction, ["url"]) ??
      snapshot.title,
    toolName: webAction || webResults.length > 0 ? "web_search" : "search",
    content: textContent ?? readString(rawOutput, ["content", "text"]),
    filePaths: snapshot.locations?.map((location) => location.path),
    ...(webResults.length > 0 ? { webResults } : {}),
  };
}

const WEB_SEARCH_ACTION_TYPES = new Set(["search", "open_page", "find_in_page"]);

/** The OpenAI Responses `web_search_call.action` some ACP agents (Grok) report as `rawOutput.action`. */
function readWebSearchAction(
  rawOutput: Record<string, unknown> | null,
): Record<string, unknown> | null {
  const action = readRecord(rawOutput?.action);
  const type = readString(action, ["type"]);
  return action && type && WEB_SEARCH_ACTION_TYPES.has(type) ? action : null;
}

function collectWebSearchResults(
  rawOutput: Record<string, unknown> | null,
  webAction: Record<string, unknown> | null,
  content: ToolCallContent[] | null | undefined,
): Array<{ title: string; url: string }> {
  const results: Array<{ title: string; url: string }> = [];
  const seen = new Set<string>();
  const add = (url: unknown, title: unknown) => {
    if (typeof url !== "string" || !isWebUrl(url) || seen.has(url)) {
      return;
    }
    seen.add(url);
    results.push({ title: typeof title === "string" && title.trim() ? title : url, url });
  };
  for (const list of [webAction?.sources, rawOutput?.sources, rawOutput?.results]) {
    if (!Array.isArray(list)) {
      continue;
    }
    for (const entry of list) {
      const record = readRecord(entry);
      add(record?.url, record?.title);
    }
  }
  for (const item of content ?? []) {
    if (item.type === "content" && item.content.type === "resource_link") {
      add(item.content.uri, item.content.title ?? item.content.name);
    }
  }
  if (readString(webAction, ["type"]) === "open_page") {
    add(webAction?.url, undefined);
  }
  return results;
}

function buildShellToolDetail(context: MapToolDetailContext): ToolCallDetail {
  const { snapshot, textContent, terminalContent, rawInput, rawOutput } = context;
  return {
    type: "shell",
    command:
      terminalContent?.command ??
      buildShellCommand(rawInput) ??
      readString(rawInput, ["command"]) ??
      snapshot.title,
    cwd: terminalContent?.cwd ?? readString(rawInput, ["cwd"]),
    output: terminalContent?.output ?? textContent ?? readString(rawOutput, ["output", "text"]),
    exitCode: terminalContent?.exitCode ?? readNumber(rawOutput, ["exitCode"]),
  };
}

function buildFetchToolDetail(context: MapToolDetailContext): ToolCallDetail {
  const { snapshot, textContent, rawInput, rawOutput } = context;
  return {
    type: "fetch",
    url: readString(rawInput, ["url"]) ?? snapshot.title,
    prompt: readString(rawInput, ["prompt"]),
    result: textContent ?? readString(rawOutput, ["result", "text", "content"]),
    code: readNumber(rawOutput, ["status", "code"]),
  };
}

function buildDefaultToolDetail(context: MapToolDetailContext): ToolCallDetail {
  const { snapshot, textContent, terminalContent } = context;
  if (terminalContent) {
    return {
      type: "shell",
      command: terminalContent.command ?? snapshot.title,
      cwd: terminalContent.cwd,
      output: terminalContent.output,
      exitCode: terminalContent.exitCode,
    };
  }
  if (textContent) {
    return {
      type: "plain_text",
      label: snapshot.title,
      text: textContent,
      icon: "wrench",
    };
  }
  return {
    type: "unknown",
    input: snapshot.rawInput ?? null,
    output: snapshot.rawOutput ?? null,
  };
}

function extractToolText(content: ToolCallContent[] | null | undefined): string | undefined {
  if (!content) {
    return undefined;
  }
  const parts: string[] = [];
  for (const item of content) {
    if (item.type === "content") {
      if (isAcpToolImageContentBlock(item.content)) {
        continue;
      }
      const text = contentBlockToText(item.content);
      if (text) {
        parts.push(text);
      }
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function extractDiffContent(
  content: ToolCallContent[] | null | undefined,
): { oldText?: string | null; newText: string } | null {
  const diff = content?.find(
    (item): item is Extract<ToolCallContent, { type: "diff" }> => item.type === "diff",
  );
  return diff ? { oldText: diff.oldText ?? undefined, newText: diff.newText } : null;
}

function extractTerminalContent(
  content: ToolCallContent[] | null | undefined,
  terminals: Map<string, TerminalEntry>,
):
  | {
      command?: string;
      cwd?: string;
      output?: string;
      exitCode?: number | null;
    }
  | undefined {
  const terminal = content?.find(
    (item): item is Extract<ToolCallContent, { type: "terminal" }> => item.type === "terminal",
  );
  if (!terminal) {
    return undefined;
  }
  const entry = terminals.get(terminal.terminalId);
  if (!entry) {
    return undefined;
  }
  return {
    output: entry.output,
    exitCode: entry.exit?.exitCode ?? null,
  };
}

interface PermissionRequestInput {
  provider: string;
  requestId: string;
  params: RequestPermissionRequest;
  snapshot: ACPToolSnapshot;
  child?: AcpSubagentRecord;
}

function mapPermissionRequest({
  provider,
  requestId,
  params,
  snapshot,
  child,
}: PermissionRequestInput): AgentPermissionRequest {
  const kind: AgentPermissionRequestKind = snapshot.kind === "switch_mode" ? "mode" : "tool";
  const chooserText = isACPChooserRequest(params.options)
    ? extractToolText(params.toolCall.content)
    : undefined;
  const baseTitle = params.toolCall.title ?? snapshot.title;
  let title = baseTitle;
  let description: string | undefined;
  if (child) {
    title = `${child.displayLabel}: ${baseTitle}`;
    description = child.displayLabel;
    if (child.description) {
      description = `${child.displayLabel} (${child.description})`;
    }
  }
  return {
    id: requestId,
    provider,
    name: snapshot.kind ?? snapshot.title,
    ...(snapshot.mcp ? { mcp: snapshot.mcp } : {}),
    kind,
    title,
    ...(description ? { description } : {}),
    detail: chooserText
      ? {
          type: "plain_text",
          label: title,
          text: chooserText,
          icon: "wrench",
        }
      : mapToolDetail({ snapshot, terminals: new Map() }),
    actions: params.options.map((option) => ({
      id: option.optionId,
      label: option.name,
      behavior: option.kind.startsWith("allow") ? "allow" : "deny",
    })),
    metadata: {
      toolCallId: params.toolCall.toolCallId,
      rawRequest: params,
      options: params.options,
      ...(child
        ? {
            childSessionId: child.nativeSessionId,
            childTitle: child.displayLabel,
          }
        : {}),
    },
  };
}

function selectPermissionOption(
  options: PermissionOption[],
  response: AgentPermissionResponse,
): PermissionOption | null {
  if (response.selectedActionId !== undefined) {
    const selectedOption = options.find((option) => option.optionId === response.selectedActionId);
    if (!selectedOption) return null;
    const selectedBehavior = selectedOption.kind.startsWith("allow") ? "allow" : "deny";
    return selectedBehavior === response.behavior ? selectedOption : null;
  }

  const order =
    response.behavior === "allow"
      ? ["allow_once", "allow_always"]
      : ["reject_once", "reject_always"];
  for (const kind of order) {
    const match = options.find((option) => option.kind === kind);
    if (match) {
      return match;
    }
  }
  return null;
}

function isACPChooserRequest(options: PermissionOption[]): boolean {
  const allowKinds = new Set<PermissionOption["kind"]>();
  for (const option of options) {
    if (!option.kind.startsWith("allow")) {
      continue;
    }
    if (allowKinds.has(option.kind)) {
      return true;
    }
    allowKinds.add(option.kind);
  }
  return false;
}

function appendTerminalOutput(entry: TerminalEntry, chunk: string): void {
  entry.output += chunk;
  const limit = entry.outputByteLimit;
  if (!limit) {
    return;
  }
  const output = Buffer.from(entry.output, "utf8");
  if (output.length <= limit) {
    return;
  }
  let start = output.length - limit;
  while (start < output.length && (output[start] & 0xc0) === 0x80) {
    start += 1;
  }
  entry.output = output.subarray(start).toString("utf8");
  entry.truncated = true;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function readString(record: Record<string, unknown> | null, keys: string[]): string | undefined {
  if (!record) {
    return undefined;
  }
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }
  return undefined;
}

function readNumber(record: Record<string, unknown> | null, keys: string[]): number | undefined {
  if (!record) {
    return undefined;
  }
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

function buildShellCommand(record: Record<string, unknown> | null): string | undefined {
  if (!record) {
    return undefined;
  }
  const command = readString(record, ["command"]);
  const args = Array.isArray(record["args"])
    ? record["args"].filter((value): value is string => typeof value === "string")
    : [];
  if (!command) {
    return undefined;
  }
  return args.length > 0 ? `${command} ${args.join(" ")}` : command;
}

function readErrorMessage(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  const record = readRecord(value);
  return readString(record, ["message", "error"]) ?? "Tool call failed";
}

function stringifyUnknown(value: unknown): string | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return typeof value === "bigint" ? String(value) : "[unserializable]";
  }
}

function coerceSessionConfigMetadata(
  metadata: AgentMetadata | undefined,
): Partial<AgentSessionConfig> {
  if (!metadata || typeof metadata !== "object") {
    return {};
  }
  return metadata as Partial<AgentSessionConfig>;
}

async function settlesWithin(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

async function terminateChildProcess(
  { child, ownsProcessGroup }: Pick<ACPProbeProcess, "child" | "ownsProcessGroup">,
  timeoutMs: number,
  terminate: ProcessTerminator,
): Promise<void> {
  try {
    await terminate(child, {
      gracefulTimeoutMs: timeoutMs,
      forceTimeoutMs: timeoutMs,
      ownsProcessGroup,
    });
  } finally {
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }
}

import { failedToolDetail } from "../tool-call-mapper-utils.js";
import { mapCustomMessageToToolCall } from "../custom-message.js";
import {
  formatProviderRetryMessage,
  StreamRetryTracker,
  type StreamRetryTerminalOutcome,
} from "../stream-retry-status.js";
import {
  MessageContentStream,
  type AssistantMessageContentChunk,
} from "../message-content-stream.js";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve as resolvePath } from "node:path";
import type { Logger } from "pino";
import stripAnsi from "strip-ansi";
import { z } from "zod";

import {
  type AgentCapabilityFlags,
  type AgentClient,
  type AgentDraftControls,
  type AgentLaunchContext,
  type AgentMetadata,
  type AgentMode,
  type AgentModelDefinition,
  type McpServerConfig,
  type AgentPermissionRequest,
  type AgentPermissionResponse,
  type AgentProviderNotice,
  type AgentClientInstallation,
  type AgentPersistenceHandle,
  type AgentPromptInput,
  type AgentProvider,
  type AgentResumePurpose,
  resolveResumeSessionConfig,
  type AgentResumeSessionOptions,
  type AgentRunOptions,
  type AgentRunResult,
  type AgentRuntimeInfo,
  type AgentSelectOption,
  type AgentSession,
  type AgentSessionConfig,
  type AgentSlashCommand,
  type AgentSlashCommandKind,
  type AgentStreamEvent,
  type AgentTimelineItem,
  type FetchCatalogOptions,
  type SteerActiveTurnOptions,
  type SteerResult,
  type ImportableProviderSession,
  type ImportProviderSessionContext,
  type ImportProviderSessionInput,
  type ListImportableSessionsOptions,
  type ProviderCatalog,
  type ProviderRefreshContext,
  type ConversationRewindCut,
  RewindNotAppliedError,
} from "../../agent-sdk-types.js";
import { importSessionFromPersistence } from "../../provider-session-import.js";
import { StaleProviderSessionError } from "../../stale-provider-session-error.js";
import { createCliInstallation } from "../cli-installation.js";
import {
  compareWithLatestRelease,
  fetchReleaseField,
  type LatestReleaseLookup,
} from "../release-check.js";
import { updatedForNewAgents } from "../update-command.js";
import { runProviderRefreshActivity } from "../../provider-refresh-deadline.js";
import { runProviderTurn } from "../provider-runner.js";
import {
  checkProviderLaunchAvailable,
  resolveProviderLaunch,
  type ProviderRuntimeSettings,
  type ResolvedProviderLaunch,
} from "../../provider-launch-config.js";
import { hasImagePathsAttachment, renderPromptAttachmentAsText } from "../../prompt-attachments.js";
import { composeAgentSystemPrompt } from "../../system-prompt.js";
import {
  buildBinaryDiagnosticRows,
  buildCommandResolutionDiagnosticRows,
  formatProviderDiagnostic,
  formatProviderDiagnosticError,
  toDiagnosticErrorMessage,
} from "../diagnostic-utils.js";
import {
  getUserMessageText,
  streamPiHistory,
  type PiCapturedUserMessageEntry,
} from "./history-mapper.js";
import {
  materializeProviderImage,
  renderProviderImageOutputAsAssistantMarkdown,
  type ProviderImageOutput,
} from "../provider-image-output.js";
import { PiCliRuntime } from "./cli-runtime.js";
import {
  createPiExtensionHost,
  piExtensionRuntimeBridge,
  type PiExtensionEventOutput,
} from "./extensions/index.js";
import {
  isRecord,
  optionalString,
  QUESTION_RESPONSE_HEADER,
  resolveAllowedExtensionUiAnswer,
} from "./extension-ui-answer.js";
import { resolveResumeProcessCwd } from "../resume-process-cwd.js";
import {
  formatResumeModelId as modelToId,
  parseResumeModelReference,
  reconcileResumedModel,
} from "../resume-model.js";
import { revertPiConversation } from "./rewind.js";
import {
  copyPiSessionFileWithCwd,
  listPiImportableSessions,
  readPiImportSessionConfig,
} from "./session-descriptor.js";
import { modelDisplayLabel } from "../model-label.js";
import type { PiRuntime, PiRuntimeSession, PiStartSessionInput } from "./runtime.js";
import type {
  PiAgentSessionEvent,
  PiAgentMessage,
  PiImageContent,
  PiModel,
  PiPromptAck,
  PiRpcSlashCommand,
  PiRuntimeEvent,
  PiSessionState,
  PiThinkingLevel,
} from "./rpc-types.js";
import { PiUsagePoller, type PiUsagePollScheduler } from "./usage-poller.js";
import { PiFirstTokenTimer, piReplyStep, piSessionMetrics } from "./metrics.js";
import { type MeasuredStep, measuredTurnMetrics, TurnMeter } from "../turn-metrics.js";
import {
  renderPiPaseoToolsExtensionBridge,
  startPiPaseoToolBridge,
  type PiPaseoToolExtensionConfig,
} from "./host-tools.js";
import type { PaseoToolCatalog } from "../../tools/types.js";
import { createSessionMetricsReporter } from "../metrics.js";
import {
  extractTextFromToolResult,
  mapToolDetail,
  parseToolArgs,
  parseToolResult,
  resolvePiToolMcpIdentity,
  splitPiToolResultImages,
  type PiToolResult,
  type PiTrackedToolCall,
} from "./tool-call-mapper.js";

const PI_PROVIDER = "pi";
const PI_PROJECT_TRUST_ARGS = ["--approve"];
const DEFAULT_PI_THINKING_LEVEL: PiThinkingLevel = "medium";
const PI_BINARY_COMMAND = process.env.PI_COMMAND ?? process.env.PI_ACP_PI_COMMAND ?? "pi";
const PASEO_PI_TREE_EXTENSION_COMMAND = "paseo_tree";
const PASEO_PI_CAPTURE_EXTENSION_COMMAND = "paseo_capture_entries";
// Extension commands Paseo registers for its own bridges. They stay callable through
// runtimeSession.prompt(), but are not user-facing slash commands and must not appear in autocomplete.
const PASEO_PI_INTERNAL_EXTENSION_COMMANDS: ReadonlySet<string> = new Set([
  PASEO_PI_TREE_EXTENSION_COMMAND,
  PASEO_PI_CAPTURE_EXTENSION_COMMAND,
]);
const PASEO_PI_REWIND_ENTRY_TYPE = "paseo_rewind";
const PASEO_PI_ENTRY_CAPTURE_MARKER = "PASEO_ENTRY_CAPTURE";
const PASEO_PI_SUBMITTED_USER_ENTRY_MARKER = "PASEO_SUBMITTED_USER_ENTRY";
const PASEO_PI_COMMAND_RESULT_MARKER = "PASEO_COMMAND_RESULT";
const DEFAULT_PI_EXTENSION_RESULT_TIMEOUT_MS = 30_000;
const DEFAULT_PI_RPC_TIMEOUT_MS = 60_000;
const MAX_PI_MCP_ADAPTER_HINTS = 64;
const VOLATILE_PI_SESSION_ENV_KEYS = new Set([
  "PASEO_AGENT_ID",
  "PASEO_AGENT_CWD",
  "PASEO_WORKSPACE_ID",
]);

export const PiProviderOptionsSchema = z
  .object({
    sessionDir: z.string().min(1).optional(),
    rpcTimeoutMs: z.number().int().positive().default(DEFAULT_PI_RPC_TIMEOUT_MS),
    extensionTimeoutMs: z.number().int().positive().default(DEFAULT_PI_EXTENSION_RESULT_TIMEOUT_MS),
  })
  .strict();

const PI_HANDLED_BUILTIN_SLASH_COMMANDS: AgentSlashCommand[] = [
  {
    name: "compact",
    description: "Manually compact the session context",
    argumentHint: "[instructions]",
    kind: "command",
  },
  {
    name: "autocompact",
    description: "Toggle automatic context compaction",
    argumentHint: "[on|off|toggle]",
    kind: "command",
  },
];

function mapPiCommandKind(source: PiRpcSlashCommand["source"]): AgentSlashCommandKind {
  if (source === "skill") {
    return "skill";
  }
  return "command";
}

function isPaseoInternalExtensionCommand(command: PiRpcSlashCommand): boolean {
  return command.source === "extension" && PASEO_PI_INTERNAL_EXTENSION_COMMANDS.has(command.name);
}

function mapPiSlashCommands(
  commands: readonly PiRpcSlashCommand[],
  handledCommands: readonly AgentSlashCommand[] = PI_HANDLED_BUILTIN_SLASH_COMMANDS,
): AgentSlashCommand[] {
  const mappedCommands = new Map<string, AgentSlashCommand>(
    handledCommands.map((command) => [command.name, { ...command }]),
  );
  for (const command of commands) {
    if (isPaseoInternalExtensionCommand(command)) {
      continue;
    }
    const knownCommand = mappedCommands.get(command.name);
    mappedCommands.set(command.name, {
      name: command.name,
      description: command.description ?? command.source,
      argumentHint: knownCommand?.argumentHint ?? "",
      kind: mapPiCommandKind(command.source),
    });
  }
  return [...mappedCommands.values()];
}

const PI_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsSessionListing: true,
  supportsDynamicModes: true,
  supportsMcpServers: false,
  supportsNativePaseoTools: true,
  supportsAppendSystemPrompt: true,
  supportsReasoningStream: true,
  supportsToolInvocations: true,
  supportsRewindConversation: true,
  supportsRewindFiles: false,
  supportsRewindBoth: false,
};

const PI_THINKING_OPTIONS: ReadonlyArray<{
  id: PiThinkingLevel;
  label: string;
  description: string;
}> = [
  { id: "off", label: "Off", description: "No extra reasoning" },
  { id: "minimal", label: "Minimal", description: "Light reasoning" },
  { id: "low", label: "Low", description: "Faster reasoning" },
  { id: "medium", label: "Medium", description: "Balanced reasoning" },
  { id: "high", label: "High", description: "Deeper reasoning" },
  { id: "xhigh", label: "XHigh", description: "Very deep reasoning" },
  { id: "max", label: "Max", description: "Extreme reasoning" },
] as const;

export interface PiRpcAgentClientOptions {
  logger: Logger;
  runtimeSettings?: ProviderRuntimeSettings;
  runtime?: PiRuntime;
  usagePollScheduler?: PiUsagePollScheduler;
  lookupLatestRelease?: LatestReleaseLookup;
}

const PI_INSTALL_URL = "https://pi.dev/docs/latest/quickstart";

/** The release `pi update` installs, from the endpoint Pi's own version check reads. */
const lookupLatestPiRelease: LatestReleaseLookup = ({ signal }) =>
  fetchReleaseField({ url: "https://pi.dev/api/latest-version", field: "version", signal });

interface PiPromptPayload {
  text: string;
  images?: PiImageContent[];
}

interface PiPersistenceMetadata {
  cwd?: string;
  model?: string;
  thinkingOptionId?: string;
  modeId?: string;
  systemPrompt?: string;
}

function capabilitiesForClient(): AgentCapabilityFlags {
  return withPiCapabilities(false);
}

function capabilitiesForSession(hasMcpConfig: boolean): AgentCapabilityFlags {
  return withPiCapabilities(hasMcpConfig);
}

interface StartTurnResult {
  turnId: string;
}

interface PiPendingSteerSubmission {
  text: string;
  clientMessageId: string | null;
}

// COMPAT(piSteerFallback): added in v0.5.0, remove after 2027-03-01 once the pi floor
// supports the steer RPC. Older binaries answer with "Unknown command: steer".
function isPiDefinitiveSteerRejection(error: unknown): boolean {
  return toDiagnosticErrorMessage(error) === "Unknown command: steer";
}

function isPiMissingClearQueueRpc(error: unknown): boolean {
  return toDiagnosticErrorMessage(error) === "Unknown command: clear_queue";
}

type PiSessionCleanup = () => void | Promise<void>;

interface PiRpcAgentSessionOptions {
  runtimeSession: PiRuntimeSession;
  config: AgentSessionConfig;
  initialState: PiSessionState;
  capabilities: AgentCapabilityFlags;
  currentModeId?: string | null;
  persistedSessionFile?: string;
  paseoToolNames?: ReadonlySet<string>;
  cleanup?: PiSessionCleanup;
  closeAfterHistory?: boolean;
  extensionTimeoutMs?: number;
  logger: Logger;
  usagePollScheduler?: PiUsagePollScheduler;
}

interface PiMcpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

interface PiStartedMcpSession {
  runtimeSession: PiRuntimeSession;
  initialState: PiSessionState;
  supportsMcpServers: boolean;
  paseoToolNames?: ReadonlySet<string>;
  cleanup: PiSessionCleanup | undefined;
}

interface PiPaseoExtensionOptions {
  systemPrompt?: string;
  mcpServers?: Record<string, PiMcpServerConfig>;
  paseoTools?: PiPaseoToolExtensionConfig;
}

interface PiTempFile {
  path: string;
  cleanup: () => void;
}

interface PiCapturedEntry extends PiCapturedUserMessageEntry {
  parentId: string | null;
}

interface PendingExtensionResult {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface ExtensionUiMappingOptions {
  provider?: AgentProvider;
  label?: string;
}

interface PiSlashCommandInvocation {
  commandName: string;
  args?: string;
}

type AutoCompactMode = boolean | "toggle" | "unknown";

function isPiThinkingLevel(value: string | null | undefined): value is PiThinkingLevel {
  return (
    value === "off" ||
    value === "minimal" ||
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "xhigh" ||
    value === "max"
  );
}

function normalizePiThinkingOption(value: string | null | undefined): PiThinkingLevel | null {
  if (!value) {
    return null;
  }
  return isPiThinkingLevel(value) ? value : null;
}

function parseAutoCompactMode(value: string | undefined): AutoCompactMode {
  const mode = (value ?? "toggle").trim().toLowerCase();
  if (mode === "on" || mode === "true" || mode === "enable" || mode === "enabled") {
    return true;
  }
  if (mode === "off" || mode === "false" || mode === "disable" || mode === "disabled") {
    return false;
  }
  if (mode === "toggle") {
    return "toggle";
  }
  return "unknown";
}

// An image sent to a text-only model is persisted in history and rejected, so callers emit a file hint instead.
function piModelSupportsImageInput(model: PiModel | null | undefined): boolean {
  return model?.input?.includes("image") === true;
}

async function renderTextOnlyImageHint(image: { data: string; mimeType: string }): Promise<string> {
  try {
    const materialized = await materializeProviderImage({
      data: image.data,
      mimeType: image.mimeType,
    });
    return `[Image available at: ${materialized.path}]`;
  } catch (error) {
    return `[Image attachment omitted: failed to write local file (${toDiagnosticErrorMessage(error)})]`;
  }
}

async function convertPromptInput(
  prompt: AgentPromptInput,
  options: { model: PiModel | null | undefined },
): Promise<PiPromptPayload> {
  if (typeof prompt === "string") {
    return { text: prompt };
  }

  const textParts: string[] = [];
  const images: PiImageContent[] = [];
  const forwardImages = piModelSupportsImageInput(options.model);
  const omitTextOnlyImageHints = !forwardImages && hasImagePathsAttachment(prompt);

  for (const block of prompt) {
    if (block.type === "text") {
      textParts.push(block.text);
      continue;
    }

    if (block.type === "image") {
      if (forwardImages) {
        images.push({
          type: "image",
          data: block.data,
          mimeType: block.mimeType,
        });
      } else if (!omitTextOnlyImageHints) {
        textParts.push(await renderTextOnlyImageHint(block));
      }
      continue;
    }

    textParts.push(renderPromptAttachmentAsText(block));
  }

  const payload: PiPromptPayload = {
    text: textParts.join("\n\n"),
  };
  if (images.length > 0) {
    payload.images = images;
  }
  return payload;
}

function parsePersistenceMetadata(metadata: AgentMetadata | undefined): PiPersistenceMetadata {
  if (!metadata) {
    return {};
  }
  return {
    ...(typeof metadata.cwd === "string" ? { cwd: metadata.cwd } : {}),
    ...(typeof metadata.model === "string" ? { model: metadata.model } : {}),
    ...(typeof metadata.thinkingOptionId === "string"
      ? { thinkingOptionId: metadata.thinkingOptionId }
      : {}),
    ...(typeof metadata.modeId === "string" ? { modeId: metadata.modeId } : {}),
    ...(typeof metadata.systemPrompt === "string" ? { systemPrompt: metadata.systemPrompt } : {}),
  };
}

function resolvePiProjectTrustArgs(
  launchContext: AgentLaunchContext | undefined,
  config: AgentSessionConfig,
): string[] | undefined {
  return launchContext?.approveProjectResources && config.internal !== true
    ? PI_PROJECT_TRUST_ARGS
    : undefined;
}

function buildResumeStartInput(input: {
  resumeConfig: AgentSessionConfig;
  processCwd: string;
  sessionFile: string;
  launchContext: AgentLaunchContext | undefined;
  mcpConfigFile: PiTempFile | null;
  paseoExtension: PiTempFile | null;
  authoritativeConfig?: boolean;
}): PiStartSessionInput {
  return {
    cwd: input.processCwd,
    env: input.launchContext?.env,
    wrap: input.launchContext?.wrap,
    session: input.sessionFile,
    thinkingOptionId:
      normalizePiThinkingOption(input.resumeConfig.thinkingOptionId) ??
      (input.authoritativeConfig ? DEFAULT_PI_THINKING_LEVEL : undefined),
    mcpConfigPath: input.mcpConfigFile?.path,
    extensionPaths: input.paseoExtension ? [input.paseoExtension.path] : undefined,
    extraArgs: resolvePiProjectTrustArgs(input.launchContext, input.resumeConfig),
  };
}

function toPiMcpConfig(config: McpServerConfig): PiMcpServerConfig {
  if (config.type === "stdio") {
    return {
      command: config.command,
      ...(config.args ? { args: config.args } : {}),
      ...(config.env ? { env: config.env } : {}),
    };
  }

  return {
    url: config.url,
    ...(config.headers ? { headers: config.headers } : {}),
  };
}

function toPiMcpAdapterConfig(
  config: McpServerConfig,
): PiMcpServerConfig & { auth?: false; oauth?: false } {
  const piConfig = toPiMcpConfig(config);
  return config.type === "stdio" ? piConfig : { ...piConfig, auth: false, oauth: false };
}

function toPiBuiltinMcpServers(
  servers: Record<string, McpServerConfig>,
): Record<string, PiMcpServerConfig> {
  const piServers: Record<string, PiMcpServerConfig> = {};
  for (const [name, config] of Object.entries(servers)) {
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      throw new Error(
        `Pi's built-in MCP cannot register server "${name}": names may only contain letters, digits, "_", and "-".`,
      );
    }
    if (config.type === "sse") {
      throw new Error(
        `Pi's built-in MCP cannot register SSE server "${name}": use streamable HTTP or load pi-mcp-adapter.`,
      );
    }
    piServers[name] = toPiMcpConfig(config);
  }
  return piServers;
}

function preparePiBuiltinMcpServers(servers: Record<string, McpServerConfig>): {
  servers: Record<string, PiMcpServerConfig> | undefined;
  error: unknown;
} {
  try {
    return { servers: toPiBuiltinMcpServers(servers), error: null };
  } catch (error) {
    return { servers: undefined, error };
  }
}

function normalizePiLaunchEnvEntries(
  env: Record<string, string> | undefined,
): Array<[string, string]> {
  if (!env) {
    return [];
  }
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || VOLATILE_PI_SESSION_ENV_KEYS.has(key)) {
      continue;
    }
    entries.push([key, value]);
  }
  entries.sort(([a], [b]) => {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  });
  return entries;
}

function buildPiMcpAdapterHintKey(input: {
  cwd: string;
  env: Record<string, string> | undefined;
  wrap: readonly [string, ...string[]] | undefined;
  approveProjectResources: boolean;
}): string {
  return JSON.stringify([
    resolvePath(input.cwd),
    normalizePiLaunchEnvEntries(input.env),
    input.wrap ?? null,
    input.approveProjectResources,
  ]);
}

function isPiUnknownMcpConfigError(error: unknown): boolean {
  return /Unknown option:\s*--mcp-config/i.test(toDiagnosticErrorMessage(error));
}

function resolvePiAgentDir(env: Record<string, string> | undefined): string {
  const configured = env?.PI_CODING_AGENT_DIR?.trim() || process.env.PI_CODING_AGENT_DIR?.trim();
  if (!configured) {
    return join(homedir(), ".pi", "agent");
  }
  if (configured === "~") {
    return homedir();
  }
  if (configured.startsWith("~/")) {
    return resolvePath(homedir(), configured.slice(2));
  }
  return resolvePath(configured);
}

function readPiGlobalMcpConfig(env: Record<string, string> | undefined): Record<string, unknown> {
  const globalConfigPath = join(resolvePiAgentDir(env), "mcp.json");
  if (!existsSync(globalConfigPath)) {
    return {};
  }

  let globalConfig: unknown;
  try {
    globalConfig = JSON.parse(readFileSync(globalConfigPath, "utf8")) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`Failed to parse Pi MCP config: ${globalConfigPath}`, { cause: error });
    }
    throw error;
  }
  if (!isRecord(globalConfig)) {
    throw new Error(`Pi MCP config must contain a JSON object: ${globalConfigPath}`);
  }
  return globalConfig;
}

function createPiMcpConfigFile(
  servers: Record<string, McpServerConfig>,
  options?: {
    piGlobalConfigEnv?: Record<string, string>;
  },
): PiTempFile {
  const globalConfig = options?.piGlobalConfigEnv
    ? readPiGlobalMcpConfig(options.piGlobalConfigEnv)
    : {};
  let configuredServers: Record<string, unknown> = {};
  if (isRecord(globalConfig.mcpServers)) {
    configuredServers = globalConfig.mcpServers;
  } else if (isRecord(globalConfig["mcp-servers"])) {
    configuredServers = globalConfig["mcp-servers"];
  }
  const mcpServers: Record<string, unknown> = { ...configuredServers };
  for (const [name, serverConfig] of Object.entries(servers)) {
    mcpServers[name] = toPiMcpAdapterConfig(serverConfig);
  }

  const dir = mkdtempSync(join(tmpdir(), "paseo-pi-mcp-"));
  const filePath = join(dir, "mcp.json");
  const mergedConfig: Record<string, unknown> = { ...globalConfig, mcpServers };
  delete mergedConfig["mcp-servers"];
  writeFileSync(filePath, `${JSON.stringify(mergedConfig, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return {
    path: filePath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function createPiSessionCopy(sessionFile: string, cwd: string): Promise<PiTempFile> {
  const dir = mkdtempSync(join(tmpdir(), "paseo-pi-session-"));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  const filePath = join(dir, basename(sessionFile));
  try {
    await copyPiSessionFileWithCwd({ sourceFile: sessionFile, targetFile: filePath, cwd });
  } catch (error) {
    cleanup();
    throw error;
  }
  return { path: filePath, cleanup };
}

function createPiPaseoExtensionFile({
  systemPrompt,
  mcpServers = {},
  paseoTools,
}: PiPaseoExtensionOptions): PiTempFile {
  const dir = mkdtempSync(join(tmpdir(), "paseo-pi-extension-"));
  const filePath = join(dir, "paseo-integration.mjs");
  writeFileSync(
    filePath,
    `
	function decodePayload(encoded) {
	  return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
	}

	function readTextContent(content) {
	  if (typeof content === "string") {
	    return content;
	  }
	  if (!Array.isArray(content)) {
	    return "";
	  }
	  return content
	    .filter((part) => part && part.type === "text" && typeof part.text === "string")
	    .map((part) => part.text)
	    .join("\\n\\n");
	}

	function toCapturedUserEntries(entries) {
	  return entries
	    .filter((entry) => entry.type === "message" && entry.message?.role === "user")
	    .map(toCapturedUserEntry);
	}

	function toCapturedUserEntry(entry) {
	  return {
	      id: entry.id,
	      parentId: entry.parentId ?? null,
	      text: readTextContent(entry.message.content),
	    };
	}

	function emitEntryCapture(ctx, reason, requestId) {
	  ctx.ui.notify(
	    "${PASEO_PI_ENTRY_CAPTURE_MARKER} " +
	      JSON.stringify({
	        reason,
	        requestId,
	        // Rewind targets: rows can still show entries that a rewind or compaction left off the branch.
	        treeEntries: toCapturedUserEntries(ctx.sessionManager.getEntries()),
	      }),
	    "info",
	  );
	}

	function emitCommandResult(ctx, requestId, result) {
	  ctx.ui.notify(
	    "${PASEO_PI_COMMAND_RESULT_MARKER} " + JSON.stringify({ requestId, ...result }),
	    result.ok ? "info" : "error",
	  );
	}

	export default function paseoIntegration(pi) {
	  if (typeof pi.registerMcpServer === "function") {
	    for (const [name, config] of Object.entries(${JSON.stringify(mcpServers)})) {
	      pi.registerMcpServer(name, config);
	    }
	  }
	  ${paseoTools ? renderPiPaseoToolsExtensionBridge(paseoTools) : ""}
	  const submittedUserMessages = [];
	  ${piExtensionRuntimeBridge}

	  function emitSubmittedUserEntries(ctx) {
	    const entries = ctx.sessionManager.getEntries();
	    for (let index = 0; index < submittedUserMessages.length; index += 1) {
	      const message = submittedUserMessages[index];
	      // Pi assigns the entry ID after message_end, then persists this same message object.
	      // Reference equality preserves the exact association even when another extension edits it.
	      const entry = entries.find(
	        (candidate) => candidate.type === "message" && candidate.message === message,
	      );
	      if (!entry) {
	        continue;
	      }
	      submittedUserMessages.splice(index, 1);
	      index -= 1;
	      ctx.ui.notify(
	        "${PASEO_PI_SUBMITTED_USER_ENTRY_MARKER} " +
	          JSON.stringify({ entry: toCapturedUserEntry(entry) }),
	        "info",
	      );
	    }
	  }

	  // Never pass --append-system-prompt: it replaces Pi's APPEND_SYSTEM.md discovery.
	  ${
      systemPrompt
        ? `// Returning \`systemPrompt\` makes Pi replace the whole prompt for the run and drop the
	  // sections that extensions after this one write, such as Pi's own mcp_servers section.
	  // Pi releases without \`systemPromptOptions\` only accept the whole prompt back.
	  pi.on("before_agent_start", async (event) => {
	    const append = ${JSON.stringify(systemPrompt)};
	    const sections = event.systemPromptOptions?.sections;
	    if (sections) {
	      sections.paseo_system_prompt = append;
	      return undefined;
	    }
	    return { systemPrompt: event.systemPrompt + "\\n\\n" + append };
	  });`
        : ""
    }

	  pi.on("session_start", async (_event, ctx) => {
	    emitEntryCapture(ctx, "session_start");
	  });

	  pi.on("message_end", async (event) => {
	    if (event.message?.role === "user") {
	      submittedUserMessages.push(event.message);
	    }
	  });

	  pi.on("message_start", async (event, ctx) => {
	    if (event.message?.role === "assistant") {
	      emitSubmittedUserEntries(ctx);
	    }
	  });

	  pi.on("turn_end", async (_event, ctx) => {
	    emitSubmittedUserEntries(ctx);
	    emitEntryCapture(ctx, "turn_end");
	  });

	  pi.registerCommand("${PASEO_PI_CAPTURE_EXTENSION_COMMAND}", {
	    description: "Internal Paseo entry capture bridge",
	    handler: async (args, ctx) => {
	      const payload = decodePayload(args.trim());
	      emitEntryCapture(ctx, "command", payload.requestId);
	    },
	  });

	  pi.registerCommand("${PASEO_PI_TREE_EXTENSION_COMMAND}", {
	    description: "Internal Paseo tree navigation bridge",
	    handler: async (args, ctx) => {
	      const payload = decodePayload(args.trim());
	      try {
	        const result = await ctx.navigateTree(payload.targetId, { summarize: false });
	        // Pi reopens a session at its last entry, so record the rewind on the new branch to keep it.
	        pi.appendEntry("${PASEO_PI_REWIND_ENTRY_TYPE}", { targetId: payload.targetId });
	        emitEntryCapture(ctx, "tree_navigation");
	        emitCommandResult(ctx, payload.requestId, { ok: true, result });
	      } catch (error) {
	        const message = error instanceof Error ? error.message : String(error);
	        emitCommandResult(ctx, payload.requestId, { ok: false, error: message });
	        throw error;
	      }
	    },
	  });
	}
`.trimStart(),
    // MCP server headers and env can carry credentials.
    { encoding: "utf8", mode: 0o600 },
  );
  return {
    path: filePath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function combineCleanup(
  cleanups: Array<PiSessionCleanup | undefined>,
): PiSessionCleanup | undefined {
  const activeCleanups = cleanups.filter((cleanup): cleanup is PiSessionCleanup =>
    Boolean(cleanup),
  );
  if (activeCleanups.length === 0) {
    return undefined;
  }
  return async () => {
    const results = await Promise.allSettled(activeCleanups.map((cleanup) => cleanup()));
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") {
      throw failed.reason;
    }
  };
}

const PI_MCP_ADAPTER_NEEDLE = "pi-mcp-adapter";
const MAX_SOURCE_INFO_SEARCH_DEPTH = 32;

function isJsonOmittedValue(value: unknown): boolean {
  return value === undefined || typeof value === "function" || typeof value === "symbol";
}

function unwrapToJson(value: object): { hasToJson: boolean; result: unknown } {
  const toJson = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJson === "function") {
    return { hasToJson: true, result: toJson.call(value) };
  }
  return { hasToJson: false, result: value };
}

function ensureSeen(owner: object, seen?: WeakSet<object>): WeakSet<object> {
  const nextSeen = seen ?? new WeakSet<object>();
  nextSeen.add(owner);
  return nextSeen;
}

function containsInArray(
  items: unknown[],
  needle: string,
  seen: WeakSet<object> | undefined,
  depth: number,
): boolean {
  let nextSeen = seen;
  for (let i = 0; i < items.length; i += 1) {
    const element = items[i];
    if (typeof element === "string") {
      if (element.includes(needle)) {
        return true;
      }
      continue;
    }
    if (element && typeof element === "object") {
      nextSeen = ensureSeen(items, nextSeen);
      if (containsSubstring(element, needle, nextSeen, depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

function containsInObject(
  record: Record<string, unknown>,
  needle: string,
  seen: WeakSet<object> | undefined,
  depth: number,
): boolean {
  let nextSeen = seen;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) {
      continue;
    }
    let entry = record[key];
    if (isJsonOmittedValue(entry)) {
      continue;
    }
    if (entry !== null && typeof entry === "object") {
      const unwrapped = unwrapToJson(entry);
      if (unwrapped.hasToJson) {
        entry = unwrapped.result;
        if (isJsonOmittedValue(entry)) {
          continue;
        }
      }
    }
    if (key.includes(needle)) {
      return true;
    }
    if (typeof entry === "string") {
      if (entry.includes(needle)) {
        return true;
      }
      continue;
    }
    if (entry && typeof entry === "object") {
      nextSeen = ensureSeen(record, nextSeen);
      if (containsSubstring(entry, needle, nextSeen, depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

function containsSubstring(
  value: unknown,
  needle: string,
  seen?: WeakSet<object>,
  depth = 0,
): boolean {
  if (typeof value === "string") {
    return value.includes(needle);
  }
  if (!value || typeof value !== "object" || depth >= MAX_SOURCE_INFO_SEARCH_DEPTH) {
    return false;
  }
  if (seen?.has(value)) {
    return false;
  }
  const unwrapped = unwrapToJson(value);
  if (unwrapped.hasToJson) {
    return containsSubstring(unwrapped.result, needle, ensureSeen(value, seen), depth + 1);
  }
  if (Array.isArray(value)) {
    return containsInArray(value, needle, seen, depth);
  }
  return containsInObject(value as Record<string, unknown>, needle, seen, depth);
}

function isPiMcpAdapterCommand(command: PiRpcSlashCommand): boolean {
  if (command.source !== "extension" || !/^mcp(?::\d+)?$/.test(command.name)) {
    return false;
  }
  if (!command.sourceInfo) {
    return true;
  }
  return containsSubstring(command.sourceInfo, PI_MCP_ADAPTER_NEEDLE);
}

function isPiBuiltinMcpCommand(command: PiRpcSlashCommand): boolean {
  return (
    command.source === "extension" &&
    command.name === "mcp" &&
    command.sourceInfo?.path === "builtin:mcp"
  );
}

function withPiCapabilities(supportsMcpServers: boolean): AgentCapabilityFlags {
  return {
    ...PI_CAPABILITIES,
    supportsMcpServers,
  };
}

function isPiRequestAbortError(error: unknown): boolean {
  if (error instanceof Error && error.name === "AbortError") {
    return true;
  }

  return /\brequest was aborted\b|\babort(ed)?\b/i.test(toDiagnosticErrorMessage(error));
}

function piAssistantText(message: Extract<PiAgentMessage, { role: "assistant" }>): string | null {
  const text = message.content
    .flatMap((part) => {
      if (part.type === "text") {
        return [part.text];
      }
      if (part.type === "thinking") {
        return [part.thinking];
      }
      return [];
    })
    .join("\n\n")
    .trim();
  return text.length > 0 ? text : null;
}

function formatPiErrorMessage(message: Extract<PiAgentMessage, { role: "assistant" }>): string {
  const headline = message.errorMessage?.trim() || "Pi turn failed";
  const details = [
    message.stopReason ? `stopReason=${message.stopReason}` : null,
    message.provider && message.model ? `model=${message.provider}/${message.model}` : null,
    message.responseModel ? `responseModel=${message.responseModel}` : null,
    message.responseId ? `responseId=${message.responseId}` : null,
  ].filter((detail): detail is string => detail !== null);
  const partialText = piAssistantText(message);
  if (partialText) {
    details.push(`partial=${JSON.stringify(partialText.slice(0, 500))}`);
  }
  return details.length > 0 ? `${headline} (${details.join(", ")})` : headline;
}

function latestPiErrorMessage(messages: PiAgentMessage[]): string | null {
  const latestAssistant = messages.findLast((message) => message.role === "assistant");
  if (!latestAssistant || !latestAssistant.errorMessage?.trim()) {
    return null;
  }
  return formatPiErrorMessage(latestAssistant);
}

function isPiAbortedTerminalResponse(messages: PiAgentMessage[]): boolean {
  const latestAssistant = messages.findLast((message) => message.role === "assistant");
  return latestAssistant?.stopReason?.toLowerCase() === "aborted";
}

function toNotificationLevel(value: unknown): "info" | "warning" | "error" {
  if (value === "info" || value === "warning" || value === "error") {
    return value;
  }
  return "info";
}

function parseExtensionMarkerPayload(
  message: string,
  marker: string,
): Record<string, unknown> | null {
  const prefix = `${marker} `;
  if (!message.startsWith(prefix)) {
    return null;
  }
  try {
    const parsed = JSON.parse(message.slice(prefix.length)) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseCapturedEntries(value: unknown): PiCapturedEntry[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry): PiCapturedEntry[] => {
    if (!isRecord(entry)) {
      return [];
    }
    const id = optionalString(entry.id)?.trim();
    const text = optionalString(entry.text);
    if (!id || text === undefined) {
      return [];
    }
    const parentId = entry.parentId === null ? null : optionalString(entry.parentId)?.trim();
    return [
      {
        id,
        parentId: parentId || null,
        text,
      },
    ];
  });
}

function isOptionalInputPlaceholder(placeholder: string | undefined): boolean {
  return /\boptional\b|\bskip\b/i.test(placeholder ?? "");
}

function getInputQuestionTitle(title: string | undefined, placeholder: string | undefined): string {
  if (!isOptionalInputPlaceholder(placeholder)) {
    return title ?? "Enter a value";
  }
  if (/\bcomment\b/i.test(`${title ?? ""}\n${placeholder ?? ""}`)) {
    return "Optional comment";
  }
  return "Optional response";
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function mapExtensionUiRequestToPermission(
  event: Extract<PiRuntimeEvent, { type: "extension_ui_request" }>,
  options: ExtensionUiMappingOptions = {},
): AgentPermissionRequest | null {
  const provider = options.provider ?? PI_PROVIDER;
  const label = options.label ?? "Pi";
  switch (event.method) {
    case "select": {
      const selectOptions = readStringArray(event.options);
      return buildExtensionUiQuestionPermission(event, {
        provider,
        label,
        question: optionalString(event.title) ?? "Select an option",
        options: selectOptions,
        multiSelect: false,
      });
    }
    case "input": {
      const placeholder = optionalString(event.placeholder);
      const title = optionalString(event.title);
      const allowEmpty = isOptionalInputPlaceholder(placeholder);
      return buildExtensionUiQuestionPermission(event, {
        provider,
        label,
        question: getInputQuestionTitle(title, placeholder),
        options: [],
        multiSelect: false,
        ...(placeholder ? { placeholder } : {}),
        ...(allowEmpty ? { allowEmpty: true, dismissLabel: "Skip" } : {}),
      });
    }
    case "editor":
      return buildExtensionUiQuestionPermission(event, {
        provider,
        label,
        question: optionalString(event.title) ?? "Edit text",
        options: [],
        multiSelect: false,
      });
    case "confirm":
      return buildExtensionUiQuestionPermission(event, {
        provider,
        label,
        question: [optionalString(event.title), optionalString(event.message)]
          .filter(Boolean)
          .join("\n\n"),
        options: ["Yes", "No"],
        multiSelect: false,
      });
    default:
      return null;
  }
}

function isExtensionUiRequestEvent(
  event: PiRuntimeEvent,
): event is Extract<PiRuntimeEvent, { type: "extension_ui_request" }> {
  return event.type === "extension_ui_request" && typeof event.id === "string";
}

const PI_STREAM_RETRY_IDENTITY = {
  name: "pi_retry",
  source: "pi_stream_retry",
  callIdPrefix: "pi-retry",
} as const;

function isProcessExitEvent(
  event: PiRuntimeEvent,
): event is Extract<PiRuntimeEvent, { type: "process_exit" }> {
  return event.type === "process_exit" && typeof event.error === "string";
}

function isPiAgentSessionEvent(event: PiRuntimeEvent): event is PiAgentSessionEvent {
  switch (event.type) {
    case "thinking_level_changed":
      return typeof event.level === "string" && normalizePiThinkingOption(event.level) !== null;
    case "agent_start":
    case "turn_start":
    case "message_start":
    case "message_end":
    case "message_update":
    case "tool_execution_start":
    case "tool_execution_update":
    case "tool_execution_end":
    case "compaction_start":
    case "compaction_end":
    case "agent_end":
    case "agent_settled":
    case "auto_retry_start":
    case "auto_retry_end":
      return true;
    default:
      return false;
  }
}

function buildExtensionUiQuestionPermission(
  event: Extract<PiRuntimeEvent, { type: "extension_ui_request" }>,
  input: {
    provider: AgentProvider;
    label: string;
    question: string;
    options: string[];
    multiSelect: boolean;
    placeholder?: string;
    allowEmpty?: boolean;
    dismissLabel?: string;
  },
): AgentPermissionRequest {
  return {
    id: event.id,
    provider: input.provider,
    name: `${input.label} ${event.method}`,
    kind: "question",
    title: input.question,
    input: {
      questions: [
        {
          question: input.question,
          header: QUESTION_RESPONSE_HEADER,
          options: input.options.map((label) => ({ label })),
          multiSelect: input.multiSelect,
          ...(input.placeholder ? { placeholder: input.placeholder } : {}),
          ...(input.allowEmpty ? { allowEmpty: true } : {}),
          ...(input.dismissLabel ? { dismissLabel: input.dismissLabel } : {}),
        },
      ],
    },
    metadata: {
      extensionUiMethod: event.method,
      answerHeader: QUESTION_RESPONSE_HEADER,
    },
  };
}

function buildExtensionUiResponse(
  request: AgentPermissionRequest,
  response: AgentPermissionResponse,
): { value?: string; confirmed?: boolean; cancelled?: boolean } {
  if (response.behavior === "deny") {
    return { cancelled: true };
  }

  const method = optionalString(request.metadata?.extensionUiMethod);
  const answer = resolveAllowedExtensionUiAnswer(request, response);

  if (method === "confirm") {
    return { confirmed: /^yes$/i.test(answer.trim()) };
  }
  return { value: answer };
}

function resolvePiThinkingConfig(
  model: PiModel,
): Pick<AgentModelDefinition, "thinkingOptions" | "defaultThinkingOptionId"> {
  if (!model.reasoning) {
    return { thinkingOptions: undefined, defaultThinkingOptionId: undefined };
  }

  const supportedOptions = PI_THINKING_OPTIONS.filter((option) => {
    const mapped = model.thinkingLevelMap?.[option.id];
    if (mapped === null) {
      return false;
    }
    if (option.id === "xhigh" || option.id === "max") {
      return mapped !== undefined;
    }
    return true;
  });
  const defaultIndex = PI_THINKING_OPTIONS.findIndex(
    (option) => option.id === DEFAULT_PI_THINKING_LEVEL,
  );
  // Pi clamps upward first, then falls back to the highest remaining lower level.
  const higherDefault = supportedOptions.find(
    (option) => PI_THINKING_OPTIONS.indexOf(option) >= defaultIndex,
  );
  const defaultOption = higherDefault ?? supportedOptions.at(-1);
  const defaultThinkingOptionId = defaultOption?.id ?? "off";
  return {
    thinkingOptions: supportedOptions.map((option) => {
      const mappedOption: AgentSelectOption = {
        id: option.id,
        label: option.label,
        description: option.description,
      };
      if (option.id === defaultThinkingOptionId) {
        mappedOption.isDefault = true;
      }
      return mappedOption;
    }),
    defaultThinkingOptionId,
  };
}

function mapPiModel(model: PiModel, provider: AgentProvider): AgentModelDefinition {
  const { thinkingOptions, defaultThinkingOptionId } = resolvePiThinkingConfig(model);
  return {
    provider,
    id: `${model.provider}/${model.id}`,
    label: modelDisplayLabel(model),
    description: `${model.provider}/${model.id}`,
    metadata: {
      provider: model.provider,
      modelId: model.id,
    },
    thinkingOptions,
    defaultThinkingOptionId,
  };
}

function createRuntime(
  logger: Logger,
  runtimeSettings: ProviderRuntimeSettings | undefined,
  requestTimeoutMs: number,
): PiRuntime {
  return new PiCliRuntime({
    logger,
    runtimeSettings,
    command: [PI_BINARY_COMMAND],
    commandsRpcName: "get_commands",
    requestTimeoutMs,
  });
}

interface ActivePiToolCall {
  callId: string;
  /** The call whose timeline row covers this one: itself, or the outermost call that led to it. */
  rowCallId: string;
  toolCall: PiTrackedToolCall;
}

function isNested(call: ActivePiToolCall): boolean {
  return call.rowCallId !== call.callId;
}

export class PiRpcAgentSession implements AgentSession {
  readonly provider: AgentProvider;
  readonly capabilities: AgentCapabilityFlags;

  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private readonly activeToolCalls = new Map<string, ActivePiToolCall>();
  private readonly pendingExtensionUiRequests = new Map<string, AgentPermissionRequest>();
  private readonly extensionHost: ReturnType<typeof createPiExtensionHost>;
  private activeTurnId: string | null = null;
  private activeClientMessageId: string | null = null;
  private activeAssistantMessageId: string | null = null;
  private readonly activeAssistantContent = new MessageContentStream();
  private readonly streamRetry = new StreamRetryTracker(PI_STREAM_RETRY_IDENTITY);
  private activeTurnStarted = false;
  private activeTurnStartedEmitted = false;
  // A run Pi starts by itself (extension message, process exit notice, answered ask) has no
  // Paseo turn. This id names it, so the manager can steer it like a Paseo turn.
  private autonomousTurnId: string | null = null;
  private pendingSettledMessages: PiAgentMessage[] | null = null;
  private activeNoTurnPromptText: string | null = null;
  private readonly pendingNoTurnOutputs: Array<{ turnId: string; message: string }> = [];
  private activePromptRequestId: string | null = null;
  // Pi answers `prompt` only after extension preflight (input handlers, the compaction check and
  // before_agent_start), and a prompt is sent only after manual compaction ends, so events can
  // arrive for a turn whose prompt is still unanswered.
  private promptPreflight: { turnId: string; sawCustomMessage: boolean } | null = null;
  private readonly pendingPromptResults = new Map<string, boolean>();
  private readonly pendingSteerSubmissions: PiPendingSteerSubmission[] = [];
  currentLeafOverrideId: string | null | undefined;
  private readonly treeUserEntriesById = new Map<string, PiCapturedEntry>();
  private readonly pendingExtensionResults = new Map<string, PendingExtensionResult>();
  private compactionPromise: Promise<void> | null = null;
  private outOfBandCompactionEmit: ((event: AgentStreamEvent) => void) | null = null;
  private outOfBandCompactionStarted = false;
  private outOfBandCompactionCompleted = false;
  private commandCache: AgentSlashCommand[] | null = null;
  private extensionCommandNames = new Set<string>();
  private state: PiSessionState;
  private readonly currentModeId: string | null;
  private readonly logger: Logger;
  private readonly usagePoller: PiUsagePoller;
  private readonly turnMeter = new TurnMeter();
  private readonly firstToken = new PiFirstTokenTimer();
  private lastReply: MeasuredStep | null = null;
  private readonly reportSessionMetrics = createSessionMetricsReporter((metrics) =>
    this.emit({ type: "session_metrics_updated", provider: this.provider, metrics }),
  );
  private closed = false;
  private runtimeExit: "unexpected" | "stopped" | null = null;
  private readonly closeController = new AbortController();
  private readonly pendingExtensionHydrations = new Set<Promise<void>>();
  private pendingOutput: Promise<void> | null = null;
  // Pi publishes the terminal before acknowledging abort. Autonomous runs have no
  // turn ID; retain their errors too until the cancellation request settles.
  private interruptingTurn: { turnId: string | undefined; error: string | null } | null = null;

  private readonly usageSessionKey = randomUUID();

  usageSession() {
    const env = this.runtimeSession.environment;
    if (this.closed) return null;
    return {
      provider: "pi",
      model: modelToId(this.state.model) ?? undefined,
      env,
      sessionKey: this.usageSessionKey,
    };
  }

  constructor(options: PiRpcAgentSessionOptions) {
    this.runtimeSession = options.runtimeSession;
    this.config = options.config;
    this.state = options.initialState;
    this.config.thinkingOptionId = this.state.thinkingLevel;
    this.capabilities = options.capabilities;
    this.provider = PI_PROVIDER;
    this.currentModeId = options.currentModeId ?? null;
    this.persistedSessionFile = options.persistedSessionFile;
    this.paseoToolNames = options.paseoToolNames;
    this.cleanup = options.cleanup;
    this.closeAfterHistory = options.closeAfterHistory ?? false;
    this.extensionTimeoutMs = options.extensionTimeoutMs ?? DEFAULT_PI_EXTENSION_RESULT_TIMEOUT_MS;
    this.logger = options.logger;
    this.extensionHost = createPiExtensionHost(
      this.logger,
      undefined,
      undefined,
      this.mcpServerNames(),
    );
    this.extensionHost.follow((event) => {
      if (!this.closeController.signal.aborted) this.emit(event);
    });
    this.usagePoller = new PiUsagePoller({
      scheduler: options.usagePollScheduler,
      readStats: () => this.runtimeSession.getSessionStats(),
      onUsage: (usage, turnId, stats) => {
        this.emit({
          type: "usage_updated",
          provider: this.provider,
          usage,
          ...(turnId === undefined ? {} : { turnId }),
        });
        this.reportSessionMetrics(piSessionMetrics(stats, this.lastReply));
      },
      onPollError: (error) => {
        this.logger.debug({ err: error }, "Pi context usage poll failed");
      },
    });

    this.runtimeSession.onEvent((event) => {
      this.handleRuntimeEvent(event);
    });
  }

  private readonly runtimeSession: PiRuntimeSession;
  private readonly config: AgentSessionConfig;
  private readonly persistedSessionFile?: string;
  private readonly paseoToolNames?: ReadonlySet<string>;
  private readonly cleanup?: PiSessionCleanup;
  private readonly closeAfterHistory: boolean;
  private readonly extensionTimeoutMs: number;

  get id(): string | null {
    return this.state.sessionId;
  }

  async run(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<AgentRunResult> {
    return runProviderTurn({
      prompt,
      runOptions: options,
      startTurn: (p, o) => this.startTurn(p, o),
      subscribe: (callback) => this.subscribe(callback),
      getSessionId: () => this.state.sessionId,
      reduceFinalText: ({ current, item }) =>
        item.type === "assistant_message" ? `${current}${item.text}` : current,
    });
  }

  async startTurn(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<StartTurnResult> {
    this.requireSessionAfterStop();
    if (this.runtimeExit === "unexpected") {
      throw new Error("Pi process exited. Reload agent before sending another message.");
    }
    if (this.activeTurnId) {
      throw new Error("A Pi turn is already active");
    }

    const turnId = randomUUID();
    this.activeTurnId = turnId;
    this.turnMeter.begin(Date.now());
    this.usagePoller.startTurn();
    this.activeClientMessageId = options?.clientMessageId ?? null;
    this.activeAssistantMessageId = null;
    this.activeAssistantContent.reset();
    this.activeTurnStarted = false;
    this.activeTurnStartedEmitted = false;
    this.autonomousTurnId = null;
    this.pendingSettledMessages = null;
    this.activePromptRequestId = null;
    this.pendingSteerSubmissions.length = 0;
    this.clearNoTurnBuffers();
    // tryHandleOutOfBand decides synchronously, so learn the extension commands before a
    // slash command can arrive mid-turn.
    void this.runtimeSession.getCommands().then(
      (commands) => this.rememberExtensionCommands(commands),
      () => undefined,
    );
    const payload = await convertPromptInput(prompt, { model: this.state.model });
    if (this.closed) throw new Error("Pi session is closed");
    if (this.activeTurnId !== turnId) return { turnId };
    this.activeNoTurnPromptText = payload.text;

    void (async () => {
      try {
        const preflight = { turnId, sawCustomMessage: false };
        this.promptPreflight = preflight;
        let ack: PiPromptAck;
        try {
          if (this.compactionPromise) {
            // Pi RPC rejects prompts until the manual compaction request settles.
            await this.compactionPromise.catch(() => undefined);
            const turnCanceled =
              this.closed ||
              this.activeTurnId !== turnId ||
              this.interruptingTurn?.turnId === turnId;
            if (turnCanceled) {
              return;
            }
          }
          ack = await this.runtimeSession.prompt(payload.text, payload.images);
        } finally {
          if (this.promptPreflight === preflight) this.promptPreflight = null;
        }
        this.activePromptRequestId = ack.requestId ?? null;
        const correlatedResult = ack.requestId
          ? this.pendingPromptResults.get(ack.requestId)
          : undefined;
        if (ack.requestId) {
          this.pendingPromptResults.delete(ack.requestId);
        }
        const agentInvoked = correlatedResult ?? ack.agentInvoked;
        if (agentInvoked === false) {
          await this.completeNoTurnPrompt(turnId);
          return;
        }
        // A custom message or a handled acknowledgment can precede a run started by the extension.
        if (
          agentInvoked === undefined &&
          (preflight.sawCustomMessage ||
            ack.handledByExtension ||
            this.parseSlashCommandInput(payload.text) !== null)
        ) {
          await this.completePromptIfHandledWithoutTurn(turnId);
        }
      } catch (error) {
        if (this.closed || this.activeTurnId !== turnId) {
          return;
        }
        this.flushActiveAssistantContent(turnId);
        this.usagePoller.stopTurn();
        this.activeTurnId = null;
        this.activeClientMessageId = null;
        this.activeTurnStarted = false;
        this.activeTurnStartedEmitted = false;
        this.autonomousTurnId = null;
        this.pendingSettledMessages = null;
        this.activeAssistantMessageId = null;
        this.pendingSteerSubmissions.length = 0;
        this.clearNoTurnBuffers();
        if (isPiRequestAbortError(error)) {
          this.emit({
            type: "turn_canceled",
            provider: this.provider,
            turnId,
            reason: toDiagnosticErrorMessage(error),
          });
          return;
        }
        this.emit({
          type: "turn_failed",
          provider: this.provider,
          turnId,
          error: toDiagnosticErrorMessage(error),
        });
      }
    })();

    return { turnId };
  }

  async steerActiveTurn(
    prompt: AgentPromptInput,
    options: SteerActiveTurnOptions,
  ): Promise<SteerResult> {
    if (this.closed || this.currentTurnIdForEvent() !== options.expectedTurnId) {
      return { status: "unavailable" };
    }
    const payload = await convertPromptInput(prompt, { model: this.state.model });
    if (this.closed || this.currentTurnIdForEvent() !== options.expectedTurnId)
      return { status: "unavailable" };
    // Pi rejects steer RPCs that are extension commands, so slash inputs keep the
    // interrupt-and-replace fallback where they can run directly.
    if (this.parseSlashCommandInput(payload.text)) {
      return { status: "unavailable" };
    }

    try {
      await this.runtimeSession.steer(payload.text, payload.images);
    } catch (error) {
      if (isPiDefinitiveSteerRejection(error)) {
        return { status: "unavailable" };
      }
      throw error;
    }
    // The steer is already queued inside pi; if the turn moved on meanwhile its fate
    // is ambiguous, so surface it instead of replacing the wrong turn.
    if (this.closed || this.currentTurnIdForEvent() !== options.expectedTurnId) {
      return { status: "unavailable" };
    }
    this.pendingSteerSubmissions.push({
      text: payload.text,
      clientMessageId: options.clientMessageId ?? null,
    });
    return { status: "accepted" };
  }

  private takePendingSteerSubmission(text: string): PiPendingSteerSubmission | undefined {
    const index = this.pendingSteerSubmissions.findIndex((submission) => submission.text === text);
    if (index < 0) {
      return undefined;
    }
    const [submission] = this.pendingSteerSubmissions.splice(index, 1);
    return submission;
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  private mcpServerNames(): string[] {
    return Object.keys(this.config.mcpServers ?? {});
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
    try {
      await this.requestEntryCapture("history");
      const history = await this.runtimeSession.getHistory();
      const replay = yield* streamPiHistory(
        this.provider,
        history.messages,
        history.userEntries,
        {
          ...(this.paseoToolNames ? { paseoToolNames: this.paseoToolNames } : {}),
          isAgentRunning: () => this.activeTurnId !== null || this.activeTurnStarted,
        },
        // At most eight 2 MiB child files per replay; later cards retain their summaries.
        createPiExtensionHost(this.logger, undefined, 16 * 1024 * 1024, this.mcpServerNames()),
        this.closeController.signal,
      );
      this.lastReply ??= replay.lastReply;
      const stats = await this.runtimeSession.getSessionStats().catch((error: unknown) => {
        this.logger.debug({ err: error }, "Pi session stats unavailable for history");
        return null;
      });
      if (stats && !this.closeController.signal.aborted) {
        yield {
          type: "session_metrics_updated",
          provider: this.provider,
          metrics: piSessionMetrics(stats, this.lastReply),
        };
      }
    } finally {
      if (this.closeAfterHistory) await this.close();
    }
  }

  async getRuntimeInfo(): Promise<AgentRuntimeInfo> {
    await this.refreshState();
    return {
      provider: this.provider,
      sessionId: this.state.sessionId,
      model: modelToId(this.state.model),
      thinkingOptionId: this.state.thinkingLevel,
      modeId: this.currentModeId,
    };
  }

  async getAvailableModes(): Promise<AgentMode[]> {
    return [];
  }

  async getCurrentMode(): Promise<string | null> {
    return this.currentModeId;
  }

  async setMode(_modeId: string): Promise<void | AgentProviderNotice> {
    throw new Error("Pi does not expose selectable modes");
  }

  getPendingPermissions(): AgentPermissionRequest[] {
    return [...this.pendingExtensionUiRequests.values()];
  }

  async respondToPermission(requestId: string, response: AgentPermissionResponse): Promise<void> {
    const request = this.pendingExtensionUiRequests.get(requestId);
    if (!request) {
      throw new Error(`No pending permission request with id '${requestId}'`);
    }

    this.resolveExtensionUiRequest(request, response, {
      notifyRuntime: true,
      emitResolved: true,
      turnId: this.currentTurnIdForEvent(),
    });
  }

  private isInterruptingCurrentTurn(): boolean {
    return (
      this.interruptingTurn !== null &&
      this.currentTurnIdForEvent() === this.interruptingTurn.turnId
    );
  }

  private registerExtensionUiRequest(request: AgentPermissionRequest): void {
    if (this.closed) {
      return;
    }
    if (this.isInterruptingCurrentTurn()) {
      // Stop is already in flight for this turn; immediately cancel any late dialog
      // (e.g. ctx.ui.editor without an AbortSignal) so session.abort() cannot hang.
      this.resolveExtensionUiRequest(
        request,
        { behavior: "deny", message: "Interrupted" },
        { notifyRuntime: true, emitResolved: false },
      );
      return;
    }
    this.pendingExtensionUiRequests.set(request.id, request);
    this.emit({
      type: "permission_requested",
      provider: this.provider,
      request,
      turnId: this.currentTurnIdForEvent(),
    });
  }

  private resolveExtensionUiRequest(
    request: AgentPermissionRequest,
    response: AgentPermissionResponse,
    options: {
      notifyRuntime: boolean;
      emitResolved: boolean;
      turnId?: string;
    },
  ): void {
    // Validate and map before removing so an invalid allow leaves the dialog answerable.
    const mapped = this.extensionHost.respondToPermission(request, response);
    const replies = options.notifyRuntime
      ? (mapped?.responses ?? [
          { id: request.id, response: buildExtensionUiResponse(request, response) },
        ])
      : [];
    this.pendingExtensionUiRequests.delete(request.id);
    for (const reply of replies) {
      this.runtimeSession.respondToExtensionUiRequest(reply.id, reply.response);
    }
    if (options.emitResolved) {
      this.emit({
        type: "permission_resolved",
        provider: this.provider,
        requestId: request.id,
        resolution: response,
        turnId: options.turnId,
      });
    }
  }

  private cancelPendingExtensionUiRequests(
    message: string,
    options: {
      notifyRuntime: boolean;
      emitResolved: boolean;
      turnId?: string;
      requestIds?: readonly string[];
    },
  ): void {
    const requestIds = options.requestIds ?? Array.from(this.pendingExtensionUiRequests.keys());
    const resolution: AgentPermissionResponse = { behavior: "deny", message };
    for (const requestId of requestIds) {
      const request = this.pendingExtensionUiRequests.get(requestId);
      if (!request) {
        continue;
      }
      this.resolveExtensionUiRequest(request, resolution, options);
    }
  }

  describePersistence(): AgentPersistenceHandle | null {
    return {
      provider: this.provider,
      sessionId: this.state.sessionId,
      nativeHandle: this.persistedSessionFile ?? this.state.sessionFile,
      metadata: {
        cwd: this.config.cwd,
        ...(this.config.model ? { model: this.config.model } : {}),
        ...(this.config.thinkingOptionId ? { thinkingOptionId: this.config.thinkingOptionId } : {}),
        ...(this.currentModeId ? { modeId: this.currentModeId } : {}),
      },
    };
  }

  async interrupt(): Promise<void> {
    const turnId = this.currentTurnIdForEvent();
    const interruption: typeof this.interruptingTurn =
      this.activeTurnId || this.activeTurnStarted ? { turnId, error: null } : null;
    this.interruptingTurn = interruption;
    const canRetire = () =>
      interruption !== null &&
      this.interruptingTurn === interruption &&
      (this.activeTurnId !== null || this.activeTurnStarted) &&
      this.currentTurnIdForEvent() === turnId;
    try {
      try {
        await this.runtimeSession.clearQueue(canRetire);
      } catch (error) {
        // COMPAT(piClearQueueFallback): added in v0.5.0, remove after 2027-03-01 once
        // the pi floor supports clear_queue (added in pi 0.84.4).
        if (!isPiMissingClearQueueRpc(error)) {
          throw error;
        }
      }
      // Snapshot open dialogs before starting abort so a natural turn completion plus
      // fresh autonomous run inside abort() cannot have its new dialogs cancelled.
      const pendingDialogIds =
        this.currentTurnIdForEvent() === turnId &&
        (interruption === null || this.interruptingTurn === interruption)
          ? Array.from(this.pendingExtensionUiRequests.keys())
          : [];
      const abortPromise = this.runtimeSession.abort(canRetire);
      // Send cancellation right after abort so extensions awaiting dialogs without an
      // AbortSignal (such as ctx.ui.editor) unblock session.abort() instead of hanging.
      this.cancelPendingExtensionUiRequests("Interrupted", {
        notifyRuntime: true,
        emitResolved: true,
        turnId,
        requestIds: pendingDialogIds,
      });
      await abortPromise;
    } catch (error) {
      const terminalError = this.interruptingTurn === interruption ? interruption?.error : null;
      if (this.interruptingTurn === interruption) {
        this.interruptingTurn = null;
      }
      if (terminalError) {
        this.cancelPendingExtensionUiRequests(terminalError, {
          notifyRuntime: true,
          emitResolved: true,
          turnId,
        });
        this.flushActiveAssistantContent(turnId);
        this.settleStreamRetry({ status: "failed", error: terminalError }, turnId);
        this.usagePoller.stopTurn();
        this.activeTurnId = null;
        this.activeClientMessageId = null;
        this.activeTurnStarted = false;
        this.activeTurnStartedEmitted = false;
        this.autonomousTurnId = null;
        this.pendingSettledMessages = null;
        this.activeAssistantMessageId = null;
        this.pendingSteerSubmissions.length = 0;
        this.clearNoTurnBuffers();
        this.emit({
          type: "turn_failed",
          provider: this.provider,
          turnId,
          error: terminalError,
        });
      }
      throw error;
    }
    if (
      interruption &&
      this.interruptingTurn === interruption &&
      (this.activeTurnId || this.activeTurnStarted) &&
      this.currentTurnIdForEvent() === turnId
    ) {
      this.cancelPendingExtensionUiRequests("Interrupted", {
        notifyRuntime: true,
        emitResolved: true,
        turnId,
      });
      this.flushActiveAssistantContent(turnId);
      this.settleStreamRetry({ status: "canceled" }, turnId);
      this.usagePoller.stopTurn();
      this.activeTurnId = null;
      this.activeClientMessageId = null;
      this.activeTurnStarted = false;
      this.activeTurnStartedEmitted = false;
      this.autonomousTurnId = null;
      this.pendingSettledMessages = null;
      this.activeAssistantMessageId = null;
      this.pendingSteerSubmissions.length = 0;
      this.clearNoTurnBuffers();
      this.emit({
        type: "turn_canceled",
        provider: this.provider,
        reason: "interrupted",
        turnId,
      });
    }
    if (this.interruptingTurn === interruption) {
      this.interruptingTurn = null;
    }
  }

  async revertConversation(input: { messageId: string }): Promise<ConversationRewindCut> {
    let targetEntry: PiCapturedEntry;
    try {
      if (this.activeTurnId) {
        throw new Error("Cannot rewind the Pi conversation while a turn is active");
      }
      await this.refreshState().catch(() => undefined);
      await this.requestEntryCapture("rewind");
      const entry = this.treeUserEntriesById.get(input.messageId);
      if (!entry) {
        throw new Error(
          `Pi rewind target ${input.messageId} was not found in captured tree entries`,
        );
      }
      targetEntry = entry;
    } catch (error) {
      throw RewindNotAppliedError.from(error);
    }
    // A failed navigation may still have moved the session, so its error is left unknown.
    await revertPiConversation({
      messageId: input.messageId,
      navigator: {
        navigateTree: (treeEntryId) => this.runPiTreeExtensionCommand(treeEntryId),
      },
    });
    this.currentLeafOverrideId = targetEntry.parentId;
    this.activeToolCalls.clear();
    return { kind: "at_target" };
  }

  private async runPiTreeExtensionCommand(targetId: string): Promise<unknown> {
    const requestId = randomUUID();
    const resultPromise = this.waitForExtensionResult(requestId);
    const payload = Buffer.from(JSON.stringify({ targetId, requestId })).toString("base64url");
    await this.runtimeSession.prompt(`/${PASEO_PI_TREE_EXTENSION_COMMAND} ${payload}`);
    return await resultPromise;
  }

  async canStopRuntime(): Promise<boolean> {
    if (
      this.closed ||
      this.activeTurnId ||
      this.pendingExtensionUiRequests.size ||
      this.pendingExtensionResults.size ||
      this.pendingExtensionHydrations.size ||
      this.pendingOutput ||
      this.pendingSteerSubmissions.length ||
      this.pendingNoTurnOutputs.length ||
      this.interruptingTurn
    )
      return false;
    // The Pi process exit was observed: getState() would throw "process is closed" on every
    // idle sweep and the dead runtime would never be collected.
    if (this.runtimeExit !== null) return true;
    const state = await this.runtimeSession.getState();
    return !state.isStreaming && !state.isCompacting && state.pendingMessageCount === 0;
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.closeController.abort();
    this.cancelPendingExtensionUiRequests("Pi session closed", {
      notifyRuntime: false,
      emitResolved: false,
    });
    this.extensionHost.close();
    this.usagePoller.close();
    try {
      await this.runtimeSession.close();
    } finally {
      await Promise.all([this.pendingOutput, ...this.pendingExtensionHydrations]);
      this.rejectAllExtensionResults(new Error("Pi session closed"));
      await this.cleanup?.();
    }
  }

  async listCommands(): Promise<AgentSlashCommand[]> {
    if (this.commandCache) {
      return this.commandCache;
    }
    const commands = await this.runtimeSession.getCommands();
    this.rememberExtensionCommands(commands);
    const mappedCommands = mapPiSlashCommands(commands);
    return mappedCommands;
  }

  private rememberExtensionCommands(commands: PiRpcSlashCommand[]): void {
    this.extensionCommandNames = new Set(
      commands.filter((command) => command.source === "extension").map((command) => command.name),
    );
  }

  tryHandleOutOfBand(
    prompt: AgentPromptInput,
  ): ReturnType<NonNullable<AgentSession["tryHandleOutOfBand"]>> {
    if (typeof prompt !== "string") {
      return null;
    }
    const parsed = this.parseSlashCommandInput(prompt);
    if (!parsed) {
      return null;
    }
    const commandName = parsed.commandName.toLowerCase();
    if (commandName === "compact") {
      return {
        settlesOnReturn: true,
        run: async ({ emit }) => {
          await this.executeCompactCommand(parsed.args, emit);
        },
      };
    }
    if (commandName === "autocompact") {
      return {
        run: async ({ emit }) => {
          await this.executeAutoCompactCommand(parsed.args, emit);
        },
      };
    }
    if (
      (this.activeTurnId || this.autonomousTurnId) &&
      this.extensionCommandNames.has(parsed.commandName)
    ) {
      // Pi runs extension commands as soon as the prompt arrives, even mid-turn, so the turn
      // keeps running. Pi acks only when the command returns; waiting here would hold the
      // foreground lane, and Stop with it, while an interactive command waits for an answer.
      const text = prompt.trim();
      return {
        run: async ({ emit }) => {
          void (async () => {
            try {
              const ack = await this.runtimeSession.prompt(text);
              if (ack.requestId) this.pendingPromptResults.delete(ack.requestId);
            } catch (error) {
              emit({
                type: "timeline",
                provider: this.provider,
                item: {
                  type: "assistant_message",
                  text: `[Error] ${toDiagnosticErrorMessage(error)}`,
                },
              });
            }
          })();
        },
      };
    }
    return null;
  }

  private requireSessionAfterStop(): void {
    if (this.runtimeExit === "stopped") {
      throw new StaleProviderSessionError(this.state.sessionId, "after its process was stopped");
    }
  }

  async setModel(modelId: string | null): Promise<{ model: string | null }> {
    const parsedReference = parseResumeModelReference(modelId);
    if (!parsedReference) {
      return { model: modelToId(this.state.model) };
    }
    if (!parsedReference.provider) {
      throw new Error(`Pi model id must include a provider: ${modelId}`);
    }

    this.requireSessionAfterStop();
    const model = await this.runtimeSession.setModel(parsedReference.provider, parsedReference.id);
    await this.refreshState();
    this.config.model = `${model.provider}/${model.id}`;
    return { model: modelToId(this.state.model) };
  }

  async setThinkingOption(thinkingOptionId: string | null): Promise<void> {
    this.requireSessionAfterStop();
    const thinkingLevel = normalizePiThinkingOption(thinkingOptionId) ?? DEFAULT_PI_THINKING_LEVEL;
    await this.runtimeSession.setThinkingLevel(thinkingLevel);
    await this.refreshState();
  }

  private emit(event: AgentStreamEvent): void {
    if (this.pendingOutput) {
      this.emitAsync(() => Promise.resolve([event]));
      return;
    }
    this.publish(event);
  }

  private publish(event: AgentStreamEvent): void {
    for (const subscriber of this.subscribers) subscriber(event);
  }

  // Keep timeline order while images are materialized, without delaying provider state changes.
  private emitAsync(render: () => Promise<AgentStreamEvent[]>): void {
    const pending = (this.pendingOutput ?? Promise.resolve())
      .then(render)
      .then((events) => {
        if (!this.closed) for (const event of events) this.publish(event);
        return undefined;
      })
      .catch((error) => this.logger.error({ err: error }, "Pi output rendering failed"));
    this.pendingOutput = pending;
    void pending.then(() => {
      if (this.pendingOutput === pending) this.pendingOutput = null;
      return undefined;
    });
  }

  private emitExtensionOutput(output: PiExtensionEventOutput | undefined, turnId?: string): void {
    if (!output || this.closed) return;
    for (const event of output.events) {
      this.emit(event.type === "timeline" ? { ...event, turnId } : event);
    }
    const pending = output.hydration
      .then((events) => {
        if (this.closeController.signal.aborted) return;
        for (const event of events) this.emit(event);
        return undefined;
      })
      .catch((error) => {
        this.logger.warn({ err: error }, "Pi extension hydration failed");
      });
    this.pendingExtensionHydrations.add(pending);
    void pending.then(() => this.pendingExtensionHydrations.delete(pending));
  }

  private currentTurnIdForEvent(): string | undefined {
    return this.activeTurnId ?? this.autonomousTurnId ?? undefined;
  }

  private claimAutonomousTurnId(): void {
    if (!this.activeTurnId && !this.autonomousTurnId) {
      this.autonomousTurnId = `autonomous-${randomUUID()}`;
    }
  }

  private async completeNoTurnPrompt(turnId: string): Promise<void> {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    if (this.activeTurnId !== turnId || this.activeTurnStarted) {
      return;
    }
    this.emitBufferedNoTurnOutputs(turnId);
    this.completeTurn(turnId, []);
  }

  private async completePromptIfHandledWithoutTurn(turnId: string): Promise<void> {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    let runtimeState: PiSessionState;
    try {
      runtimeState = await this.runtimeSession.getState();
    } catch (error) {
      if (this.activeTurnId === turnId && !this.activeTurnStarted) {
        throw error;
      }
      return;
    }
    this.state = runtimeState;

    if (this.activeTurnId !== turnId || this.activeTurnStarted || runtimeState.isStreaming) {
      return;
    }

    this.emitBufferedNoTurnOutputs(turnId);
    this.completeTurn(turnId, []);
  }

  private clearNoTurnBuffers(): void {
    this.activeNoTurnPromptText = null;
    this.activePromptRequestId = null;
    this.pendingNoTurnOutputs.splice(0, this.pendingNoTurnOutputs.length);
  }

  private emitBufferedNoTurnOutputs(turnId: string): void {
    const promptText = this.activeNoTurnPromptText;
    const outputs = this.pendingNoTurnOutputs.filter((output) => output.turnId === turnId);
    this.clearNoTurnBuffers();
    if (promptText) {
      this.emit({
        type: "timeline",
        provider: this.provider,
        turnId,
        item: {
          type: "user_message",
          text: promptText,
          ...(this.activeClientMessageId ? { clientMessageId: this.activeClientMessageId } : {}),
        },
      });
    }
    for (const output of outputs) {
      this.emit({
        type: "timeline",
        provider: this.provider,
        turnId,
        item: {
          type: "assistant_message",
          text: output.message,
        },
      });
    }
  }

  private bufferNoTurnOutput(message: string): void {
    if (!this.activeTurnId || this.activeTurnStarted) {
      return;
    }
    this.pendingNoTurnOutputs.push({ turnId: this.activeTurnId, message });
  }

  private parseSlashCommandInput(text: string): PiSlashCommandInvocation | null {
    const trimmed = text.trim();
    if (!trimmed.startsWith("/") || trimmed.length <= 1) {
      return null;
    }
    const withoutPrefix = trimmed.slice(1);
    const firstWhitespaceIdx = withoutPrefix.search(/\s/);
    const commandName =
      firstWhitespaceIdx === -1 ? withoutPrefix : withoutPrefix.slice(0, firstWhitespaceIdx);
    if (!commandName || commandName.includes("/")) {
      return null;
    }
    const rawArgs =
      firstWhitespaceIdx === -1 ? "" : withoutPrefix.slice(firstWhitespaceIdx + 1).trim();
    return rawArgs.length > 0 ? { commandName, args: rawArgs } : { commandName };
  }

  private async executeCompactCommand(
    customInstructions: string | undefined,
    emit: (event: AgentStreamEvent) => void,
  ): Promise<void> {
    if (this.outOfBandCompactionEmit) {
      throw new Error("A Pi compact command is already running");
    }
    this.outOfBandCompactionEmit = emit;
    this.outOfBandCompactionStarted = false;
    this.outOfBandCompactionCompleted = false;
    try {
      this.compactionPromise = this.runtimeSession.compact(customInstructions);
      await this.compactionPromise;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        this.outOfBandCompactionEmit === emit &&
        this.outOfBandCompactionStarted &&
        !this.outOfBandCompactionCompleted
      ) {
        this.emitCompactionTimeline({
          turnId: undefined,
          item: {
            type: "compaction",
            status: "completed",
            trigger: "manual",
          },
        });
      }
      emit({
        type: "timeline",
        provider: this.provider,
        item: {
          type: "assistant_message",
          text: `[Error] Failed to compact context: ${message}`,
        },
      });
    } finally {
      this.compactionPromise = null;
      if (this.outOfBandCompactionEmit === emit && !this.outOfBandCompactionStarted) {
        this.outOfBandCompactionEmit = null;
        this.outOfBandCompactionStarted = false;
        this.outOfBandCompactionCompleted = false;
      }
    }
  }

  private async executeAutoCompactCommand(
    mode: string | undefined,
    emit: (event: AgentStreamEvent) => void,
  ): Promise<void> {
    let enabled = parseAutoCompactMode(mode);
    if (enabled === "unknown") {
      emit({
        type: "timeline",
        provider: this.provider,
        item: {
          type: "assistant_message",
          text: "[Error] Usage: /autocompact [on|off|toggle]",
        },
      });
      return;
    }
    if (enabled === "toggle") {
      const state = await this.runtimeSession.getState();
      if (typeof state.autoCompactionEnabled !== "boolean") {
        emit({
          type: "timeline",
          provider: this.provider,
          item: {
            type: "assistant_message",
            text: "[Error] Auto-compaction state is unavailable. Use /autocompact on or /autocompact off.",
          },
        });
        return;
      }
      enabled = !state.autoCompactionEnabled;
    }

    try {
      await this.runtimeSession.setAutoCompaction(enabled);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emit({
        type: "timeline",
        provider: this.provider,
        item: {
          type: "assistant_message",
          text: `[Error] Failed to set auto-compaction: ${message}`,
        },
      });
      return;
    }
    this.state = {
      ...this.state,
      autoCompactionEnabled: enabled,
    };
    emit({
      type: "timeline",
      provider: this.provider,
      item: {
        type: "assistant_message",
        text: `Auto-compaction ${enabled ? "enabled" : "disabled"}.`,
      },
    });
  }

  private async requestEntryCapture(reason: string): Promise<void> {
    const requestId = randomUUID();
    const resultPromise = this.waitForExtensionResult(requestId);
    const payload = Buffer.from(JSON.stringify({ requestId, reason })).toString("base64url");
    await this.runtimeSession.prompt(`/${PASEO_PI_CAPTURE_EXTENSION_COMMAND} ${payload}`);
    await resultPromise;
  }

  private waitForExtensionResult(requestId: string): Promise<unknown> {
    const result = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingExtensionResults.delete(requestId);
        reject(new Error(`Pi extension result timed out for request ${requestId}`));
      }, this.extensionTimeoutMs);
      this.pendingExtensionResults.set(requestId, { resolve, reject, timer });
    });
    // The prompt can fail before the caller awaits the extension result.
    void result.catch(() => undefined);
    return result;
  }

  private resolveExtensionResult(requestId: string, result: unknown): void {
    const pending = this.pendingExtensionResults.get(requestId);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this.pendingExtensionResults.delete(requestId);
    pending.resolve(result);
  }

  private rejectExtensionResult(requestId: string, error: Error): void {
    const pending = this.pendingExtensionResults.get(requestId);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this.pendingExtensionResults.delete(requestId);
    pending.reject(error);
  }

  private rejectAllExtensionResults(error: Error): void {
    for (const requestId of this.pendingExtensionResults.keys()) {
      this.rejectExtensionResult(requestId, error);
    }
  }

  private recordCapturedUserEntries(entries: PiCapturedEntry[]): void {
    this.treeUserEntriesById.clear();
    for (const entry of entries) {
      this.treeUserEntriesById.set(entry.id, entry);
    }
  }

  private handleSubmittedUserEntryMarker(message: string): boolean {
    const payload = parseExtensionMarkerPayload(message, PASEO_PI_SUBMITTED_USER_ENTRY_MARKER);
    if (!payload) {
      return false;
    }
    const [entry] = parseCapturedEntries([payload.entry]);
    if (!entry) {
      return true;
    }
    const pendingSteer = this.takePendingSteerSubmission(entry.text);
    const clientMessageId = pendingSteer
      ? pendingSteer.clientMessageId
      : this.activeClientMessageId;
    this.emit({
      type: "timeline",
      provider: this.provider,
      turnId: this.currentTurnIdForEvent(),
      item: {
        type: "user_message",
        text: entry.text,
        messageId: entry.id,
        ...(clientMessageId ? { clientMessageId } : {}),
      },
    });
    return true;
  }

  private handleEntryCaptureMarker(message: string): boolean {
    const payload = parseExtensionMarkerPayload(message, PASEO_PI_ENTRY_CAPTURE_MARKER);
    if (!payload) {
      return false;
    }
    this.recordCapturedUserEntries(parseCapturedEntries(payload.treeEntries));
    if (typeof payload.requestId === "string") {
      this.resolveExtensionResult(payload.requestId, undefined);
    }
    return true;
  }

  private handleCommandResultMarker(message: string): boolean {
    const payload = parseExtensionMarkerPayload(message, PASEO_PI_COMMAND_RESULT_MARKER);
    if (!payload) {
      return false;
    }
    if (typeof payload.requestId !== "string") {
      return true;
    }
    if (payload.ok === true) {
      this.resolveExtensionResult(payload.requestId, payload.result);
      return true;
    }
    const error = typeof payload.error === "string" ? payload.error : "Pi extension command failed";
    this.rejectExtensionResult(payload.requestId, new Error(error));
    return true;
  }

  private handleExtensionUiRequest(
    event: Extract<PiRuntimeEvent, { type: "extension_ui_request" }>,
  ): void {
    const message = optionalString(event.message);
    if (event.method === "notify" && message) {
      const extensionMapping = this.extensionHost.mapRuntimeNotification(message);
      if (extensionMapping) {
        this.emitExtensionOutput(extensionMapping, this.currentTurnIdForEvent());
        return;
      }
      if (
        this.handleSubmittedUserEntryMarker(message) ||
        this.handleEntryCaptureMarker(message) ||
        this.handleCommandResultMarker(message)
      ) {
        return;
      }
      this.emit({
        type: "timeline",
        provider: this.provider,
        item: {
          type: "notification",
          level: toNotificationLevel(event.notifyType),
          message,
        },
      });
      return;
    }

    const mapped = this.extensionHost.mapDialog(event, this.provider);
    if (mapped?.type === "response") {
      this.runtimeSession.respondToExtensionUiRequest(event.id, mapped.response);
      return;
    }
    if (mapped?.type === "deferred") return;
    const request =
      mapped?.type === "permission"
        ? mapped.request
        : mapExtensionUiRequestToPermission(event, { provider: this.provider, label: "Pi" });
    if (!request) {
      return;
    }
    this.registerExtensionUiRequest(request);
  }

  private handleCommandOutput(textValue: unknown): void {
    if (!this.activeTurnId) {
      return;
    }
    const text = stripAnsi(optionalString(textValue) ?? "").trim();
    if (!text) {
      return;
    }
    if (!this.activeTurnStarted) {
      this.bufferNoTurnOutput(text);
      return;
    }
    this.emit({
      type: "timeline",
      provider: this.provider,
      turnId: this.currentTurnIdForEvent(),
      item: { type: "assistant_message", text },
    });
  }

  private handleRuntimeEvent(event: PiRuntimeEvent): void {
    if (isExtensionUiRequestEvent(event)) {
      this.handleExtensionUiRequest(event);
      return;
    }
    if (isProcessExitEvent(event)) {
      this.handleProcessExit(event.error, event.stopTimedOut === true);
      return;
    }
    if (event.type === "command_output") {
      this.handleCommandOutput(event.text);
      return;
    }
    if (event.type === "prompt_result") {
      const requestId = optionalString("id" in event ? event.id : undefined);
      const agentInvoked =
        "agentInvoked" in event && typeof event.agentInvoked === "boolean"
          ? event.agentInvoked
          : undefined;
      if (requestId && agentInvoked !== undefined) {
        if (
          requestId === this.activePromptRequestId &&
          agentInvoked === false &&
          this.activeTurnId
        ) {
          void this.completeNoTurnPrompt(this.activeTurnId);
        } else if (this.activePromptRequestId === null) {
          this.pendingPromptResults.set(requestId, agentInvoked);
        }
      }
      return;
    }
    if (isPiAgentSessionEvent(event)) {
      this.handleSessionEvent(event);
      return;
    }
  }

  private handleProcessExit(error: string, stopped: boolean): void {
    this.runtimeExit = stopped ? "stopped" : "unexpected";
    this.rejectAllExtensionResults(new Error(error));
    this.interruptingTurn = null;
    const turnId = this.currentTurnIdForEvent();
    // Shutdown preserves unfinished work, but a timed-out Stop still cancels it.
    this.cancelPendingExtensionUiRequests(stopped ? "Interrupted" : error, {
      notifyRuntime: false,
      emitResolved: !this.closed || stopped,
      turnId,
    });
    if (!this.activeTurnId && !this.activeTurnStarted) {
      this.activeAssistantContent.reset();
      this.streamRetry.clear();
      return;
    }
    this.flushActiveAssistantContent(turnId);
    this.usagePoller.stopTurn();
    this.activeTurnId = null;
    this.activeClientMessageId = null;
    this.activeAssistantMessageId = null;
    this.activeTurnStarted = false;
    this.activeTurnStartedEmitted = false;
    this.autonomousTurnId = null;
    this.pendingSettledMessages = null;
    this.pendingSteerSubmissions.length = 0;
    this.clearNoTurnBuffers();
    // Shutdown preserves unfinished work, but a timed-out Stop still cancels it.
    if (this.closed && !stopped) {
      this.streamRetry.clear();
      return;
    }
    this.settleStreamRetry(stopped ? { status: "canceled" } : { status: "failed", error }, turnId);
    this.emit(
      stopped
        ? { type: "turn_canceled", provider: this.provider, turnId, reason: "interrupted" }
        : { type: "turn_failed", provider: this.provider, turnId, error },
    );
  }

  private handleSessionEvent(event: PiAgentSessionEvent): void {
    const turnId = this.currentTurnIdForEvent();
    if (event.type === "agent_end" || event.type === "agent_settled") {
      this.handleTurnBoundaryEvent({ event, turnId });
      return;
    }

    switch (event.type) {
      case "thinking_level_changed":
        this.state = { ...this.state, thinkingLevel: event.level };
        this.config.thinkingOptionId = event.level;
        this.emit({
          type: "thinking_option_changed",
          provider: this.provider,
          thinkingOptionId: event.level,
        });
        return;
      case "agent_start":
        this.activeTurnStarted = true;
        this.claimAutonomousTurnId();
        this.clearNoTurnBuffers();
        this.emit({
          type: "thread_started",
          provider: this.provider,
          sessionId: this.state.sessionId,
        });
        return;
      case "turn_start":
        this.firstToken.requestSent(Date.now());
        this.activeTurnStarted = true;
        this.claimAutonomousTurnId();
        this.clearNoTurnBuffers();
        if (this.activeTurnStartedEmitted) {
          return;
        }
        this.activeTurnStartedEmitted = true;
        this.emit({
          type: "turn_started",
          provider: this.provider,
          turnId: this.currentTurnIdForEvent(),
        });
        return;
      case "message_start":
        this.handleMessageStart(event, turnId);
        return;
      case "message_end":
        this.handleMessageEnd(event, turnId);
        return;
      case "message_update":
        this.handleMessageUpdate(event, turnId);
        return;
      case "tool_execution_start":
        this.handleToolExecutionStart(event, turnId);
        return;
      case "tool_execution_update": {
        const call = this.activeToolCalls.get(event.toolCallId);
        if (!call) {
          return;
        }

        const partialResult = parseToolResult(event.partialResult);
        this.emitToolCallEvent(call, "running", partialResult);
        return;
      }
      case "tool_execution_end": {
        this.turnMeter.toolEnded(event.toolCallId, Date.now());
        this.handleToolExecutionEnd(event);
        return;
      }
      case "compaction_start":
        this.emitCompactionTimeline({
          turnId,
          item: {
            type: "compaction",
            status: "loading",
            trigger: event.reason === "manual" ? "manual" : "auto",
          },
        });
        return;
      case "compaction_end":
        this.emitCompactionTimeline({
          turnId,
          item: {
            type: "compaction",
            status: "completed",
            trigger: event.reason === "manual" ? "manual" : "auto",
          },
        });
        return;
      case "auto_retry_start":
        this.handleAutoRetryStart(event, turnId);
        return;
      case "auto_retry_end":
        this.handleAutoRetryEnd(event, turnId);
        return;
      default:
        return;
    }
  }

  private handleTurnBoundaryEvent({
    event,
    turnId,
  }: {
    event: Extract<PiAgentSessionEvent, { type: "agent_end" | "agent_settled" }>;
    turnId: string | undefined;
  }): void {
    if (!this.activeTurnId && !this.activeTurnStarted) {
      return;
    }
    if (event.type === "agent_end") {
      // COMPAT(piAgentSettled): added in v0.5.0, remove after 2027-02-21 once the Pi
      // floor emits agent_settled and willRetry.
      if (event.willRetry === undefined) {
        this.completeTurn(turnId, event.messages ?? []);
        return;
      }
      this.pendingSettledMessages = event.messages ?? [];
      return;
    }
    this.completeTurn(turnId, this.pendingSettledMessages ?? []);
  }

  private handleToolExecutionEnd(
    event: Extract<PiAgentSessionEvent, { type: "tool_execution_end" }>,
  ): void {
    const call = this.activeToolCalls.get(event.toolCallId) ?? this.openToolCall(event, null);
    const { toolCall } = call;
    this.activeToolCalls.delete(event.toolCallId);

    // Pull image blocks out of the result so base64 never reaches the tool output, then render
    // each one as an assistant_message markdown image after the tool_call (mirroring the Claude
    // provider, upstream #1717).
    const { images, result } = splitPiToolResultImages(parseToolResult(event.result));
    const status = event.isError ? "failed" : "completed";
    this.extensionHost.onToolEnd({
      callId: event.toolCallId,
      toolName: toolCall.toolName,
      args: toolCall.args,
      status,
      result,
    });
    this.emitToolCallEvent(call, status, result);
    if (images.length === 0 || isNested(call)) return;
    const turnId = this.currentTurnIdForEvent();
    this.emitAsync(() => this.renderToolResultImages(images, turnId, event.toolCallId));
  }

  private async renderToolResultImages(
    images: ProviderImageOutput[],
    turnId: string | undefined,
    toolCallId: string,
  ): Promise<AgentStreamEvent[]> {
    const events: AgentStreamEvent[] = [];
    for (const [imageIndex, image] of images.entries()) {
      const imageItem = await renderProviderImageOutputAsAssistantMarkdown(image, {
        materialize: materializeProviderImage,
        toolCallId,
        imageIndex,
      });
      if (imageItem && !this.closed) {
        events.push({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: imageItem,
        });
      }
    }
    return events;
  }

  private emitCompactionTimeline(input: {
    turnId: string | undefined;
    item: Extract<AgentStreamEvent, { type: "timeline" }>["item"];
  }): void {
    const emitOutOfBand = this.outOfBandCompactionEmit;
    if (emitOutOfBand && input.item.type === "compaction") {
      if (input.item.status === "loading") {
        this.outOfBandCompactionStarted = true;
      }
      if (input.item.status === "completed") {
        this.outOfBandCompactionCompleted = true;
      }
    }
    const event: AgentStreamEvent = {
      type: "timeline",
      provider: this.provider,
      ...(emitOutOfBand ? {} : { turnId: input.turnId }),
      item: input.item,
    };
    if (emitOutOfBand) {
      emitOutOfBand(event);
      if (input.item.type === "compaction" && input.item.status === "completed") {
        this.outOfBandCompactionEmit = null;
        this.outOfBandCompactionStarted = false;
        this.outOfBandCompactionCompleted = false;
      }
      return;
    }
    this.emit(event);
  }

  private handleMessageUpdate(
    event: Extract<PiAgentSessionEvent, { type: "message_update" }>,
    turnId: string | undefined,
  ): void {
    if (event.message && event.message.role !== "assistant") {
      return;
    }
    this.firstToken.replyUpdated(event.assistantMessageEvent, Date.now());
    const message = event.message?.role === "assistant" ? event.message : undefined;
    const chunks = this.activeAssistantContent.update(event.assistantMessageEvent);
    if (chunks.length > 0) {
      this.settleStreamRetry({ status: "completed" }, turnId);
    }
    this.emitMessageContentChunks(chunks, turnId, message?.responseId);
  }

  private handleToolExecutionStart(
    event: Extract<PiAgentSessionEvent, { type: "tool_execution_start" }>,
    turnId: string | undefined,
  ): void {
    this.flushActiveAssistantContent(turnId);
    this.settleStreamRetry({ status: "completed" }, turnId);
    this.turnMeter.toolStarted(event.toolCallId, Date.now());
    const call = this.openToolCall(event, event.args);
    this.activeToolCalls.set(event.toolCallId, call);
    const request = this.extensionHost.onToolStart(
      {
        callId: event.toolCallId,
        toolName: event.toolName,
        args: call.toolCall.args,
        status: "running",
        result: null,
      },
      this.provider,
    );
    if (request) {
      this.registerExtensionUiRequest(request);
    }
    this.emitToolCallEvent(call, "running", null);
  }

  private handleAutoRetryStart(
    event: Extract<PiAgentSessionEvent, { type: "auto_retry_start" }>,
    turnId: string | undefined,
  ): void {
    this.emit({
      type: "timeline",
      provider: this.provider,
      turnId,
      item: this.streamRetry.update({
        message: formatProviderRetryMessage(event.attempt, event.errorMessage),
      }),
    });
  }

  private handleAutoRetryEnd(
    event: Extract<PiAgentSessionEvent, { type: "auto_retry_end" }>,
    turnId: string | undefined,
  ): void {
    if (event.success) {
      this.settleStreamRetry({ status: "completed" }, turnId);
      return;
    }
    const error =
      event.finalError?.trim() || this.streamRetry.currentMessage || "Provider retry failed";
    this.settleStreamRetry({ status: "failed", error }, turnId);
  }

  private settleStreamRetry(outcome: StreamRetryTerminalOutcome, turnId: string | undefined): void {
    const item = this.streamRetry.settle(outcome);
    if (!item) return;
    this.emit({
      type: "timeline",
      provider: this.provider,
      turnId,
      item,
    });
  }

  private flushActiveAssistantContent(turnId: string | undefined, responseId?: string): void {
    this.emitMessageContentChunks(this.activeAssistantContent.finish(), turnId, responseId);
  }

  private emitMessageContentChunks(
    chunks: AssistantMessageContentChunk[],
    turnId: string | undefined,
    responseId?: string,
  ): void {
    for (const chunk of chunks) {
      if (chunk.type === "text") {
        // Pi-compatible runtimes may emit updates without a preceding message_start.
        this.activeAssistantMessageId ??= responseId || randomUUID();
        this.emit({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: {
            type: "assistant_message",
            text: chunk.text,
            messageId: this.activeAssistantMessageId,
          },
        });
        continue;
      }
      this.emit({
        type: "timeline",
        provider: this.provider,
        turnId,
        item: {
          type: "reasoning",
          text: chunk.text,
        },
      });
    }
  }

  private handleMessageStart(
    event: Extract<PiAgentSessionEvent, { type: "message_start" }>,
    turnId: string | undefined,
  ): void {
    if (event.message.role === "assistant") {
      this.flushActiveAssistantContent(turnId);
      this.activeAssistantMessageId = event.message.responseId || null;
      this.activeAssistantContent.reset();
      this.firstToken.replyStarted(Date.now());
    }
  }

  private handleMessageEnd(
    event: Extract<PiAgentSessionEvent, { type: "message_end" }>,
    turnId: string | undefined,
  ): void {
    if (event.message.role === "assistant") {
      this.flushActiveAssistantContent(turnId, event.message.responseId);
      this.activeAssistantMessageId = null;
      const step = piReplyStep(event.message, this.firstToken.replyEnded());
      if (step) {
        this.turnMeter.step(step, Date.now());
        this.lastReply = step;
      }
      return;
    }
    if (event.message.role === "custom") {
      const customMapping = this.extensionHost.mapCustomMessage(event.message);
      this.emitExtensionOutput(customMapping, turnId);
      const text = getUserMessageText(event.message.content);
      if (event.message.display !== false && text) {
        this.emit({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: mapCustomMessageToToolCall(
            event.message,
            text,
            `${this.provider}-custom-${randomUUID()}`,
          ),
        });
      }
      // An extension can send context from preflight, before Pi answers the prompt. Whether a run
      // follows is known once Pi answers; startTurn checks then.
      const preflight = this.promptPreflight;
      if (preflight && preflight.turnId === turnId) {
        preflight.sawCustomMessage = true;
      } else if (!this.activeTurnStarted) {
        this.completeTurn(turnId, []);
      }
      return;
    }
  }

  private openToolCall(
    event: { toolCallId: string; toolName: string; parentToolCallId?: string },
    args: unknown,
  ): ActivePiToolCall {
    const parentId = event.parentToolCallId;
    return {
      callId: event.toolCallId,
      // A nested call can make calls of its own; they all belong to the outermost one's row.
      rowCallId: parentId
        ? (this.activeToolCalls.get(parentId)?.rowCallId ?? parentId)
        : event.toolCallId,
      toolCall: parseToolArgs(event.toolName, args),
    };
  }

  private emitToolCallEvent(
    call: ActivePiToolCall,
    status: "running" | "completed" | "failed",
    result: PiToolResult,
  ): boolean {
    const { toolCall } = call;
    const turnId = this.currentTurnIdForEvent();
    const mapping = this.extensionHost.mapToolCall({
      callId: call.callId,
      rowCallId: call.rowCallId,
      toolName: toolCall.toolName,
      args: toolCall.args,
      status,
      result,
    });
    const detail = mapping?.detail ?? mapToolDetail(toolCall, result);
    if (!detail) {
      return false;
    }
    if (isNested(call)) {
      // A row of its own would vanish when Pi's session is imported, and a loop would add
      // thousands of them.
      if (status === "completed" && detail.type === "shell") {
        this.emit({ type: "command_finished", provider: this.provider, command: detail.command });
      }
      this.emitExtensionOutput(mapping, turnId);
      return true;
    }
    const mcp = resolvePiToolMcpIdentity({
      toolName: toolCall.toolName,
      result,
      extensionMcp: mapping?.mcp,
      paseoToolNames: this.paseoToolNames,
    });
    const baseItem = {
      type: "tool_call" as const,
      callId: call.callId,
      name: mapping?.name ?? toolCall.toolName,
      ...(mcp ? { mcp } : {}),
      detail,
    };
    let item: AgentTimelineItem;
    if (status === "failed") {
      let error = mapping?.error ?? result;
      if (!mapping?.error && detail.type === "search") {
        error = extractTextFromToolResult(result) ?? result;
      }
      item = { ...baseItem, status, error, detail: failedToolDetail(detail, error) };
    } else {
      item = { ...baseItem, status, error: null };
    }
    this.emit({
      type: "timeline",
      provider: this.provider,
      turnId,
      item,
    });
    this.emitExtensionOutput(mapping, turnId);
    return true;
  }

  private completeTurn(turnId: string | undefined, messages: PiAgentMessage[]): void {
    this.flushActiveAssistantContent(turnId);
    this.activeAssistantMessageId = null;
    const errorMessage = latestPiErrorMessage(messages);
    if (
      this.interruptingTurn &&
      this.interruptingTurn.turnId === turnId &&
      (errorMessage || isPiAbortedTerminalResponse(messages))
    ) {
      this.interruptingTurn.error = errorMessage ?? "Pi turn failed";
      return;
    }
    this.interruptingTurn = null;
    this.activeTurnId = null;
    this.activeClientMessageId = null;
    this.activeAssistantMessageId = null;
    this.activeTurnStarted = false;
    this.activeTurnStartedEmitted = false;
    this.autonomousTurnId = null;
    this.pendingSettledMessages = null;
    this.pendingSteerSubmissions.length = 0;
    this.clearNoTurnBuffers();
    const measured = this.turnMeter.finish(Date.now());
    this.turnMeter.reset();
    if (typeof errorMessage === "string" && errorMessage.length > 0) {
      this.settleStreamRetry({ status: "failed", error: errorMessage }, turnId);
      this.usagePoller.stopTurn();
      this.emit({
        type: "turn_failed",
        provider: this.provider,
        turnId,
        error: errorMessage,
      });
      return;
    }
    this.settleStreamRetry({ status: "completed" }, turnId);
    const finalUsage = this.usagePoller.completeTurn(turnId);
    this.emit({
      type: "turn_completed",
      provider: this.provider,
      turnId,
      metrics: measuredTurnMetrics(measured),
    });
    void this.refreshAfterTurn(finalUsage);
  }

  private async refreshState(): Promise<void> {
    this.state = await this.runtimeSession.getState();
    this.config.thinkingOptionId = this.state.thinkingLevel;
  }

  private async refreshAfterTurn(finalUsage: Promise<void>): Promise<void> {
    await Promise.all([this.refreshState().catch(() => undefined), finalUsage]);
  }
}

export class PiRpcAgentClient implements AgentClient {
  readonly provider: AgentProvider;
  readonly capabilities: AgentCapabilityFlags;
  readonly installation: AgentClientInstallation;

  private readonly logger: Logger;
  private readonly runtimeSettings?: ProviderRuntimeSettings;
  private readonly runtime?: PiRuntime;
  private readonly usagePollScheduler?: PiUsagePollScheduler;
  private readonly adapterHints = new Set<string>();

  constructor(options: PiRpcAgentClientOptions) {
    this.provider = PI_PROVIDER;
    this.capabilities = capabilitiesForClient();
    this.logger = options.logger;
    this.runtimeSettings = options.runtimeSettings;
    this.runtime = options.runtime;
    this.usagePollScheduler = options.usagePollScheduler;
    const lookup = options.lookupLatestRelease ?? lookupLatestPiRelease;
    this.installation = createCliInstallation({
      name: "Pi",
      defaultBinary: PI_BINARY_COMMAND,
      runtimeSettings: options.runtimeSettings,
      installUrl: PI_INSTALL_URL,
      updateUrl: PI_INSTALL_URL,
      checkForUpdates: async ({ cli, installedVersion, signal }) =>
        compareWithLatestRelease({
          installed: installedVersion,
          latest: await lookup({ executablePath: cli.command, signal }),
        }),
      // `--self` updates Pi itself and leaves installed Pi packages alone.
      update: { args: ["update", "--self"], successMessage: updatedForNewAgents("Pi") },
    });
  }

  async createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    const providerOptions = PiProviderOptionsSchema.parse(config.providerOptions ?? {});
    const runtime = this.resolveRuntime(providerOptions.rpcTimeoutMs);
    const { env, wrap } = launchContext ?? {};
    const mcpEnv = { ...this.runtimeSettings?.env, ...env };
    const extraArgs = resolvePiProjectTrustArgs(launchContext, config);
    const started = await this.startSessionWithMcp({
      cwd: config.cwd,
      mcpEnv,
      wrap,
      approveProjectResources: Boolean(extraArgs?.length),
      systemPrompt: composeAgentSystemPrompt(config),
      mcpServers: config.mcpServers,
      paseoToolsCatalog: launchContext?.paseoTools,
      startRuntimeSession: ({ mcpConfigFile, paseoExtension }) =>
        runtime.startSession({
          cwd: config.cwd,
          model: config.model,
          thinkingOptionId: normalizePiThinkingOption(config.thinkingOptionId) ?? undefined,
          noSession: config.internal === true,
          env,
          wrap,
          mcpConfigPath: mcpConfigFile?.path,
          extensionPaths: [paseoExtension.path],
          extraArgs,
        }),
    });
    try {
      return new PiRpcAgentSession({
        runtimeSession: started.runtimeSession,
        config,
        initialState: started.initialState,
        capabilities: capabilitiesForSession(started.supportsMcpServers),
        paseoToolNames: started.paseoToolNames,
        cleanup: started.cleanup,
        extensionTimeoutMs: providerOptions.extensionTimeoutMs,
        logger: this.logger,
        usagePollScheduler: this.usagePollScheduler,
      });
    } catch (error) {
      await started.runtimeSession.close().catch(() => undefined);
      await started.cleanup?.();
      throw error;
    }
  }

  private buildDefaultModelProbe(input: {
    authoritativeConfig: boolean;
    purpose?: AgentResumePurpose;
    runtime: PiRuntime;
    cwd: string;
    launchContext: AgentLaunchContext | undefined;
  }) {
    if (!input.authoritativeConfig || input.purpose === "history") {
      return undefined;
    }
    return {
      runtime: input.runtime,
      cwd: input.cwd,
      launchContext: input.launchContext,
    };
  }

  private createResumedSession(input: {
    started: PiStartedMcpSession;
    resumeConfig: AgentSessionConfig;
    initialState: PiSessionState;
    persistedSessionFile: string | undefined;
    closeAfterHistory: boolean;
    extensionTimeoutMs: number;
  }): PiRpcAgentSession {
    return new PiRpcAgentSession({
      runtimeSession: input.started.runtimeSession,
      config: {
        ...input.resumeConfig,
        model: modelToId(input.initialState.model) ?? input.resumeConfig.model,
      },
      initialState: input.initialState,
      capabilities: capabilitiesForSession(input.started.supportsMcpServers),
      persistedSessionFile: input.persistedSessionFile,
      paseoToolNames: input.started.paseoToolNames,
      cleanup: input.started.cleanup,
      closeAfterHistory: input.closeAfterHistory,
      extensionTimeoutMs: input.extensionTimeoutMs,
      logger: this.logger,
      usagePollScheduler: this.usagePollScheduler,
    });
  }

  async resumeSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    launchContext?: AgentLaunchContext,
    options?: AgentResumeSessionOptions,
  ): Promise<AgentSession> {
    const sessionFile = handle.nativeHandle;
    if (!sessionFile) {
      throw new Error("Pi resume requires a native session file handle");
    }

    const persistenceMetadata = parsePersistenceMetadata(handle.metadata);
    const authoritativeConfig = options?.authoritativeConfig === true;
    const resumeConfig = resolveResumeSessionConfig({
      provider: this.provider,
      metadata: persistenceMetadata,
      overrides,
      authoritativeConfig,
      fallbackCwd: process.cwd(),
    });
    const processCwd = await resolveResumeProcessCwd(resumeConfig.cwd, options?.purpose);

    const providerOptions = PiProviderOptionsSchema.parse(resumeConfig.providerOptions ?? {});
    const runtime = this.resolveRuntime(providerOptions.rpcTimeoutMs);
    const mcpEnv = {
      ...this.runtimeSettings?.env,
      ...launchContext?.env,
    };
    const extraArgs = resolvePiProjectTrustArgs(launchContext, resumeConfig);
    const sessionCopy =
      processCwd !== resumeConfig.cwd ? await createPiSessionCopy(sessionFile, processCwd) : null;
    let started: PiStartedMcpSession;
    try {
      started = await this.startSessionWithMcp({
        cwd: processCwd,
        mcpEnv,
        wrap: launchContext?.wrap,
        approveProjectResources: Boolean(extraArgs?.length),
        systemPrompt: composeAgentSystemPrompt(resumeConfig),
        mcpServers: resumeConfig.mcpServers,
        paseoToolsCatalog: launchContext?.paseoTools,
        startRuntimeSession: ({ mcpConfigFile, paseoExtension }) =>
          runtime.startSession(
            buildResumeStartInput({
              resumeConfig,
              processCwd,
              sessionFile: sessionCopy?.path ?? sessionFile,
              launchContext,
              mcpConfigFile,
              paseoExtension,
              authoritativeConfig,
            }),
          ),
      });
    } catch (error) {
      sessionCopy?.cleanup();
      throw error;
    }
    try {
      const initialState = await this.applyResumeModel(
        started.runtimeSession,
        resumeConfig.model,
        started.initialState,
        this.buildDefaultModelProbe({
          authoritativeConfig,
          purpose: options?.purpose,
          runtime,
          cwd: processCwd,
          launchContext,
        }),
      );
      return this.createResumedSession({
        started: {
          ...started,
          cleanup: combineCleanup([started.cleanup, sessionCopy?.cleanup]),
        },
        resumeConfig,
        initialState,
        persistedSessionFile: sessionCopy ? sessionFile : undefined,
        closeAfterHistory: options?.purpose === "history",
        extensionTimeoutMs: providerOptions.extensionTimeoutMs,
      });
    } catch (error) {
      await started.runtimeSession.close().catch(() => undefined);
      await started.cleanup?.();
      sessionCopy?.cleanup();
      throw error;
    }
  }

  // Pi resumes a session on the model it recorded, or on its default when that model
  // is gone. Switching afterwards keeps a removed model from blocking the resume.
  private async applyResumeModel(
    runtimeSession: PiRuntimeSession,
    requestedModel: string | undefined,
    initialState?: PiSessionState,
    defaultProbe?: {
      runtime: PiRuntime;
      cwd: string;
      launchContext: AgentLaunchContext | undefined;
    },
  ): Promise<PiSessionState> {
    return reconcileResumedModel({
      providerLabel: "Pi",
      runtimeSession,
      requestedModel,
      initialState,
      resolveDefaultModel: defaultProbe ? () => this.findDefaultModel(defaultProbe) : undefined,
      logger: this.logger,
    });
  }

  private async findDefaultModel(input: {
    runtime: PiRuntime;
    cwd: string;
    launchContext: AgentLaunchContext | undefined;
  }): Promise<string | null> {
    let probe: PiRuntimeSession | undefined;
    try {
      probe = await input.runtime.startSession({
        cwd: input.cwd,
        env: input.launchContext?.env,
        wrap: input.launchContext?.wrap,
        noSession: true,
      });
      return modelToId((await probe.getState()).model);
    } catch {
      return null;
    } finally {
      await probe?.close().catch(() => undefined);
    }
  }

  async fetchCatalog(
    options: FetchCatalogOptions,
    context?: ProviderRefreshContext,
  ): Promise<ProviderCatalog> {
    const providerOptions = PiProviderOptionsSchema.parse(options.providerOptions ?? {});
    const runtime = this.resolveRuntime(providerOptions.rpcTimeoutMs);
    let runtimeSession: PiRuntimeSession | undefined;
    let closePromise: Promise<void> | undefined;
    const closeSession = () => {
      if (!runtimeSession) return Promise.resolve();
      closePromise ??= runtimeSession.close();
      return closePromise;
    };
    const handleAbort = () => void closeSession().catch(() => undefined);
    context?.signal.addEventListener("abort", handleAbort, { once: true });
    try {
      await runProviderRefreshActivity(context, "runtime.start", async () => {
        runtimeSession = await runtime.startSession({
          cwd: options.scope === "global" ? homedir() : options.cwd,
          signal: context?.signal,
        });
        if (context?.signal.aborted) await closeSession();
      });
      if (!runtimeSession) throw new Error("Pi catalog runtime did not start");
      const catalogSession = runtimeSession;
      const piModels = await runProviderRefreshActivity(context, "get_available_models", () =>
        catalogSession.getAvailableModels(null),
      );
      // A fresh Pi session starts on the model Pi resolves from its own settings.
      const { model: configuredModel } = await runProviderRefreshActivity(
        context,
        "get_state",
        () => catalogSession.getState(),
      );
      const models = piModels.map((model) => {
        const mapped = mapPiModel(model, PI_PROVIDER);
        const isConfigured =
          model.provider === configuredModel?.provider && model.id === configuredModel?.id;
        if (isConfigured) mapped.isDefault = true;
        return mapped;
      });
      return { models, modes: [] };
    } finally {
      context?.signal.removeEventListener("abort", handleAbort);
      await closeSession();
    }
  }

  async listControls(config: AgentSessionConfig): Promise<AgentDraftControls> {
    return { controls: [], options: config.providerOptions ?? {} };
  }

  async listImportableSessions(
    options?: ListImportableSessionsOptions,
  ): Promise<ImportableProviderSession[]> {
    return await listPiImportableSessions({
      ...options,
      sessionDir: PiProviderOptionsSchema.parse(options?.providerOptions ?? {}).sessionDir,
      runtimeSettings: this.runtimeSettings,
    });
  }

  async importSession(input: ImportProviderSessionInput, context: ImportProviderSessionContext) {
    const importConfig = await readPiImportSessionConfig(input.providerHandleId);
    return importSessionFromPersistence({
      provider: this.provider,
      request: input,
      context,
      resumeSession: this.resumeSession.bind(this),
      config: importConfig,
    });
  }

  async isAvailable(): Promise<boolean> {
    try {
      const launch = await this.resolvePiLaunch();
      const availability = await checkProviderLaunchAvailable(launch);
      return availability.available;
    } catch {
      return false;
    }
  }

  async getDiagnostic(): Promise<{ diagnostic: string }> {
    try {
      const launch = await this.resolvePiLaunch();
      const availability = await checkProviderLaunchAvailable(launch);
      const authConfigPath = join(homedir(), ".pi", "agent", "auth.json");

      return {
        diagnostic: formatProviderDiagnostic("Pi", [
          ...(await buildCommandResolutionDiagnosticRows(launch, {
            knownBinaryNames: [launch.command],
          })),
          ...(await buildBinaryDiagnosticRows(launch, availability)),
          {
            label: "Auth config (~/.pi/agent/auth.json)",
            value: existsSync(authConfigPath) ? "found" : "not found",
          },
        ]),
      };
    } catch (error) {
      this.logger.debug({ err: error }, "Pi diagnostic lookup failed");
      return {
        diagnostic: formatProviderDiagnosticError("Pi", error),
      };
    }
  }

  private resolveRuntime(rpcTimeoutMs: number): PiRuntime {
    return this.runtime ?? createRuntime(this.logger, this.runtimeSettings, rpcTimeoutMs);
  }

  private hasAdapterHint(key: string): boolean {
    if (!this.adapterHints.has(key)) {
      return false;
    }
    this.adapterHints.delete(key);
    this.adapterHints.add(key);
    return true;
  }

  private recordAdapterHint(key: string): void {
    this.adapterHints.delete(key);
    this.adapterHints.add(key);
    if (this.adapterHints.size > MAX_PI_MCP_ADAPTER_HINTS) {
      const oldest = this.adapterHints.values().next().value;
      if (oldest !== undefined) {
        this.adapterHints.delete(oldest);
      }
    }
  }

  private async startSessionWithMcp(input: {
    cwd: string;
    mcpEnv: Record<string, string>;
    wrap: readonly [string, ...string[]] | undefined;
    approveProjectResources: boolean;
    systemPrompt: string | undefined;
    mcpServers: Record<string, McpServerConfig> | undefined;
    paseoToolsCatalog: PaseoToolCatalog | undefined;
    startRuntimeSession: (files: {
      mcpConfigFile: PiTempFile | null;
      paseoExtension: PiTempFile;
    }) => Promise<PiRuntimeSession>;
  }): Promise<PiStartedMcpSession> {
    const toolBridge = await startPiPaseoToolBridge({
      catalog: input.paseoToolsCatalog,
      logger: this.logger,
    });
    try {
      const started = await this.startSessionWithPreparedTools({
        cwd: input.cwd,
        mcpEnv: input.mcpEnv,
        wrap: input.wrap,
        approveProjectResources: input.approveProjectResources,
        systemPrompt: input.systemPrompt,
        mcpServers: input.mcpServers,
        paseoTools: toolBridge?.extensionConfig,
        startRuntimeSession: input.startRuntimeSession,
      });
      return {
        ...started,
        paseoToolNames: toolBridge?.toolNames,
        cleanup: combineCleanup([
          started.cleanup,
          toolBridge ? () => toolBridge.close() : undefined,
        ]),
      };
    } catch (error) {
      await toolBridge?.close().catch(() => undefined);
      throw error;
    }
  }

  private async startSessionWithPreparedTools(input: {
    cwd: string;
    mcpEnv: Record<string, string>;
    wrap: readonly [string, ...string[]] | undefined;
    approveProjectResources: boolean;
    systemPrompt: string | undefined;
    mcpServers: Record<string, McpServerConfig> | undefined;
    paseoTools: PiPaseoToolExtensionConfig | undefined;
    startRuntimeSession: (files: {
      mcpConfigFile: PiTempFile | null;
      paseoExtension: PiTempFile;
    }) => Promise<PiRuntimeSession>;
  }): Promise<PiStartedMcpSession> {
    if (!input.mcpServers || Object.keys(input.mcpServers).length === 0) {
      const paseoExtension = createPiPaseoExtensionFile({
        systemPrompt: input.systemPrompt,
        paseoTools: input.paseoTools,
      });
      let runtimeSession: PiRuntimeSession | null = null;
      try {
        runtimeSession = await input.startRuntimeSession({ mcpConfigFile: null, paseoExtension });
        const initialState = await runtimeSession.getState();
        return {
          runtimeSession,
          initialState,
          supportsMcpServers: false,
          cleanup: paseoExtension.cleanup,
        };
      } catch (error) {
        await runtimeSession?.close().catch(() => undefined);
        paseoExtension.cleanup();
        throw error;
      }
    }

    const adapterHintKey = buildPiMcpAdapterHintKey({
      cwd: input.cwd,
      env: input.mcpEnv,
      wrap: input.wrap,
      approveProjectResources: input.approveProjectResources,
    });
    if (this.hasAdapterHint(adapterHintKey)) {
      try {
        return await this.startAdapterSession({
          mcpServers: input.mcpServers,
          mcpEnv: input.mcpEnv,
          systemPrompt: input.systemPrompt,
          paseoTools: input.paseoTools,
          startRuntimeSession: input.startRuntimeSession,
        });
      } catch (error) {
        if (!isPiUnknownMcpConfigError(error)) {
          throw error;
        }
        this.logger.debug(
          { err: error, cwd: input.cwd },
          "Pi rejected --mcp-config on hinted adapter launch; clearing hint and retrying",
        );
        this.adapterHints.delete(adapterHintKey);
        return this.startOptimisticSession({
          mcpServers: input.mcpServers,
          mcpEnv: input.mcpEnv,
          systemPrompt: input.systemPrompt,
          paseoTools: input.paseoTools,
          adapterHintKey,
          allowAdapterRelaunch: false,
          startRuntimeSession: input.startRuntimeSession,
        });
      }
    }

    return this.startOptimisticSession({
      mcpServers: input.mcpServers,
      mcpEnv: input.mcpEnv,
      systemPrompt: input.systemPrompt,
      paseoTools: input.paseoTools,
      adapterHintKey,
      allowAdapterRelaunch: true,
      startRuntimeSession: input.startRuntimeSession,
    });
  }

  private async startAdapterSession(input: {
    mcpServers: Record<string, McpServerConfig>;
    mcpEnv: Record<string, string>;
    systemPrompt: string | undefined;
    paseoTools: PiPaseoToolExtensionConfig | undefined;
    startRuntimeSession: (files: {
      mcpConfigFile: PiTempFile | null;
      paseoExtension: PiTempFile;
    }) => Promise<PiRuntimeSession>;
  }): Promise<PiStartedMcpSession> {
    const mcpConfigFile = createPiMcpConfigFile(input.mcpServers, {
      piGlobalConfigEnv: input.mcpEnv,
    });
    let paseoExtension: PiTempFile | null = null;
    let runtimeSession: PiRuntimeSession | null = null;
    try {
      paseoExtension = createPiPaseoExtensionFile({
        systemPrompt: input.systemPrompt,
        paseoTools: input.paseoTools,
      });
      runtimeSession = await input.startRuntimeSession({ mcpConfigFile, paseoExtension });
      const initialState = await runtimeSession.getState();
      return {
        runtimeSession,
        initialState,
        supportsMcpServers: true,
        cleanup: combineCleanup([mcpConfigFile.cleanup, paseoExtension.cleanup]),
      };
    } catch (error) {
      await runtimeSession?.close().catch(() => undefined);
      paseoExtension?.cleanup();
      mcpConfigFile.cleanup();
      throw error;
    }
  }

  private async startOptimisticSession(input: {
    mcpServers: Record<string, McpServerConfig>;
    mcpEnv: Record<string, string>;
    systemPrompt: string | undefined;
    paseoTools: PiPaseoToolExtensionConfig | undefined;
    adapterHintKey: string;
    allowAdapterRelaunch: boolean;
    startRuntimeSession: (files: {
      mcpConfigFile: PiTempFile | null;
      paseoExtension: PiTempFile;
    }) => Promise<PiRuntimeSession>;
  }): Promise<PiStartedMcpSession> {
    const builtin = preparePiBuiltinMcpServers(input.mcpServers);
    const paseoExtension = createPiPaseoExtensionFile({
      systemPrompt: input.systemPrompt,
      mcpServers: builtin.servers,
      paseoTools: input.paseoTools,
    });
    let runtimeSession: PiRuntimeSession | null = null;
    let initialState: PiSessionState;
    let commands: PiRpcSlashCommand[];
    try {
      runtimeSession = await input.startRuntimeSession({ mcpConfigFile: null, paseoExtension });
      [initialState, commands] = await Promise.all([
        runtimeSession.getState(),
        runtimeSession.getCommands(),
      ]);
    } catch (error) {
      await runtimeSession?.close().catch(() => undefined);
      paseoExtension.cleanup();
      throw error;
    }

    if (commands.some(isPiMcpAdapterCommand)) {
      await runtimeSession.close().catch(() => undefined);
      paseoExtension.cleanup();
      if (!input.allowAdapterRelaunch) {
        throw new Error(
          "Pi reported pi-mcp-adapter after rejecting --mcp-config as an unknown option",
        );
      }
      this.recordAdapterHint(input.adapterHintKey);
      return this.startAdapterSession(input);
    }

    if (commands.some(isPiBuiltinMcpCommand)) {
      if (builtin.error) {
        await runtimeSession.close().catch(() => undefined);
        paseoExtension.cleanup();
        throw builtin.error;
      }
      return {
        runtimeSession,
        initialState,
        supportsMcpServers: true,
        cleanup: paseoExtension.cleanup,
      };
    }

    return {
      runtimeSession,
      initialState,
      supportsMcpServers: false,
      cleanup: paseoExtension.cleanup,
    };
  }

  private async resolvePiLaunch(): Promise<ResolvedProviderLaunch> {
    return resolveProviderLaunch({
      commandConfig: this.runtimeSettings?.command,
      defaultBinary: PI_BINARY_COMMAND,
    });
  }
}

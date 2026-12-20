import { failedToolDetail } from "../tool-call-mapper-utils.js";
import { TimelineDeliveryHistory } from "../../timeline-delivery.js";
import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import { mapCustomMessageToToolCall } from "../custom-message.js";
import {
  MessageContentStream,
  type AssistantMessageContentChunk,
} from "../message-content-stream.js";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { setImmediate as waitForImmediate, setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import stripAnsi from "strip-ansi";

import {
  type AgentCapabilityFlags,
  type AgentClient,
  type AgentDraftControls,
  type AgentOptionControl,
  type AgentClientInstallation,
  type AgentLaunchContext,
  type AgentMetadata,
  type AgentMode,
  type AgentPermissionRequest,
  type AgentPermissionResponse,
  type AgentProviderNotice,
  type AgentPersistenceHandle,
  type AgentPromptInput,
  type AgentProvider,
  type AgentResumeSessionOptions,
  type AgentRunOptions,
  type AgentRunResult,
  type AgentRuntimeInfo,
  type AgentSession,
  type HarnessVoiceCall,
  type HarnessVoiceInput,
  type AgentSessionConfig,
  type AgentSlashCommand,
  type AgentStreamEvent,
  type AgentTimelineItem,
  type TimelineDelivery,
  type FetchCatalogOptions,
  type ImportableProviderSession,
  type ImportProviderSessionContext,
  type ImportProviderSessionInput,
  type ListImportableSessionsOptions,
  type ProviderCatalog,
  type ProviderRefreshContext,
  type SteerActiveTurnOptions,
  type SteerResult,
  type ToolCallDetail,
  type ConversationRewindCut,
  RewindNotAppliedError,
  type McpToolIdentity,
} from "../../agent-sdk-types.js";
import type { AgentBackgroundWorkInput } from "../../background-work/index.js";
import type { PaseoToolCatalog } from "../../tools/types.js";
import { importSessionFromPersistence } from "../../provider-session-import.js";
import { runProviderRefreshActivity } from "../../provider-refresh-deadline.js";
import { runProviderTurn } from "../provider-runner.js";
import {
  buildProviderUsageLaunch,
  checkProviderLaunchAvailable,
  createProviderEnv,
  resolveProviderLaunch,
  type ProviderRuntimeSettings,
  type ResolvedProviderLaunch,
} from "../../provider-launch-config.js";
import { renderPromptAttachmentAsText } from "../../prompt-attachments.js";
import { composeSystemPromptParts } from "../../system-prompt.js";
import {
  buildBinaryDiagnosticRows,
  buildCommandResolutionDiagnosticRows,
  formatProviderDiagnostic,
  formatProviderDiagnosticError,
  toDiagnosticErrorMessage,
} from "../diagnostic-utils.js";
import {
  formatOmpVersionSupport,
  mergeOmpRuntimeSettings,
  readOmpCommandProfile,
  resolveOmpBlobDirectory,
  resolveOmpDiagnosticPaths,
  resolveOmpLaunchMode,
  resolveOmpProviderOptions,
  OMP_MODES,
  OmpProviderOptionsSchema,
  type OmpRuntimeOptions,
} from "./provider-config.js";
export { formatOmpVersionSupport, resolveOmpDiagnosticPaths } from "./provider-config.js";
import { applyProviderOptionsPatch } from "../../option-controls.js";
import { assertChangesAreLive, validateProviderOptions } from "../../provider-options.js";
import { OmpSubagentCardTracker } from "./subagent-card-tracker.js";
import { ompSkillPromptUserText, shouldDisplayOmpCustomMessage } from "./custom-message.js";
import { getUserMessageText } from "./message-history.js";
import { mapOmpSystemNoticeToNotification } from "./system-notice.js";
import { materializeProviderImage } from "../provider-image-output.js";
import { OmpCliRuntime } from "./cli-runtime.js";
import { createOmpInstallation } from "./installation.js";
import { listOmpImportableSessions, readOmpImportSessionConfig } from "./session-descriptor.js";
import {
  OMP_BACKGROUND_WORK_STATUS_KEY,
  isOmpBackgroundJobKillOutput,
  ompBackgroundJobKillCommand,
  parseOmpBackgroundWorkStatus,
} from "./integration-extension.js";
import type { OmpRuntime, OmpRuntimeSession, OmpStartSessionInput } from "./runtime.js";
import { OmpMcpBridge } from "./mcp-bridge.js";
import { OmpThinkingLevelSchema } from "./rpc-types.js";
import type {
  OmpAgentSessionEvent,
  OmpAgentMessage,
  OmpImageContent,
  OmpModel,
  OmpRuntimeEvent,
  OmpSessionState,
  OmpThinkingLevel,
} from "./rpc-types.js";
import {
  parseToolArgs,
  withOmpToolIntent,
  parseToolResult,
  toolFailureMessage,
  isOmpToolFailure,
  formatBridgedToolName,
  resolveToolCallName,
  type OmpToolResult,
  type OmpTrackedToolCall,
} from "./tool-call-detail.js";
import { mapOmpAvailableCommandsUpdate, mapOmpRuntimeSlashCommands } from "./commands.js";
import { readOmpHistoryTodoState, streamOmpHistoryWithTodos } from "./history.js";
import { mapOmpTodoReminderEvent, mapOmpTodoState, mapOmpTodoToolResult } from "./todo-mapper.js";
import { HarnessVoice } from "../harness-voice.js";
import { mapOmpRuntimeEventToTimelineItem } from "./event-mapper.js";
import { mapOmpAdvisorMessageToToolCall } from "./advisor-message.js";
import { renderOmpToolResultImages, splitOmpToolResultImages } from "./tool-result-images.js";
import { handleOmpHostToolRuntimeEvent, OmpHostToolRouter } from "./host-tools.js";
import { OmpSubagentIndex } from "./subagent-index.js";
import { OmpQuestionUi } from "./question-ui.js";
import { mapOmpToolDetail } from "./tool-call-mapper.js";
import { OmpUsagePoller, type OmpUsagePollScheduler } from "./usage-poller.js";
import { ompReplyStep, ompSessionMetrics } from "./metrics.js";
import { type MeasuredStep, measuredTurnMetrics, TurnMeter } from "../turn-metrics.js";
import { createSessionMetricsReporter } from "../metrics.js";
import {
  buildOmpRpcUiPermissionResponse,
  mapOmpRpcUiPermissionRequest,
} from "./rpc-ui-permission-mapper.js";
import { DEFAULT_OMP_THINKING_LEVEL, mapOmpModel } from "./map-omp-model.js";
import {
  OmpMountNoticeLedger,
  OmpMountNoticeLedgers,
  parseOmpMountNotice,
} from "./mount-notice.js";

const OMP_PROVIDER = "omp";
const OMP_CORE_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsSessionListing: true,
  supportsDynamicModes: true,
  supportsMcpServers: true,
  supportsAppendSystemPrompt: true,
  supportsReasoningStream: true,
  supportsToolInvocations: true,
  supportsRewindConversation: true,
  supportsRewindFiles: false,
  supportsRewindBoth: false,
};

export interface OmpAgentClientOptions {
  logger: Logger;
  runtimeSettings?: ProviderRuntimeSettings;
  runtime?: OmpRuntime;
  providerIdleScheduler?: OmpProviderIdleScheduler;
  noTurnScheduler?: OmpNoTurnScheduler;
  usagePollScheduler?: OmpUsagePollScheduler;
  providerIdleDeadlineMs?: number;
}

export interface OmpProviderIdleScheduler {
  waitForRetry(): Promise<void>;
}

export interface OmpNoTurnScheduler {
  waitForSettle(signal: AbortSignal): Promise<void>;
}

// COMPAT(ompDelayedLocalOnlyResult): OMP 17.0.5 can report a regular prompt as
// local-only shortly before an extension-queued model turn starts. Added in
// v0.2.0-beta.1; remove after January 20, 2027 once the minimum OMP version
// guarantees prompt_result waits for queued extension work.
const OMP_NO_TURN_SETTLE_MS = 5_000;
const OMP_PROVIDER_IDLE_DEADLINE_MS = 600_000;
// Methods the adapter renders itself. Anything else that OMP expects a reply for
// is cancelled, so an unknown dialog cannot hold the turn open forever.
const OMP_UI_METHODS_ANSWERED_BY_ADAPTER = new Set([
  "cancel",
  "confirm",
  "editor",
  "form",
  "input",
  "notify",
  "open_url",
  "select",
  "setStatus",
]);
const OMP_FAST_INACTIVE_MESSAGE = "Fast is enabled but does not apply to this model.";
const OMP_BACKGROUND_JOB_STOP_TIMEOUT_MS = 15_000;
// OMP before this version consumes `/jobs kill` as a plain `/jobs` listing without cancelling.
const OMP_BACKGROUND_JOB_KILL_MIN_VERSION = "18.8.8";

interface OmpPromptPayload {
  text: string;
  images?: OmpImageContent[];
}

interface OmpModelReference {
  provider?: string;
  id: string;
}

interface OmpPersistenceMetadata {
  cwd?: string;
  model?: string;
  thinkingOptionId?: string;
  modeId?: string;
  systemPrompt?: string;
  bridgedTools: Map<string, McpToolIdentity>;
}

/** OMP's outcome for one prompt, correlated by the prompt's request id. */
interface OmpPromptResult {
  agentInvoked: boolean;
  /** Why OMP rejected the prompt before its agent ran, such as a missing API key. */
  error: string | null;
}

function promptResultError(result: {
  status?: string;
  error?: { message: string };
}): string | null {
  if (result.status !== "error") return null;
  return result.error?.message || "OMP rejected the prompt";
}

interface StartTurnResult {
  turnId: string;
}

interface OmpAgentSessionOptions {
  runtimeSession: OmpRuntimeSession;
  runtimeSettings?: ProviderRuntimeSettings;
  commandProfile?: string;
  hostTools?: OmpHostToolRouter;
  restartRuntime: (
    sessionFile: string | null,
    modeId: string,
  ) => Promise<{
    runtimeSession: OmpRuntimeSession;
    hostTools?: OmpHostToolRouter;
    canStopBackgroundJobs: boolean;
  }>;
  config: AgentSessionConfig;
  initialState: OmpSessionState;
  canStopBackgroundJobs: boolean;
  currentModeId?: string | null;
  logger: Logger;
  providerIdleScheduler?: OmpProviderIdleScheduler;
  noTurnScheduler?: OmpNoTurnScheduler;
  usagePollScheduler?: OmpUsagePollScheduler;
  providerIdleDeadlineMs?: number;
  /** Shared by every session of the client so a relaunched agent keeps its ledger. */
  mountNotices: OmpMountNoticeLedgers;
  /** The Paseo agent whose projection this session feeds; absent for direct client use. */
  agentId?: string;
  /**
   * When false (resumed sessions), replayed session events are dropped until
   * the first prompt or agent_start so history is not re-emitted as live
   * timeline items.
   */
  live?: boolean;
}

// True when OMP has nothing running, queued, or able to resume the session.
function isOmpSessionSettled(state: OmpSessionState): boolean {
  return (
    state.isSettled === true &&
    state.hasPendingAsyncWork === false &&
    !state.isStreaming &&
    !state.isCompacting &&
    state.queuedMessageCount === 0
  );
}

// `/jobs kill` arrived in OMP 18.8.8. Older releases list background jobs but cannot stop one.
async function supportsOmpBackgroundJobKill(
  runtime: OmpRuntimeSession,
  logger: Logger,
): Promise<boolean> {
  try {
    const commands = await runtime.getCommands();
    const jobs = commands.find((command) => command.name === "jobs");
    return jobs?.subcommands?.some((subcommand) => subcommand.name === "kill") ?? false;
  } catch (error) {
    // Background work must never break launching OMP.
    logger.warn({ err: error }, "OMP command list unavailable; background jobs cannot be stopped");
    return false;
  }
}

function createOmpProviderIdleScheduler(): OmpProviderIdleScheduler {
  return {
    waitForRetry: async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    },
  };
}

function createOmpNoTurnScheduler(): OmpNoTurnScheduler {
  return {
    waitForSettle: async (signal) => {
      await delay(OMP_NO_TURN_SETTLE_MS, undefined, { signal });
    },
  };
}

interface OmpResumeConfig {
  cwd: string;
  model?: string;
  thinkingOptionId?: string;
  modeId?: string;
  config: AgentSessionConfig;
}

interface OmpSlashCommandInvocation {
  commandName: string;
  args?: string;
}

type AutoCompactMode = boolean | "toggle" | "unknown";

function normalizeOmpThinkingOption(value: string | null | undefined): OmpThinkingLevel | null {
  return OmpThinkingLevelSchema.safeParse(value).data ?? null;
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

function ompModelSupportsImageInput(model: OmpModel | null | undefined): boolean {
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
  options: { model: OmpModel | null | undefined },
): Promise<OmpPromptPayload> {
  if (typeof prompt === "string") {
    return { text: prompt };
  }

  const textParts: string[] = [];
  const images: OmpImageContent[] = [];
  const forwardImages = ompModelSupportsImageInput(options.model);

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
      } else {
        textParts.push(await renderTextOnlyImageHint(block));
      }
      continue;
    }

    textParts.push(renderPromptAttachmentAsText(block));
  }

  const payload: OmpPromptPayload = {
    text: textParts.join("\n\n"),
  };
  if (images.length > 0) {
    payload.images = images;
  }
  return payload;
}

function parseModelReference(modelId: string | null): OmpModelReference | null {
  if (!modelId) {
    return null;
  }
  if (modelId.includes("/")) {
    const [provider, ...rest] = modelId.split("/");
    const id = rest.join("/");
    if (provider && id) {
      return { provider, id };
    }
  }
  if (modelId.includes(":")) {
    const [provider, ...rest] = modelId.split(":");
    const id = rest.join(":");
    if (provider && id) {
      return { provider, id };
    }
  }
  return { id: modelId };
}

function parsePersistenceMetadata(metadata: AgentMetadata | undefined): OmpPersistenceMetadata {
  if (!metadata) {
    return { bridgedTools: new Map() };
  }
  const bridgedTools = new Map<string, McpToolIdentity>();
  if (Array.isArray(metadata.bridgedTools)) {
    for (const entry of metadata.bridgedTools) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") continue;
      const identity = entry[1];
      if (!identity || typeof identity !== "object" || Array.isArray(identity)) continue;
      if (typeof identity.server !== "string" || typeof identity.tool !== "string") continue;
      bridgedTools.set(entry[0], { server: identity.server, tool: identity.tool });
    }
  }
  return {
    bridgedTools,
    ...(typeof metadata.cwd === "string" ? { cwd: metadata.cwd } : {}),
    ...(typeof metadata.model === "string" ? { model: metadata.model } : {}),
    ...(typeof metadata.thinkingOptionId === "string"
      ? { thinkingOptionId: metadata.thinkingOptionId }
      : {}),
    ...(typeof metadata.modeId === "string" ? { modeId: metadata.modeId } : {}),
    ...(typeof metadata.systemPrompt === "string" ? { systemPrompt: metadata.systemPrompt } : {}),
  };
}

function buildResumeConfig(
  metadata: OmpPersistenceMetadata,
  overrides: Partial<AgentSessionConfig> | undefined,
  provider: AgentProvider,
): OmpResumeConfig {
  const overrideConfig = overrides ?? {};
  const cwd = overrideConfig.cwd ?? metadata.cwd ?? process.cwd();
  const model = overrideConfig.model ?? metadata.model;
  const thinkingOptionId = overrideConfig.thinkingOptionId ?? metadata.thinkingOptionId;
  const modeId = overrideConfig.modeId ?? metadata.modeId;
  return {
    cwd,
    model,
    thinkingOptionId,
    modeId,
    config: {
      ...overrideConfig,
      provider,
      cwd,
      model,
      thinkingOptionId,
      modeId,
      systemPrompt: overrideConfig.systemPrompt ?? metadata.systemPrompt,
    },
  };
}

function buildResumeStartInput(input: {
  resumeConfig: OmpResumeConfig;
  sessionFile: string;
  launchContext: AgentLaunchContext | undefined;
  launchMode: { modeId: string | null; extraArgs?: string[] };
}): OmpStartSessionInput {
  return {
    cwd: input.resumeConfig.cwd,
    protocolMode: "rpc-ui",
    env: input.launchContext?.env,
    wrap: input.launchContext?.wrap,
    session: input.sessionFile,
    thinkingOptionId: normalizeOmpThinkingOption(input.resumeConfig.thinkingOptionId) ?? undefined,
    ...(input.launchMode.modeId ? { modeId: input.launchMode.modeId } : {}),
    ...(input.launchMode.extraArgs ? { extraArgs: input.launchMode.extraArgs } : {}),
    systemPrompt: composeSystemPromptParts(
      input.resumeConfig.config.systemPrompt,
      input.resumeConfig.config.daemonAppendSystemPrompt,
      ...(input.resumeConfig.config.pluginAppendSystemPrompt ?? []),
    ),
  };
}

function readNativeMessageId(
  message: OmpAgentMessage & { id?: unknown; entryId?: unknown },
): string | undefined {
  if (typeof message.id === "string") {
    return message.id;
  }
  return typeof message.entryId === "string" ? message.entryId : undefined;
}

function withOmpCapabilities(): AgentCapabilityFlags {
  return {
    ...OMP_CORE_CAPABILITIES,
    supportsHarnessVoiceWebRTC: true,
    supportsMcpServers: true,
    supportsNativePaseoTools: true,
  };
}

function isOmpRequestAbortError(error: unknown): boolean {
  if (error instanceof Error && error.name === "AbortError") {
    return true;
  }

  return /\brequest was aborted\b|\babort(ed)?\b/i.test(toDiagnosticErrorMessage(error));
}

function isOmpSteerTransportFailure(error: unknown): boolean {
  // JsonlRpcProcess currently uses plain Error for both RPC rejections and transport failures.
  // Only its own timeout/closed-process messages are transport failures; OMP rejections are unavailable.
  const message = toDiagnosticErrorMessage(error);
  return (
    /^OMP RPC request timed out phase=steer\b/.test(message) ||
    /^OMP RPC process (?:is closed|exited\b)/.test(message)
  );
}

function hasOmpFastMode(state: OmpSessionState): boolean {
  return typeof state.fastModeEnabled === "boolean" && typeof state.fastModeActive === "boolean";
}

const OMP_FAST_CONTROL = {
  type: "toggle",
  key: "fast_mode",
  label: "Fast",
  icon: "zap",
} satisfies AgentOptionControl;

function resolveThinkingOptionId(
  cachedThinkingOptionId: string | null,
  sessionThinkingLevel: OmpThinkingLevel | undefined,
): OmpThinkingLevel | null {
  const currentThinking = cachedThinkingOptionId ?? sessionThinkingLevel;
  return normalizeOmpThinkingOption(currentThinking);
}

function modelToId(model: OmpModel | null | undefined): string | null {
  return model?.provider && model.id ? `${model.provider}/${model.id}` : null;
}

function ompAssistantText(message: Extract<OmpAgentMessage, { role: "assistant" }>): string | null {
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

function formatOmpErrorMessage(message: Extract<OmpAgentMessage, { role: "assistant" }>): string {
  const headline = message.errorMessage?.trim() || "OMP turn failed";
  const details = [
    message.stopReason ? `stopReason=${message.stopReason}` : null,
    message.provider && message.model ? `model=${message.provider}/${message.model}` : null,
    message.responseModel ? `responseModel=${message.responseModel}` : null,
    message.responseId ? `responseId=${message.responseId}` : null,
  ].filter((detail): detail is string => detail !== null);
  const partialText = ompAssistantText(message);
  if (partialText) {
    details.push(`partial=${JSON.stringify(partialText.slice(0, 500))}`);
  }
  return details.length > 0 ? `${headline} (${details.join(", ")})` : headline;
}

function latestOmpErrorMessage(messages: OmpAgentMessage[]): string | null {
  const latestAssistant = messages.findLast((message) => message.role === "assistant");
  if (!latestAssistant || !latestAssistant.errorMessage?.trim()) {
    return null;
  }
  return formatOmpErrorMessage(latestAssistant);
}

function isOmpAbortedTerminalResponse(messages: OmpAgentMessage[]): boolean {
  const latestAssistant = messages.findLast((message) => message.role === "assistant");
  return latestAssistant?.stopReason?.toLowerCase() === "aborted";
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function isExtensionUiRequestEvent(
  event: OmpRuntimeEvent,
): event is Extract<OmpRuntimeEvent, { type: "extension_ui_request" }> {
  return event.type === "extension_ui_request" && typeof event.id === "string";
}

function isProcessExitEvent(
  event: OmpRuntimeEvent,
): event is Extract<OmpRuntimeEvent, { type: "process_exit" }> {
  return event.type === "process_exit" && typeof event.error === "string";
}

function isOmpAgentSessionEvent(event: OmpRuntimeEvent): event is OmpAgentSessionEvent {
  switch (event.type) {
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
      return true;
    default:
      return false;
  }
}

function createRuntime(
  logger: Logger,
  runtimeSettings: ProviderRuntimeSettings | undefined,
  providerOptions: OmpRuntimeOptions,
): OmpRuntime {
  return new OmpCliRuntime({
    logger,
    runtimeSettings,
    command: ["omp"],
    commandsRpcName: "get_available_commands",
    readyTimeoutMs: providerOptions.readyTimeoutMs,
    requestTimeoutMs: providerOptions.rpcTimeoutMs,
  });
}

class OmpHistorySession implements AgentSession {
  readonly provider: AgentProvider;
  readonly capabilities: AgentCapabilityFlags = withOmpCapabilities();

  constructor(
    private readonly handle: AgentPersistenceHandle,
    private readonly config: OmpResumeConfig,
    private readonly sessionFile: string,
    provider: AgentProvider,
    private readonly bridgedTools: ReadonlyMap<string, McpToolIdentity>,
    private readonly blobDirectory: string,
  ) {
    this.provider = provider;
  }

  get id(): string | null {
    return this.handle.sessionId;
  }

  async run(): Promise<AgentRunResult> {
    throw new Error("OMP history session cannot start a turn");
  }

  async startTurn(): Promise<{ turnId: string }> {
    throw new Error("OMP history session cannot start a turn");
  }

  subscribe(): () => void {
    return () => undefined;
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
    yield* streamOmpHistoryWithTodos({
      sessionFile: this.sessionFile,
      provider: this.provider,
      bridgedTools: this.bridgedTools,
      blobDirectory: this.blobDirectory,
      readTodos: async () => {
        const todo = await readOmpHistoryTodoState(this.sessionFile);
        return todo ? [todo] : [];
      },
    });
  }

  async getRuntimeInfo(): Promise<AgentRuntimeInfo> {
    return {
      provider: this.provider,
      sessionId: this.handle.sessionId,
      model: this.config.model ?? null,
      thinkingOptionId: this.config.thinkingOptionId ?? null,
      modeId: this.config.modeId ?? null,
    };
  }

  async getAvailableModes(): Promise<AgentMode[]> {
    return [...OMP_MODES];
  }

  async getCurrentMode(): Promise<string | null> {
    return this.config.modeId ?? null;
  }

  async setMode(): Promise<void> {
    throw new Error("OMP history session cannot change mode");
  }

  getPendingPermissions(): AgentPermissionRequest[] {
    return [];
  }

  async respondToPermission(): Promise<void> {
    throw new Error("OMP history session has no pending permissions");
  }

  describePersistence(): AgentPersistenceHandle {
    return this.handle;
  }

  async interrupt(): Promise<void> {}

  async close(): Promise<void> {}
}

export class OmpAgentSession implements AgentSession {
  private readonly voice = new HarnessVoice();
  readonly provider: AgentProvider = OMP_PROVIDER;
  readonly capabilities: AgentCapabilityFlags = withOmpCapabilities();

  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private timelineOwner?: Parameters<AgentSession["subscribe"]>[0];
  private pendingOutput: Promise<void> | null = null;
  private readonly activeToolCalls = new Map<string, OmpTrackedToolCall>();
  private readonly pendingExtensionUiRequests = new Map<string, AgentPermissionRequest>();
  private readonly questionUi = new OmpQuestionUi();
  private activeTurnId: string | null = null;
  private readonly pendingClientMessages: Array<{ clientMessageId: string | null; text: string }> =
    [];
  private activeAssistantMessageId: string | null = null;
  private readonly activeAssistantContent = new MessageContentStream();
  private activeTurnTerminalAssistantMessage: OmpAgentMessage | null = null;
  // Set while the run has ended to wait on async work; holds what completes the turn.
  private messagesAwaitingAsyncWork: OmpAgentMessage[] | null = null;
  private activeTurnStarted = false;
  private outOfBandTurnStartAnnounced = false;
  private activeTurnHasUserMessage = false;
  private activeNoTurnPromptText: string | null = null;
  private readonly pendingNoTurnOutputs: Array<{ turnId: string; message: string }> = [];
  private activePromptRequestId: string | null = null;
  private activePromptAgentInvoked: boolean | null = null;
  private activePromptError: string | null = null;
  private readonly pendingPromptResults = new Map<string, OmpPromptResult>();
  private pendingNoTurnCompletionAbort: AbortController | null = null;
  private lastKnownThinkingOptionId: string | null;
  private manualCompactionRunning = false;
  private commandCache: AgentSlashCommand[] | null = null;
  private readonly subagentIndex = new OmpSubagentIndex();
  private readonly subagentCardTracker: OmpSubagentCardTracker;
  private lastTodoItem: Extract<AgentTimelineItem, { type: "todo" }> | null = null;
  private readonly mountNotices: OmpMountNoticeLedgers;
  private readonly agentId: string | undefined;
  private readonly sessionMountNotices = new TimelineDeliveryHistory();
  private state: OmpSessionState;
  private currentModeId: string | null;
  private runtimeDead = false;
  private canStopBackgroundJobs: boolean;
  private replacingRuntime: Promise<void> | null = null;
  private unsubscribeRuntime: (() => void) | null = null;
  private readonly providerIdleScheduler: OmpProviderIdleScheduler;
  private readonly providerIdleDeadlineMs: number;
  private readonly noTurnScheduler: OmpNoTurnScheduler;
  private readonly usagePoller: OmpUsagePoller;
  private readonly turnMeter = new TurnMeter();
  private lastReply: MeasuredStep | null = null;
  private readonly reportSessionMetrics = createSessionMetricsReporter((metrics) =>
    this.emit({ type: "session_metrics_updated", provider: this.provider, metrics }),
  );
  private closed = false;
  private live: boolean;
  private lastProviderActivityAt = Date.now();
  private providerSilenceTimer: NodeJS.Timeout | null = null;
  // Set after an agent_end hands the deadline to someone else; only the next
  // model turn (agent_start or turn_start) puts the watchdog back on.
  private providerSilenceSuspended = false;
  // True from an assistant message that ended in tool calls until the next turn starts. OMP sends
  // no events while those tools run, so that silence is the tools working, not a hung provider.
  private awaitingToolResults = false;
  private readonly extensionUiWaiters = new Set<() => void>();
  private readonly emittedUserMessageIds = new Set<string>();

  private backgroundWorkItems: AgentBackgroundWorkInput[] | null = null;
  private readonly backgroundWorkWaiters = new Set<() => void>();
  private backgroundJobKillsInFlight = 0;
  private readonly backgroundJobKillRequestIds = new Set<string>();

  private readonly usageSessionKey = randomUUID();

  usageSession() {
    const env = this.runtimeSession.environment;
    if (this.closed) return null;
    return {
      provider: "omp",
      model: modelToId(this.state.model) ?? undefined,
      env,
      launch: buildProviderUsageLaunch("omp", this.runtimeSettings, env),
      sessionKey: this.usageSessionKey,
    };
  }

  private readonly runtimeSettings?: ProviderRuntimeSettings;
  private readonly commandProfile?: string;

  constructor(options: OmpAgentSessionOptions) {
    this.runtimeSession = options.runtimeSession;
    this.runtimeSettings = options.runtimeSettings;
    this.commandProfile = options.commandProfile;
    this.hostTools = options.hostTools;
    this.canStopBackgroundJobs = options.canStopBackgroundJobs;
    this.restartRuntime = options.restartRuntime;
    this.config = options.config;
    this.state = options.initialState;
    this.openOptionsPatch = this.fastModeDifference(options.config.providerOptions?.fast_mode);
    // A replacement runtime starts from the Fast this one opened with, not the one it was asked for.
    if (typeof this.openOptionsPatch.fast_mode === "boolean")
      this.rememberFastMode(this.openOptionsPatch.fast_mode);
    this.currentModeId = options.currentModeId ?? null;
    this.logger = options.logger;
    this.live = options.live ?? true;
    this.mountNotices = options.mountNotices;
    this.agentId = options.agentId;
    this.providerIdleScheduler = options.providerIdleScheduler ?? createOmpProviderIdleScheduler();
    this.providerIdleDeadlineMs = options.providerIdleDeadlineMs ?? OMP_PROVIDER_IDLE_DEADLINE_MS;
    this.noTurnScheduler = options.noTurnScheduler ?? createOmpNoTurnScheduler();
    this.usagePoller = new OmpUsagePoller({
      scheduler: options.usagePollScheduler,
      readStats: () => this.runtimeSession.getSessionStats(),
      onUsage: (usage, turnId, stats) => {
        this.emit({
          type: "usage_updated",
          provider: this.provider,
          usage,
          ...(turnId === undefined ? {} : { turnId }),
        });
        this.reportSessionMetrics(ompSessionMetrics(stats, this.lastReply));
      },
      onPollError: (error) => {
        this.logger.debug({ err: error }, "OMP context usage poll failed");
      },
    });
    this.subagentCardTracker = new OmpSubagentCardTracker();
    this.lastKnownThinkingOptionId =
      normalizeOmpThinkingOption(options.config.thinkingOptionId) ??
      this.state.thinkingLevel ??
      null;
    this.attachRuntime(this.runtimeSession);
  }

  private attachRuntime(runtime: OmpRuntimeSession): void {
    this.unsubscribeRuntime = runtime.onEvent((event) => {
      if (!this.closed && runtime === this.runtimeSession) this.handleRuntimeEvent(event);
    });
    // OMP repeats the whole accumulated message in every message_update unless the host asks
    // for deltas. Paseo reassembles text from deltas, so the snapshots are pure volume: a long
    // thinking or tool-call stream otherwise writes O(n²) bytes and can fill OMP's 128 MiB RPC
    // output spool while the daemon falls behind, which exits the runtime with code 1.
    // COMPAT(ompEventFilter): added in v0.22.0, remove after 2027-06-14 once the supported OMP
    // floor answers `set_event_filter` with `messageUpdates: "delta"`.
    void runtime
      .setEventFilter({ events: null, messageUpdates: "delta" })
      .then((active) => {
        if (active.messageUpdates !== "delta") {
          this.logger.debug(
            { active },
            "OMP did not confirm delta message updates; receiving full snapshots",
          );
        }
        return undefined;
      })
      .catch((filterError: unknown) => {
        this.logger.debug(
          { err: filterError },
          "OMP delta message updates unavailable; receiving full snapshots",
        );
      });
    void runtime.setSubagentSubscription("events").catch((eventsError: unknown) => {
      this.logger.debug(
        { err: eventsError },
        "OMP subagent event subscription unavailable; falling back to progress",
      );
      void runtime.setSubagentSubscription("progress").catch((progressError: unknown) => {
        this.logger.debug({ err: progressError }, "OMP subagent progress subscription unavailable");
      });
    });
  }

  private runtimeSession: OmpRuntimeSession;
  private hostTools?: OmpHostToolRouter;
  private readonly restartRuntime: OmpAgentSessionOptions["restartRuntime"];
  private readonly config: AgentSessionConfig;
  private readonly logger: Logger;

  get id(): string | null {
    return this.state.sessionId;
  }

  get controls(): AgentOptionControl[] {
    if (!hasOmpFastMode(this.state)) return [];
    return [
      {
        ...OMP_FAST_CONTROL,
        ...(this.state.fastModeEnabled && !this.state.fastModeActive
          ? { description: OMP_FAST_INACTIVE_MESSAGE, tooltip: OMP_FAST_INACTIVE_MESSAGE }
          : {}),
      },
    ];
  }

  async applyOptions(options: ProviderOptions): Promise<Record<string, unknown>> {
    assertChangesAreLive({
      provider: "omp",
      patch: options,
      current: this.config.providerOptions,
      live: ["fast_mode"],
    });
    const next = validateProviderOptions(
      "omp",
      OmpProviderOptionsSchema,
      applyProviderOptionsPatch({ options: this.config.providerOptions, patch: options }),
    );
    if (options.fast_mode === undefined) return {};
    const requested = next?.fast_mode ?? false;
    if (!hasOmpFastMode(this.state)) throw new Error("OMP fast mode is unavailable");
    if (requested !== this.state.fastModeEnabled) {
      const result = await this.runtimeSession.setFastMode(requested);
      this.state = {
        ...this.state,
        fastModeEnabled: result.enabled,
        fastModeActive: result.active,
      };
    }
    if (typeof this.state.fastModeEnabled === "boolean") {
      this.rememberFastMode(this.state.fastModeEnabled);
    }
    return this.fastModeDifference(requested);
  }

  /** A replacement runtime starts from the Fast the session has now, not the one it opened with. */
  private rememberFastMode(enabled: boolean): void {
    this.config.providerOptions = { ...this.config.providerOptions, fast_mode: enabled };
  }

  /** The option patch when the runtime's fast mode is not what `given` stands for; unset is off. */
  private fastModeDifference(given: unknown): Record<string, unknown> {
    if (!hasOmpFastMode(this.state)) return {};
    const enabled = this.state.fastModeEnabled === true;
    return (given ?? false) === enabled ? {} : { fast_mode: enabled };
  }

  /** How the opened session differs from the options it was given. */
  readonly openOptionsPatch: Record<string, unknown>;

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
    return this.startPrompt({ prompt, options });
  }

  private async startPrompt({
    prompt,
    options,
    streamingBehavior,
    announceTurn = false,
  }: {
    prompt: AgentPromptInput;
    options?: AgentRunOptions;
    streamingBehavior?: "steer" | "followUp";
    announceTurn?: boolean;
  }): Promise<StartTurnResult> {
    if (this.activeTurnId) {
      throw new Error("An OMP turn is already active");
    }

    this.lastProviderActivityAt = Date.now();
    const turnId = randomUUID();
    this.live = true;
    this.activeTurnId = turnId;
    this.turnMeter.begin(Date.now());
    this.activeAssistantMessageId = null;
    this.activeAssistantContent.reset();
    this.activeTurnTerminalAssistantMessage = null;
    this.messagesAwaitingAsyncWork = null;
    this.lastProviderActivityAt = Date.now();
    this.providerSilenceSuspended = false;
    this.armProviderSilenceWatchdog(turnId);
    this.activeTurnStarted = false;
    this.outOfBandTurnStartAnnounced = false;
    this.activeTurnHasUserMessage = false;
    this.activePromptRequestId = null;
    this.clearNoTurnBuffers();
    const payload = await convertPromptInput(prompt, { model: this.state.model });
    if (this.closed) throw new Error("OMP session is closed");
    if (this.activeTurnId !== turnId) return { turnId };
    this.rememberClientMessage(options?.clientMessageId ?? null, payload.text);
    this.activeNoTurnPromptText = payload.text;
    this.usagePoller.startTurn();
    if (announceTurn) {
      this.outOfBandTurnStartAnnounced = true;
      this.emit({ type: "turn_started", provider: this.provider, turnId });
    }

    void (async () => {
      try {
        if (this.runtimeDead) await this.replaceRuntime(this.currentModeId ?? "full");
        if (this.closed) throw new Error("OMP session is closed");
        const ack = await this.runtimeSession.prompt({
          message: payload.text,
          images: payload.images,
          streamingBehavior,
        });
        this.activePromptRequestId = ack.requestId ?? null;
        const correlatedResult = ack.requestId
          ? this.pendingPromptResults.get(ack.requestId)
          : undefined;
        if (ack.requestId) {
          this.pendingPromptResults.delete(ack.requestId);
        }
        this.activePromptAgentInvoked = correlatedResult?.agentInvoked ?? ack.agentInvoked ?? null;
        this.activePromptError = correlatedResult?.error ?? null;
        if (correlatedResult?.agentInvoked === false) {
          this.scheduleNoTurnPromptCompletion(turnId);
          return;
        }
        if (correlatedResult?.agentInvoked !== true && ack.agentInvoked === false) {
          await this.completeNoTurnPrompt(turnId);
          return;
        }
      } catch (error) {
        if (this.activeTurnId !== turnId) {
          return;
        }
        this.usagePoller.stopTurn();
        this.resetActiveTurn({ terminalizeWork: true });
        if (isOmpRequestAbortError(error)) {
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
    if (this.closed || this.activeTurnId !== options.expectedTurnId)
      return { status: "unavailable" };
    const payload = await convertPromptInput(prompt, { model: this.state.model });
    if (this.closed || this.activeTurnId !== options.expectedTurnId)
      return { status: "unavailable" };
    if (this.parseSlashCommandInput(payload.text)) return { status: "unavailable" };
    const submission = this.rememberClientMessage(options.clientMessageId ?? null, payload.text);
    this.lastProviderActivityAt = Date.now();
    try {
      await this.runtimeSession.steer(payload.text, payload.images);
    } catch (error) {
      this.forgetClientMessage(submission);
      if (isOmpSteerTransportFailure(error)) throw error;
      return { status: "unavailable" };
    }
    if (this.closed || this.activeTurnId !== options.expectedTurnId)
      return { status: "unavailable" };
    if (options.clearPendingPermissions) {
      for (const requestId of this.pendingExtensionUiRequests.keys()) {
        await this.respondToPermission(requestId, {
          behavior: "deny",
          message: "The user sent a message instead of approving.",
        });
      }
    }
    return { status: "accepted" };
  }

  private rememberClientMessage(
    clientMessageId: string | null,
    text: string,
  ): {
    clientMessageId: string | null;
    text: string;
  } {
    const submission = { clientMessageId, text };
    this.pendingClientMessages.push(submission);
    if (this.pendingClientMessages.length > 16) this.pendingClientMessages.shift();
    return submission;
  }

  private forgetClientMessage(submission: { clientMessageId: string | null; text: string }): void {
    const index = this.pendingClientMessages.indexOf(submission);
    if (index >= 0) this.pendingClientMessages.splice(index, 1);
  }

  private takeClientMessage(): { clientMessageId: string | null; text: string } | undefined {
    return this.pendingClientMessages.shift();
  }

  subscribe(
    callback: (event: AgentStreamEvent, delivery?: TimelineDelivery) => void,
    options?: { timelineOwner: true },
  ): () => void {
    if (options?.timelineOwner) {
      if (this.timelineOwner) throw new Error("OMP session already has a timeline owner");
      this.timelineOwner = callback;
      return () => {
        if (this.timelineOwner === callback) this.timelineOwner = undefined;
      };
    }
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
    const replay = yield* streamOmpHistoryWithTodos({
      sessionFile: this.state.sessionFile,
      runtimeSession: this.runtimeSession,
      provider: this.provider,
      bridgedTools: this.hostTools?.bridge?.toolIdentities(),
      blobDirectory: await resolveOmpBlobDirectory({
        env: this.runtimeSession.environment,
        cwd: this.config.cwd,
        commandProfile: this.commandProfile,
      }),
      readTodos: () => mapOmpTodoState(this.state),
    });
    this.lastReply ??= replay.lastReply;
    const stats = await this.runtimeSession.getSessionStats().catch((error: unknown) => {
      this.logger.debug({ err: error }, "OMP session stats unavailable for history");
      return null;
    });
    if (stats) {
      yield {
        type: "session_metrics_updated",
        provider: this.provider,
        metrics: ompSessionMetrics(stats, this.lastReply),
      };
    }
  }

  private directHistory(): TimelineDeliveryHistory {
    return this.agentId ? this.mountNotices.forAgent(this.agentId) : this.sessionMountNotices;
  }

  private mountDelivery(event: OmpRuntimeEvent): TimelineDelivery | undefined {
    if (event.type !== "notice") return;
    const notice = parseOmpMountNotice(event);
    if (!notice) return;
    return (history) => {
      const ledger = history.state(OmpMountNoticeLedger);
      if (!ledger.announces(notice)) return null;
      return (seq) => ledger.recordDelivered(notice, seq);
    };
  }

  async getRuntimeInfo(): Promise<AgentRuntimeInfo> {
    await this.refreshState();
    return this.runtimeInfoFromState();
  }

  private runtimeInfoFromState(): AgentRuntimeInfo {
    return {
      provider: this.provider,
      sessionId: this.state.sessionId,
      model: modelToId(this.state.model),
      thinkingOptionId: resolveThinkingOptionId(
        this.lastKnownThinkingOptionId,
        this.state.thinkingLevel,
      ),
      modeId: this.currentModeId,
    };
  }

  async getAvailableModes(): Promise<AgentMode[]> {
    return [...OMP_MODES];
  }

  async getCurrentMode(): Promise<string | null> {
    return this.currentModeId;
  }

  async setMode(modeId: string): Promise<void | AgentProviderNotice> {
    if (!OMP_MODES.some((mode) => mode.id === modeId)) {
      throw new Error(`Invalid OMP mode '${modeId}'`);
    }
    if (modeId === this.currentModeId) return;
    if (this.activeTurnId || this.state.isStreaming || this.state.isCompacting) {
      return { type: "warning", message: "Change approval mode once the current turn ends" };
    }
    await this.replaceRuntime(modeId);
  }

  private async replaceRuntime(modeId: string): Promise<void> {
    if (this.replacingRuntime) return this.replacingRuntime;
    const replace = async () => {
      const old = this.runtimeSession;
      const oldHostTools = this.hostTools;
      const previousSessionId = this.state.sessionId;
      const restarted = await this.restartRuntime(
        this.config.internal ? null : (this.state.sessionFile ?? null),
        modeId,
      );
      const next = restarted.runtimeSession;
      try {
        if (this.closed) throw new Error("OMP session is closed");
        const state = await next.getState();
        if (this.closed) throw new Error("OMP session is closed");
        this.unsubscribeRuntime?.();
        // Request ids restart with each OMP process, so results held for the old one cannot
        // correlate with prompts sent to the new one.
        this.pendingPromptResults.clear();
        this.backgroundJobKillRequestIds.clear();
        this.voice.end();
        this.runtimeSession = next;
        this.hostTools = restarted.hostTools;
        this.canStopBackgroundJobs = restarted.canStopBackgroundJobs;
        this.installState(state);
        this.currentModeId = modeId;
        this.config.modeId = modeId;
        this.runtimeDead = false;
        this.clearBackgroundWork();
        this.attachRuntime(next);
        this.subagentIndex.clear(old);
        await oldHostTools?.close();
        await old.close().catch(() => undefined);
        if (state.sessionId !== previousSessionId) {
          this.emit({
            type: "thread_started",
            provider: this.provider,
            sessionId: state.sessionId,
          });
        }
      } catch (error) {
        await restarted.hostTools?.close();
        await next.close().catch(() => undefined);
        throw error;
      }
    };
    this.replacingRuntime = replace().finally(() => {
      this.replacingRuntime = null;
    });
    return this.replacingRuntime;
  }

  getPendingPermissions(): AgentPermissionRequest[] {
    return [...this.pendingExtensionUiRequests.values()];
  }

  async respondToPermission(requestId: string, response: AgentPermissionResponse): Promise<void> {
    const request = this.pendingExtensionUiRequests.get(requestId);
    if (!request) {
      throw new Error(`No pending permission request with id '${requestId}'`);
    }
    this.pendingExtensionUiRequests.delete(requestId);
    this.lastProviderActivityAt = Date.now();
    this.notifyExtensionUiWaiters();

    const approvalResponse = buildOmpRpcUiPermissionResponse(request, response);
    if (approvalResponse) {
      this.runtimeSession.respondToExtensionUiRequest(requestId, approvalResponse);
    } else {
      this.questionUi.respond(request, response, (id, uiResponse) =>
        this.runtimeSession.respondToExtensionUiRequest(id, uiResponse),
      );
    }
    this.emit({
      type: "permission_resolved",
      provider: this.provider,
      requestId,
      resolution: response,
      turnId: this.currentTurnIdForEvent(),
    });
  }

  describePersistence(): AgentPersistenceHandle | null {
    return {
      provider: this.provider,
      sessionId: this.state.sessionId,
      nativeHandle: this.state.sessionFile,
      metadata: {
        cwd: this.config.cwd,
        ...(this.hostTools?.bridge
          ? { bridgedTools: [...this.hostTools.bridge.toolIdentities()] }
          : {}),
        ...(this.config.model ? { model: this.config.model } : {}),
        ...(this.config.thinkingOptionId ? { thinkingOptionId: this.config.thinkingOptionId } : {}),
        ...(this.currentModeId ? { modeId: this.currentModeId } : {}),
      },
    };
  }

  async stopBackgroundWork(id: string): Promise<void> {
    const item = this.backgroundWorkItems?.find((candidate) => candidate.id === id);
    if (this.closed || this.runtimeDead || !item) {
      throw new Error("Background work is no longer available");
    }
    // Without `/jobs kill`, OMP would send the command to the model as a prompt.
    if (!item.canStop) {
      throw new Error(
        `Stopping OMP background jobs requires OMP ${OMP_BACKGROUND_JOB_KILL_MIN_VERSION} or newer`,
      );
    }
    this.backgroundJobKillsInFlight += 1;
    let requestId: string | undefined;
    try {
      ({ requestId } = await this.runtimeSession.prompt({
        message: ompBackgroundJobKillCommand(id),
      }));
      if (requestId) this.backgroundJobKillRequestIds.add(requestId);
      await this.waitForBackgroundWorkAbsent(id);
    } finally {
      if (requestId) {
        this.backgroundJobKillRequestIds.delete(requestId);
        this.pendingPromptResults.delete(requestId);
      }
      this.backgroundJobKillsInFlight -= 1;
    }
    await this.completeTurnLeftWaiting();
  }

  // Before 18.21.0, OMP sends no further event when cancelling work leaves a waiting run with
  // nothing to resume it.
  private async completeTurnLeftWaiting(): Promise<void> {
    const turnId = this.activeTurnId;
    const messages = this.messagesAwaitingAsyncWork;
    if (!turnId || !messages) return;
    try {
      const state = await this.runtimeSession.getState();
      // The run resumed, ended, or was interrupted while the state check was in flight.
      if (this.activeTurnId !== turnId || this.messagesAwaitingAsyncWork !== messages) return;
      this.installState(state);
      if (isOmpSessionSettled(state)) this.completeTurn(turnId, messages);
    } catch (error) {
      // The job is stopped either way, so this must not surface as a failed Stop.
      this.logger.warn({ err: error }, "OMP state unavailable after stopping a background job");
    }
  }

  private handleBackgroundWorkStatus(statusText: unknown): void {
    const items = parseOmpBackgroundWorkStatus(statusText, {
      canStop: this.canStopBackgroundJobs,
    });
    if (!items || JSON.stringify(items) === JSON.stringify(this.backgroundWorkItems)) return;
    this.backgroundWorkItems = items;
    this.emit({ type: "background_work", provider: this.provider, items });
    this.wakeBackgroundWorkWaiters();
  }

  private waitForBackgroundWorkAbsent(id: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.backgroundWorkWaiters.delete(check);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(
        () => finish(new Error("Background work confirmation timed out")),
        OMP_BACKGROUND_JOB_STOP_TIMEOUT_MS,
      );
      const check = () => {
        if (this.closed) finish(new Error("OMP session closed"));
        else if (!this.backgroundWorkItems?.some((item) => item.id === id)) finish();
      };
      this.backgroundWorkWaiters.add(check);
      check();
    });
  }

  private wakeBackgroundWorkWaiters(): void {
    for (const wake of this.backgroundWorkWaiters) wake();
  }

  private clearBackgroundWork(): void {
    if (this.backgroundWorkItems) {
      this.emit({ type: "background_work", provider: this.provider, items: null });
    }
    this.backgroundWorkItems = null;
    this.wakeBackgroundWorkWaiters();
  }

  async interrupt(): Promise<void> {
    const turnId = this.activeTurnId;
    const runtime = this.runtimeSession;
    await runtime.abort(
      () => turnId !== null && this.activeTurnId === turnId && this.runtimeSession === runtime,
    );
    this.clearPendingExtensionUiRequests();
    if (turnId && this.activeTurnId === turnId) {
      this.usagePoller.stopTurn();
      this.resetActiveTurn({ terminalizeWork: true });
      this.emit({
        type: "turn_canceled",
        provider: this.provider,
        reason: "interrupted",
        turnId,
      });
    }
  }

  async revertConversation(input: { messageId: string }): Promise<ConversationRewindCut> {
    if (this.activeTurnId) {
      throw new RewindNotAppliedError("Cannot rewind the OMP conversation while a turn is active");
    }
    const target = input.messageId.trim();
    if (!target) {
      throw new RewindNotAppliedError("OMP rewind requires a user message id");
    }
    // A failed branch call may still have moved the session, so its error is left unknown.
    await this.runtimeSession.branch(target);
    this.activeToolCalls.clear();
    await this.refreshState().catch((error: unknown) => {
      this.logger.warn({ err: error }, "OMP rewound the conversation but failed to refresh state");
    });
    return { kind: "at_target" };
  }

  startHarnessVoice(input: HarnessVoiceInput): HarnessVoiceCall {
    return this.voice.start(input, async (call) => {
      const runtime = this.runtimeSession;
      if (this.closed || this.runtimeDead) throw new Error("OMP session is closed");
      if (!runtime.liveConnect || !runtime.liveStop)
        throw new Error("OMP requires live_connect support");
      const stop = runtime.liveStop.bind(runtime);
      call.bind(stop);
      const sdp = await runtime.liveConnect(input.transport.sdp);
      call.accept({ type: "webrtc", sdp });
    });
  }

  async canStopRuntime(): Promise<boolean> {
    if (this.voice.active) return false;
    if (
      this.closed ||
      this.activeTurnId ||
      this.activeToolCalls.size ||
      this.pendingExtensionUiRequests.size ||
      this.pendingClientMessages.length ||
      this.pendingNoTurnOutputs.length ||
      this.pendingNoTurnCompletionAbort
    )
      return false;
    return isOmpSessionSettled(await this.runtimeSession.getState());
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.unsubscribeRuntime?.();
    this.voice.end();
    this.usagePoller.close();
    this.cancelNoTurnPromptCompletion();
    this.clearProviderSilenceWatchdog();
    this.clearPendingExtensionUiRequests();
    this.clearBackgroundWork();
    try {
      await this.runtimeSession.close();
    } finally {
      // The manager can drain only events that the provider has published.
      await this.pendingOutput;
      await this.hostTools?.close();
      this.clearOmpSessionState();
    }
  }

  private clearOmpSessionState(): void {
    this.subagentIndex.clear(this.runtimeSession);
    this.clearOmpTurnState();
  }

  private clearOmpTurnState(): void {
    this.hostTools?.clear();
    this.subagentCardTracker.clear();
  }

  private terminalizeActiveWork(): void {
    for (const [toolCallId, toolCall] of this.activeToolCalls) {
      this.emitToolCallEvent(toolCallId, toolCall, "canceled", null, null);
    }
    this.activeToolCalls.clear();
    for (const event of this.subagentIndex.terminalizeRunning(this.runtimeSession)) {
      this.emit(event);
    }
    this.clearOmpTurnState();
  }

  private resetActiveTurn({
    terminalizeWork,
    turnId,
  }: {
    terminalizeWork: boolean;
    turnId?: string;
  }): void {
    this.flushActiveAssistantContent(turnId ?? this.currentTurnIdForEvent());
    if (terminalizeWork) this.terminalizeActiveWork();
    this.clearProviderSilenceWatchdog();
    this.awaitingToolResults = false;
    this.activeTurnId = null;
    this.activeAssistantMessageId = null;
    this.activeTurnTerminalAssistantMessage = null;
    this.messagesAwaitingAsyncWork = null;
    this.activeTurnStarted = false;
    this.outOfBandTurnStartAnnounced = false;
    this.activeTurnHasUserMessage = false;
    this.pendingClientMessages.length = 0;
    this.turnMeter.reset();
    this.clearNoTurnBuffers();
    this.wakeExtensionUiWaiters();
  }

  async listCommands(): Promise<AgentSlashCommand[]> {
    if (this.commandCache) {
      return this.commandCache;
    }
    const commands = await this.runtimeSession.getCommands();
    return mapOmpRuntimeSlashCommands(commands);
  }

  tryHandleOutOfBand(
    prompt: AgentPromptInput,
  ): { run(ctx: { emit: (event: AgentStreamEvent) => void }): Promise<void> } | null {
    if (typeof prompt !== "string") {
      return null;
    }
    const parsed = this.parseSlashCommandInput(prompt);
    if (!parsed) {
      return null;
    }
    this.live = true;
    const commandName = parsed.commandName.toLowerCase();
    if (commandName === "compact") {
      return {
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
    if (commandName === "steer" || commandName === "follow-up") {
      const message = parsed.args?.trim();
      if (!message) {
        return null;
      }
      const streamingBehavior = commandName === "steer" ? "steer" : "followUp";
      return {
        run: async () => {
          if (!this.activeTurnId && !this.activeTurnStarted) {
            await this.startPrompt({ prompt: message, streamingBehavior, announceTurn: true });
          } else {
            await this.runtimeSession.prompt({ message, streamingBehavior });
          }
        },
      };
    }
    if (commandName === "handoff") {
      return {
        run: async ({ emit }) => {
          await this.executeHandoffCommand(parsed.args, emit);
        },
      };
    }
    return null;
  }

  async setModel(modelId: string | null): Promise<{ model: string | null }> {
    const parsedReference = parseModelReference(modelId);
    if (!parsedReference) {
      return { model: modelToId(this.state.model) };
    }
    if (!parsedReference.provider) {
      throw new Error(`OMP model id must include a provider: ${modelId}`);
    }

    const model = await this.runtimeSession.setModel(parsedReference.provider, parsedReference.id);
    this.config.model = `${model.provider}/${model.id}`;
    await this.refreshState();
    return { model: modelToId(this.state.model) };
  }

  async setThinkingOption(thinkingOptionId: string | null): Promise<void> {
    const thinkingLevel =
      normalizeOmpThinkingOption(thinkingOptionId) ?? DEFAULT_OMP_THINKING_LEVEL;
    await this.runtimeSession.setThinkingLevel(thinkingLevel);
    this.lastKnownThinkingOptionId = thinkingLevel;
    this.config.thinkingOptionId = thinkingLevel;
    this.state = {
      ...this.state,
      thinkingLevel,
    };
  }

  private emit(event: AgentStreamEvent, delivery?: TimelineDelivery): void {
    if (this.pendingOutput) {
      this.emitAsync(async () => [event], delivery);
      return;
    }
    this.publish(event, delivery);
  }

  private publish(event: AgentStreamEvent, delivery?: TimelineDelivery): void {
    const owner = this.timelineOwner;
    owner?.(event, delivery);
    if (delivery && this.subscribers.size) {
      // Observers see raw notices while the owner decides what reaches its timeline.
      const record = delivery(this.directHistory());
      if (!owner && !record) return;
      record?.();
    }
    for (const subscriber of this.subscribers) {
      subscriber(event);
    }
  }

  // Keep later timeline events behind the image while it is written to disk.
  private emitAsync(render: () => Promise<AgentStreamEvent[]>, delivery?: TimelineDelivery): void {
    const pending = (this.pendingOutput ?? Promise.resolve())
      .then(render)
      .then((events) => {
        for (const event of events) this.publish(event, delivery);
        return undefined;
      })
      .catch((err: unknown) => this.logger.error({ err }, "OMP output rendering failed"));
    this.pendingOutput = pending;
    void pending.finally(() => {
      if (this.pendingOutput === pending) this.pendingOutput = null;
    });
  }

  private currentTurnIdForEvent(): string | undefined {
    return this.activeTurnId ?? undefined;
  }

  private scheduleNoTurnPromptCompletion(turnId: string): void {
    this.cancelNoTurnPromptCompletion();
    const abort = new AbortController();
    this.pendingNoTurnCompletionAbort = abort;
    void this.noTurnScheduler
      .waitForSettle(abort.signal)
      .then(async () => {
        if (this.pendingNoTurnCompletionAbort !== abort) {
          return undefined;
        }
        this.pendingNoTurnCompletionAbort = null;
        return await this.completeNoTurnPrompt(turnId);
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted) {
          this.logger.debug({ err: error }, "OMP local-only settle wait failed");
        }
      });
  }

  private cancelNoTurnPromptCompletion(): void {
    this.pendingNoTurnCompletionAbort?.abort();
    this.pendingNoTurnCompletionAbort = null;
  }

  private async completeNoTurnPrompt(turnId: string): Promise<void> {
    await waitForImmediate();
    if (
      this.closed ||
      this.activeTurnId !== turnId ||
      this.activeTurnStarted ||
      this.activePromptAgentInvoked === true ||
      this.activeTurnHasUserMessage
    ) {
      return;
    }
    const error = this.activePromptError;
    this.emitBufferedNoTurnOutputs(turnId);
    if (error) {
      this.usagePoller.stopTurn();
      this.resetActiveTurn({ terminalizeWork: true });
      this.emit({ type: "turn_failed", provider: this.provider, turnId, error });
      return;
    }
    this.completeTurn(turnId, []);
  }

  private clearNoTurnBuffers(): void {
    this.cancelNoTurnPromptCompletion();
    this.activeNoTurnPromptText = null;
    this.activePromptRequestId = null;
    this.activePromptAgentInvoked = null;
    this.activePromptError = null;
    this.pendingNoTurnOutputs.splice(0, this.pendingNoTurnOutputs.length);
  }

  private emitBufferedNoTurnOutputs(turnId: string): void {
    const promptText = this.activeNoTurnPromptText;
    const outputs = this.pendingNoTurnOutputs.filter((output) => output.turnId === turnId);
    this.clearNoTurnBuffers();
    if (promptText) {
      const clientMessageId = this.takeClientMessage()?.clientMessageId;
      this.emit({
        type: "timeline",
        provider: this.provider,
        turnId,
        item: {
          type: "user_message",
          text: promptText,
          ...(clientMessageId ? { clientMessageId } : {}),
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

  private parseSlashCommandInput(text: string): OmpSlashCommandInvocation | null {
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
    if (this.manualCompactionRunning) {
      throw new Error("An OMP compact command is already running");
    }
    // OMP answers a manual compact with its RPC response alone, without
    // compaction_start or compaction_end, so the request owns both rows.
    this.manualCompactionRunning = true;
    const emitCompaction = (status: "loading" | "completed") =>
      emit({
        type: "timeline",
        provider: this.provider,
        item: { type: "compaction", status, trigger: "manual" },
      });
    emitCompaction("loading");
    try {
      await this.runtimeSession.compact(customInstructions);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emitCompaction("completed");
      emit({
        type: "timeline",
        provider: this.provider,
        item: {
          type: "assistant_message",
          text: `[Error] Failed to compact context: ${message}`,
        },
      });
      return;
    } finally {
      this.manualCompactionRunning = false;
    }
    emitCompaction("completed");
    await this.usagePoller.refresh();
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

  private async executeHandoffCommand(
    instructions: string | undefined,
    emit: (event: AgentStreamEvent) => void,
  ): Promise<void> {
    try {
      await this.runtimeSession.handoff(instructions);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emit({
        type: "timeline",
        provider: this.provider,
        item: {
          type: "assistant_message",
          text: `[Error] Failed to hand off turn: ${message}`,
        },
      });
    }
  }

  private handleExtensionUiRequest(
    event: Extract<OmpRuntimeEvent, { type: "extension_ui_request" }>,
  ): void {
    if (event.method === "setStatus" && event.statusKey === OMP_BACKGROUND_WORK_STATUS_KEY) {
      this.handleBackgroundWorkStatus(event.statusText);
      return;
    }
    if (event.method === "cancel") {
      if (event.targetId) this.closeExtensionUiRequest(event.targetId);
      return;
    }
    const message = optionalString(event.message);
    if (event.method === "notify" && message) {
      this.emit({
        type: "timeline",
        provider: this.provider,
        item: {
          type: "notification",
          level:
            event.notifyType === "warning" || event.notifyType === "error"
              ? event.notifyType
              : "info",
          message,
        },
      });
      return;
    }

    const sideEffectItem = this.mapExtensionUiSideEffect(event);
    if (sideEffectItem) {
      this.emit({
        type: "timeline",
        provider: this.provider,
        turnId: this.currentTurnIdForEvent(),
        item: sideEffectItem,
      });
      return;
    }

    const request =
      mapOmpRpcUiPermissionRequest(event, {
        provider: this.provider,
        bridgedTool: (name) => this.hostTools?.bridge?.tool(name),
      }) ??
      this.questionUi.handleRequest(event, this.provider, (id, response) =>
        this.runtimeSession.respondToExtensionUiRequest(id, response),
      );
    if (!request) {
      // An unrenderable request (including an ask form from a newer OMP) must
      // be answered, or OMP waits on it for the rest of the turn.
      if (!OMP_UI_METHODS_ANSWERED_BY_ADAPTER.has(event.method)) {
        this.runtimeSession.respondToExtensionUiRequest(event.id, { cancelled: true });
      }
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

  /** OMP aborted or timed out a dialog: close its card without a reply OMP would reject. */
  private closeExtensionUiRequest(requestId: string): void {
    if (!this.pendingExtensionUiRequests.delete(requestId)) return;
    this.lastProviderActivityAt = Date.now();
    this.notifyExtensionUiWaiters();
    this.questionUi.forget(requestId);
    this.emit({
      type: "permission_resolved",
      provider: this.provider,
      requestId,
      resolution: { behavior: "deny", message: "OMP closed the question." },
      turnId: this.currentTurnIdForEvent(),
    });
  }

  private waitForExtensionUiRequestsToClear(): Promise<void> {
    if (this.pendingExtensionUiRequests.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.extensionUiWaiters.add(resolve));
  }

  private notifyExtensionUiWaiters(): void {
    if (this.pendingExtensionUiRequests.size > 0) return;
    this.wakeExtensionUiWaiters();
  }

  private wakeExtensionUiWaiters(): void {
    for (const resolve of this.extensionUiWaiters) resolve();
    this.extensionUiWaiters.clear();
  }

  private clearPendingExtensionUiRequests(): void {
    for (const requestId of this.pendingExtensionUiRequests.keys()) {
      this.questionUi.forget(requestId);
    }
    this.pendingExtensionUiRequests.clear();
    this.wakeExtensionUiWaiters();
  }

  /**
   * A prompt that stops producing provider events is not a long turn: a model
   * request that returns nothing never starts one. Fail it within the idle
   * deadline instead of leaving the agent running forever.
   */
  private armProviderSilenceWatchdog(turnId: string): void {
    this.clearProviderSilenceWatchdog();
    const timer = globalThis.setTimeout(() => {
      this.providerSilenceTimer = null;
      if (this.closed || this.activeTurnId !== turnId) return;
      if (this.pendingExtensionUiRequests.size > 0) {
        this.armProviderSilenceWatchdog(turnId);
        return;
      }
      // Activity can arrive without rearming (a permission answer or steer).
      // Recheck the elapsed time so the old timer cannot abort fresh work.
      if (Date.now() - this.lastProviderActivityAt < this.providerIdleDeadlineMs) {
        this.armProviderSilenceWatchdog(turnId);
        return;
      }
      void this.failProviderIdleTurn(turnId);
    }, this.providerIdleDeadlineMs);
    timer.unref?.();
    this.providerSilenceTimer = timer;
  }

  private clearProviderSilenceWatchdog(): void {
    if (this.providerSilenceTimer) {
      globalThis.clearTimeout(this.providerSilenceTimer);
      this.providerSilenceTimer = null;
    }
  }

  private mapExtensionUiSideEffect(
    event: Extract<OmpRuntimeEvent, { type: "extension_ui_request" }>,
  ): AgentTimelineItem | null {
    if (event.method !== "open_url" || typeof event.url !== "string") {
      return null;
    }
    const lines = [`[Open URL](${event.url})`, `URL: ${event.url}`];
    if (typeof event.launchUrl === "string") {
      lines.push(`Launch URL: ${event.launchUrl}`);
    }
    if (typeof event.instructions === "string") {
      lines.push("", event.instructions);
    }
    return { type: "assistant_message", text: lines.join("\n") };
  }

  private handleCommandOutput(textValue: unknown): void {
    if (!this.activeTurnId) {
      return;
    }
    const text = stripAnsi(optionalString(textValue) ?? "").trim();
    if (!text) {
      return;
    }
    if (this.backgroundJobKillsInFlight > 0 && isOmpBackgroundJobKillOutput(text)) {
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

  // OMP changes the level on its own, e.g. `/switch @role` or a model switch that carries a level.
  private handleThinkingLevelChanged(event: OmpRuntimeEvent): boolean {
    if (event.type !== "thinking_level_changed") {
      return false;
    }
    const thinkingLevel = normalizeOmpThinkingOption(event.configured ?? event.thinkingLevel);
    if (!thinkingLevel || thinkingLevel === this.lastKnownThinkingOptionId) {
      return true;
    }
    this.lastKnownThinkingOptionId = thinkingLevel;
    this.config.thinkingOptionId = thinkingLevel;
    this.state = { ...this.state, thinkingLevel };
    this.emit({
      type: "thinking_option_changed",
      provider: this.provider,
      thinkingOptionId: thinkingLevel,
    });
    return true;
  }

  private handleExtraRuntimeEvent(event: OmpRuntimeEvent): boolean {
    if (this.handleThinkingLevelChanged(event)) {
      return true;
    }
    if (event.type === "model_changed") {
      void this.refreshState()
        .then(() =>
          this.emit({
            type: "model_changed",
            provider: this.provider,
            runtimeInfo: this.runtimeInfoFromState(),
          }),
        )
        .catch((error: unknown) =>
          this.logger.debug({ err: error }, "OMP state unavailable after model change"),
        );
      return true;
    }
    if (handleOmpHostToolRuntimeEvent(event, this.hostTools, this.runtimeSession, this.logger)) {
      return true;
    }
    if (event.type === "subagent_lifecycle") {
      const payload = (event as Extract<OmpRuntimeEvent, { type: "subagent_lifecycle" }>).payload;
      if (payload.parentToolCallId && this.activeToolCalls.has(payload.parentToolCallId)) {
        this.subagentCardTracker.handleLifecycle(payload, (toolCallId) =>
          this.emitActiveToolCall(toolCallId),
        );
      }
      for (const mapped of this.subagentIndex.handleLifecycle(this.runtimeSession, payload)) {
        this.emit(mapped);
      }
      return true;
    }
    if (event.type === "subagent_progress") {
      const payload = (event as Extract<OmpRuntimeEvent, { type: "subagent_progress" }>).payload;
      if (payload.parentToolCallId && this.activeToolCalls.has(payload.parentToolCallId)) {
        this.subagentCardTracker.handleProgress(payload, (toolCallId) =>
          this.emitActiveToolCall(toolCallId),
        );
      }
      for (const mapped of this.subagentIndex.handleProgress(this.runtimeSession, payload)) {
        this.emit(mapped);
      }
      return true;
    }
    if (event.type === "subagent_event") {
      const payload = (event as Extract<OmpRuntimeEvent, { type: "subagent_event" }>).payload;
      const events = this.subagentIndex.handleEvent(this.runtimeSession, payload);
      this.emitAsync(() => events);
      return true;
    }
    if (event.type === "todo_reminder") {
      const item = mapOmpTodoReminderEvent(event);
      if (item) {
        this.emitTodoItem(item);
      } else {
        this.logger.debug({ event }, "Dropped malformed OMP todo reminder event");
      }
      return true;
    }
    if (event.type === "available_commands_update") {
      const commands = mapOmpAvailableCommandsUpdate(event);
      if (commands) {
        this.commandCache = commands;
      } else {
        this.logger.debug({ event }, "Dropped malformed OMP command update event");
      }
      return true;
    }
    const mappedEvent = mapOmpRuntimeEventToTimelineItem(event);
    if (!mappedEvent.handled) {
      return false;
    }
    if (mappedEvent.item) {
      this.emit(
        {
          type: "timeline",
          provider: this.provider,
          item: mappedEvent.item,
        },
        this.mountDelivery(event),
      );
    } else {
      this.logger.debug(
        { event, reason: mappedEvent.logReason },
        "Dropped unsupported OMP runtime event",
      );
    }
    return true;
  }

  private emitActiveToolCall(toolCallId: string): boolean {
    const toolCall = this.activeToolCalls.get(toolCallId);
    return toolCall ? this.emitToolCallEvent(toolCallId, toolCall, "running", null, null) : false;
  }

  private emitTodoItem(item: AgentTimelineItem, turnId?: string): void {
    if (item.type === "todo") {
      const previous = this.lastTodoItem;
      const isDuplicate =
        previous?.items.length === item.items.length &&
        previous.items.every((previousItem, index) => {
          const nextItem = item.items[index];
          return (
            nextItem?.text === previousItem.text && nextItem.completed === previousItem.completed
          );
        });
      if (isDuplicate) {
        return;
      }
      this.lastTodoItem = item;
    }
    this.emit({ type: "timeline", provider: this.provider, turnId, item });
  }

  private handleRuntimeEvent(event: OmpRuntimeEvent): void {
    switch (event.type) {
      case "live_transcript":
        this.voice.emit({
          type: "transcript",
          role: event.role,
          messageId: `${event.role}-${event.turn}`,
          text: event.text,
          status: event.final ? "final" : "interim",
        });
        return;
      case "live_phase": {
        const phases = {
          connecting: "connecting",
          listening: "listening",
          working: "thinking",
          speaking: "agent_speaking",
          muted: "paused",
        } as const;
        // OMP follows the error phase with a live_end containing the reason.
        if (event.phase !== "error") this.voice.emit({ type: "state", state: phases[event.phase] });
        return;
      }
      case "live_end":
        this.voice.end(event.error);
        return;
    }
    this.handleAgentRuntimeEvent(event);
  }

  private handleAgentRuntimeEvent(event: OmpRuntimeEvent): void {
    // The idle deadline measures provider silence. Any event, including a
    // non-terminal agent_end or a subagent update, proves OMP is still alive.
    this.lastProviderActivityAt = Date.now();
    this.trackAwaitingToolResults(event);
    this.armProviderSilenceWatchdogIfActive();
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
      if (requestId && this.backgroundJobKillRequestIds.delete(requestId)) {
        return;
      }
      const agentInvoked =
        "agentInvoked" in event && typeof event.agentInvoked === "boolean"
          ? event.agentInvoked
          : undefined;
      if (requestId && agentInvoked !== undefined) {
        const result = { agentInvoked, error: promptResultError(event) };
        if (requestId === this.activePromptRequestId && this.activeTurnId) {
          this.activePromptAgentInvoked = agentInvoked;
          this.activePromptError = result.error;
          if (agentInvoked === false) {
            this.scheduleNoTurnPromptCompletion(this.activeTurnId);
          } else {
            this.cancelNoTurnPromptCompletion();
          }
        } else if (this.activePromptRequestId === null) {
          this.pendingPromptResults.set(requestId, result);
        }
      }
      return;
    }
    if (this.handleExtraRuntimeEvent(event)) {
      return;
    }
    if (isOmpAgentSessionEvent(event)) {
      if (event.type === "agent_start") {
        this.live = true;
      } else if (!this.live) {
        // A resumed OMP process replays session events for pre-existing
        // conversation on startup; that content is delivered via
        // streamHistory, so replay must not re-enter the live timeline.
        return;
      }
      this.handleSessionEvent(event);
      return;
    }
    this.logger.debug({ event }, "Dropped unknown OMP runtime event");
  }

  private handleProcessExit(error: string, stopped = false): void {
    this.voice.end(error);
    this.runtimeDead = true;
    void this.hostTools?.close();
    this.usagePoller.stopTurn();
    this.clearBackgroundWork();
    if (!this.activeTurnId) {
      this.flushActiveAssistantContent(undefined);
      this.activeAssistantMessageId = null;
      this.terminalizeActiveWork();
      this.subagentIndex.clear(this.runtimeSession);
      if (!stopped) this.emit({ type: "turn_failed", provider: this.provider, error });
      return;
    }
    const turnId = this.activeTurnId;
    this.resetActiveTurn({ terminalizeWork: true, turnId });
    this.subagentIndex.clear(this.runtimeSession);
    this.emit(
      stopped
        ? { type: "turn_canceled", provider: this.provider, turnId, reason: "interrupted" }
        : { type: "turn_failed", provider: this.provider, turnId, error },
    );
  }

  private handleAgentEnd(
    event: Extract<OmpAgentSessionEvent, { type: "agent_end" }>,
    turnId: string | undefined,
  ): void {
    const messages = event.messages ?? [];
    let terminalMessages: OmpAgentMessage[] | null = null;
    if (messages.some((message) => message.role === "assistant")) {
      terminalMessages = messages;
    } else if (this.activeTurnTerminalAssistantMessage) {
      terminalMessages = [this.activeTurnTerminalAssistantMessage];
    }
    const awaitsAsyncWork = event.isTerminal === false && event.awaitingAsyncWork === true;
    this.messagesAwaitingAsyncWork = awaitsAsyncWork ? terminalMessages : null;
    // OMP reports a turn that has a queued continuation or async delivery
    // as non-terminal. The final end owns the idle wait; starting the
    // failure clock here would fail a turn that is still running.
    if (event.isTerminal === false) {
      this.suspendProviderSilenceWatchdog();
      return;
    }
    // OMP can end an internal extension-notice cycle before it starts the
    // model turn for the same prompt. Ignore only cycles where neither the
    // terminal payload nor the live stream contained an assistant message.
    if (!terminalMessages) {
      return;
    }
    this.flushActiveAssistantContent(turnId);
    // completeTurnAfterProviderIdle enforces the deadline from here on.
    this.suspendProviderSilenceWatchdog();
    // A state request is processed after OMP's RPC loop becomes promptable,
    // so do not advertise Paseo idle until it reports that transition.
    void this.completeTurnAfterProviderIdle(turnId, terminalMessages);
  }

  private handleSessionEvent(event: OmpAgentSessionEvent): void {
    const turnId = this.currentTurnIdForEvent();

    switch (event.type) {
      case "agent_start":
        this.messagesAwaitingAsyncWork = null;
        this.activeTurnStarted = true;
        this.clearNoTurnBuffers();
        this.emit({
          type: "thread_started",
          provider: this.provider,
          sessionId: this.state.sessionId,
        });
        return;
      case "turn_start":
        this.messagesAwaitingAsyncWork = null;
        this.activeTurnStarted = true;
        this.clearNoTurnBuffers();
        if (this.outOfBandTurnStartAnnounced) {
          this.outOfBandTurnStartAnnounced = false;
        } else {
          this.emit({ type: "turn_started", provider: this.provider, turnId });
        }
        return;
      case "message_start":
        this.messagesAwaitingAsyncWork = null;
        this.handleMessageStart(event, turnId);
        return;
      case "message_end":
        if (event.message.role === "user") {
          this.activeTurnHasUserMessage = true;
        }
        this.handleMessageEnd(event, turnId);
        return;
      case "message_update":
        this.handleMessageUpdate(event, turnId);
        return;
      case "tool_execution_start": {
        this.flushActiveAssistantContent(turnId);
        this.turnMeter.toolStarted(event.toolCallId, Date.now());
        const toolCall = parseToolArgs(event.toolName, event.args, event.intent);
        this.activeToolCalls.set(event.toolCallId, toolCall);
        this.questionUi.start(event.toolName, event.args);
        this.emitToolCallEvent(event.toolCallId, toolCall, "running", null, null);
        return;
      }
      case "tool_execution_update": {
        const toolCall = this.activeToolCalls.get(event.toolCallId);
        if (!toolCall) {
          return;
        }

        const { result: partialResult } = splitOmpToolResultImages(
          parseToolResult(event.partialResult),
        );
        this.emitToolCallEvent(event.toolCallId, toolCall, "running", partialResult, null);
        return;
      }
      case "tool_execution_end": {
        this.turnMeter.toolEnded(event.toolCallId, Date.now());
        this.handleToolExecutionEnd(event, turnId);
        return;
      }
      case "compaction_start":
      case "compaction_end":
        this.handleCompactionEvent(event, turnId);
        return;
      case "agent_end":
        this.handleAgentEnd(event, turnId);
        return;
      default:
        return;
    }
  }

  private handleToolExecutionEnd(
    event: Extract<OmpAgentSessionEvent, { type: "tool_execution_end" }>,
    turnId: string | undefined,
  ): void {
    const toolCall =
      this.activeToolCalls.get(event.toolCallId) ?? parseToolArgs(event.toolName, null);
    this.activeToolCalls.delete(event.toolCallId);

    this.questionUi.finish(event.toolName);

    const { images, result } = splitOmpToolResultImages(parseToolResult(event.result));
    const failed = isOmpToolFailure(toolCall, result, Boolean(event.isError));
    const error = failed ? toolFailureMessage(result) : null;
    const status = failed ? "failed" : "completed";
    this.emitToolCallEvent(event.toolCallId, toolCall, status, result, error);
    if (images.length > 0) {
      this.emitAsync(() =>
        renderOmpToolResultImages({
          images,
          provider: this.provider,
          turnId,
          toolCallId: event.toolCallId,
        }),
      );
    }
    if (event.toolName === "task") {
      this.subagentCardTracker.delete(event.toolCallId);
    }
    if (event.toolName === "todo") {
      const item = mapOmpTodoToolResult(result);
      if (item) {
        this.emitTodoItem(item, turnId);
      } else {
        this.logger.debug({ event }, "Dropped malformed OMP todo tool result");
      }
    }
  }

  private handleCompactionEvent(
    event: Extract<OmpAgentSessionEvent, { type: "compaction_start" | "compaction_end" }>,
    turnId: string | undefined,
  ): void {
    // A manual compact emits its own rows around the request.
    if (this.manualCompactionRunning) {
      return;
    }
    this.emit({
      type: "timeline",
      provider: this.provider,
      turnId,
      item: {
        type: "compaction",
        status: event.type === "compaction_start" ? "loading" : "completed",
        trigger: event.reason === "manual" ? "manual" : "auto",
      },
    });
  }

  private handleMessageUpdate(
    event: Extract<OmpAgentSessionEvent, { type: "message_update" }>,
    turnId: string | undefined,
  ): void {
    if (event.message && event.message.role !== "assistant") {
      return;
    }
    const message = event.message?.role === "assistant" ? event.message : undefined;
    this.emitMessageContentChunks(
      this.activeAssistantContent.update(event.assistantMessageEvent),
      turnId,
      event.messageId ?? message?.responseId,
    );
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
        // Omp-compatible runtimes may emit updates without a preceding message_start.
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
    event: Extract<OmpAgentSessionEvent, { type: "message_start" }>,
    turnId: string | undefined,
  ): void {
    if (event.message.role === "assistant") {
      this.flushActiveAssistantContent(turnId);
      this.activeAssistantMessageId = event.message.responseId || null;
      this.activeAssistantContent.reset();
    }
  }

  private observeReply(message: OmpAgentMessage): void {
    const step = ompReplyStep(message);
    if (!step) return;
    this.turnMeter.step(step, Date.now());
    this.lastReply = step;
  }

  private handleMessageEnd(
    event: Extract<OmpAgentSessionEvent, { type: "message_end" }>,
    turnId: string | undefined,
  ): void {
    if (event.message.role === "assistant") {
      this.flushActiveAssistantContent(turnId, event.message.responseId);
      this.activeAssistantMessageId = null;
      this.questionUi.observeMessage(event.message);
      this.observeReply(event.message);
      if (turnId) {
        this.activeTurnTerminalAssistantMessage = event.message;
      }
      return;
    }
    if (event.message.role === "custom") {
      if (shouldDisplayOmpCustomMessage(event.message)) {
        const text = getUserMessageText(event.message.content);
        if (text) {
          const skillPrompt = ompSkillPromptUserText(event.message);
          if (skillPrompt) {
            this.emitSkillPromptEcho(turnId);
            return;
          }
          const item =
            mapOmpAdvisorMessageToToolCall(event.message, text) ??
            mapOmpSystemNoticeToNotification(text);
          this.emit({
            type: "timeline",
            provider: this.provider,
            turnId,
            item:
              item ?? mapCustomMessageToToolCall(event.message, text, `omp-custom-${randomUUID()}`),
          });
        }
      }
      return;
    }

    if (event.message.role !== "user") {
      return;
    }
    const text = getUserMessageText(event.message.content);
    if (!text) {
      return;
    }
    const nativeMessage = event.message as OmpAgentMessage & { id?: unknown; entryId?: unknown };
    const messageId = readNativeMessageId(nativeMessage);
    const emitUserMessage = (resolvedMessageId?: string): void => {
      if (resolvedMessageId) {
        // OMP re-emits user message_end frames for entries it has already
        // surfaced (e.g. after steer or a resumed process); emit each native
        // entry exactly once.
        if (this.emittedUserMessageIds.has(resolvedMessageId)) {
          return;
        }
        this.emittedUserMessageIds.add(resolvedMessageId);
      }
      const clientMessageId = this.takeClientMessage()?.clientMessageId;
      this.emit({
        type: "timeline",
        provider: this.provider,
        turnId,
        item: {
          type: "user_message",
          text,
          ...(resolvedMessageId ? { messageId: resolvedMessageId } : {}),
          ...(clientMessageId ? { clientMessageId } : {}),
        },
      });
    };
    if (messageId) {
      emitUserMessage(messageId);
      return;
    }
    void this.runtimeSession
      .getBranchMessages()
      .then((messages) =>
        emitUserMessage(messages.toReversed().find((message) => message.text === text)?.entryId),
      )
      .catch((error: unknown) => {
        this.logger.debug(
          { err: error, sessionFile: this.state.sessionFile },
          "OMP native user message ID lookup failed",
        );
        emitUserMessage();
      });
  }

  private emitSkillPromptEcho(turnId: string | undefined): void {
    const pending = this.takeClientMessage();
    if (!pending) return;
    this.activeTurnHasUserMessage = true;
    this.emit({
      type: "timeline",
      provider: this.provider,
      turnId,
      item: {
        type: "user_message",
        text: pending.text,
        ...(pending.clientMessageId ? { clientMessageId: pending.clientMessageId } : {}),
      },
    });
  }

  private emitToolCallEvent(
    toolCallId: string,
    toolCall: OmpTrackedToolCall,
    status: "running" | "completed" | "failed" | "canceled",
    result: OmpToolResult,
    error: unknown,
  ): boolean {
    const turnId = this.currentTurnIdForEvent();
    const detail = this.mapToolDetail(toolCallId, toolCall, result);
    if (!detail) {
      return false;
    }
    const bridgedTool = this.hostTools?.bridge?.tool(toolCall.toolName);
    const baseItem = {
      type: "tool_call" as const,
      callId: toolCallId,
      name: bridgedTool
        ? formatBridgedToolName(bridgedTool)
        : resolveToolCallName(toolCall, result),
      ...(bridgedTool ? { mcp: bridgedTool } : {}),
      detail,
    };
    let item: Extract<AgentTimelineItem, { type: "tool_call" }>;
    if (status === "failed") {
      item = { ...baseItem, status, error, detail: failedToolDetail(detail, error) };
    } else {
      item = { ...baseItem, status, error: null };
    }
    this.emit({
      type: "timeline",
      provider: this.provider,
      turnId,
      item: withOmpToolIntent(item, toolCall),
    });
    return true;
  }

  private mapToolDetail(
    toolCallId: string,
    toolCall: OmpTrackedToolCall,
    result: OmpToolResult,
  ): ToolCallDetail | null {
    return mapOmpToolDetail(toolCall, result, {
      toolCallId,
      bridgedTool: this.hostTools?.bridge?.tool(toolCall.toolName),
      mapSubagentDetail: (detail) => this.subagentCardTracker.detailFor(toolCallId, detail),
    });
  }

  private completeTurn(turnId: string | undefined, messages: OmpAgentMessage[]): void {
    // OMP reports a stopped turn as a terminal response carrying its interrupt
    // text as an error. That is the user's own Stop, not a failed turn.
    if (isOmpAbortedTerminalResponse(messages)) {
      this.usagePoller.stopTurn();
      this.resetActiveTurn({ terminalizeWork: true });
      this.emit({
        type: "turn_canceled",
        provider: this.provider,
        turnId,
        reason: "interrupted",
      });
      return;
    }
    const errorMessage = latestOmpErrorMessage(messages);
    if (typeof errorMessage === "string" && errorMessage.length > 0) {
      this.usagePoller.stopTurn();
      this.resetActiveTurn({ terminalizeWork: true });
      this.emit({
        type: "turn_failed",
        provider: this.provider,
        turnId,
        error: errorMessage,
      });
      return;
    }
    const finalUsage = this.usagePoller.completeTurn(turnId);
    const metrics = measuredTurnMetrics(this.turnMeter.finish(Date.now()));
    this.resetActiveTurn({ terminalizeWork: false });
    this.emit({
      type: "turn_completed",
      provider: this.provider,
      turnId,
      metrics,
    });
    void this.refreshAfterTurn(finalUsage);
  }

  private async completeTurnAfterProviderIdle(
    turnId: string | undefined,
    messages: OmpAgentMessage[],
  ): Promise<void> {
    while (!this.closed && this.activeTurnStarted && this.currentTurnIdForEvent() === turnId) {
      // A question or approval waiting for the user is not a hung provider.
      // Wait for the card to settle instead of counting the wait as silence.
      if (this.pendingExtensionUiRequests.size > 0) {
        await this.waitForExtensionUiRequestsToClear();
        continue;
      }
      if (Date.now() - this.lastProviderActivityAt >= this.providerIdleDeadlineMs) {
        this.usagePoller.stopTurn();
        await this.failProviderIdleTurn(turnId);
        return;
      }
      try {
        const state = await this.runtimeSession.getState();
        this.installState(state);
        if (this.closed || !this.activeTurnStarted || this.currentTurnIdForEvent() !== turnId) {
          // An interrupt settled this turn while the state check was in flight.
          return;
        }
        if (!state.isStreaming && !state.isCompacting) {
          this.completeTurn(turnId, messages);
          return;
        }
      } catch (error) {
        this.logger.debug({ err: error }, "OMP state unavailable while waiting for provider idle");
      }
      await this.providerIdleScheduler.waitForRetry();
    }
  }

  private suspendProviderSilenceWatchdog(): void {
    this.providerSilenceSuspended = true;
    this.clearProviderSilenceWatchdog();
  }

  private armProviderSilenceWatchdogIfActive(): void {
    if (this.activeTurnId && !this.awaitingToolResults && !this.providerSilenceSuspended) {
      this.armProviderSilenceWatchdog(this.activeTurnId);
    } else {
      this.clearProviderSilenceWatchdog();
    }
  }

  private trackAwaitingToolResults(event: OmpRuntimeEvent): void {
    if (event.type === "message_end" && event.message.role === "assistant") {
      this.awaitingToolResults = event.message.stopReason?.toLowerCase() === "tooluse";
    } else if (event.type === "agent_start" || event.type === "turn_start") {
      this.awaitingToolResults = false;
      this.providerSilenceSuspended = false;
    }
  }

  /**
   * The provider still owns the turn after the idle deadline. Abort it before
   * failing so the next prompt is not rejected with "Agent is already
   * processing"; if the abort fails, replace the runtime on the next prompt.
   */
  private async failProviderIdleTurn(turnId: string | undefined): Promise<void> {
    try {
      await this.runtimeSession.abort();
    } catch (error) {
      this.logger.warn(
        { err: error },
        "OMP idle deadline abort failed; the next prompt will replace the runtime",
      );
      this.runtimeDead = true;
    }
    this.clearPendingExtensionUiRequests();
    if (this.closed || this.currentTurnIdForEvent() !== turnId) {
      return;
    }
    this.resetActiveTurn({ terminalizeWork: true });
    this.emit({
      type: "turn_failed",
      provider: this.provider,
      turnId,
      error: "OMP provider idle deadline exceeded",
    });
  }

  private async refreshState(): Promise<void> {
    this.installState(await this.runtimeSession.getState());
  }

  // The runtime owns Fast: whatever it reports is what the session now runs with, so every state
  // read from the runtime is installed here and a difference is published once.
  private installState(state: OmpSessionState): void {
    const before = this.state.fastModeEnabled;
    this.state = state;
    if (this.state.fastModeEnabled !== before && typeof this.state.fastModeEnabled === "boolean") {
      this.rememberFastMode(this.state.fastModeEnabled);
      this.emit({
        type: "options_changed",
        provider: this.provider,
        patch: { fast_mode: this.state.fastModeEnabled },
      });
    }
  }

  private async refreshAfterTurn(finalUsage: Promise<void>): Promise<void> {
    await Promise.all([this.refreshState().catch(() => undefined), finalUsage]);
  }
}

function isRemovedRecordedModelError(error: unknown): boolean {
  return error instanceof Error && /Could not restore model \S+/.test(error.message);
}

export class OmpAgentClient implements AgentClient {
  readonly provider: AgentProvider = OMP_PROVIDER;
  readonly capabilities: AgentCapabilityFlags = withOmpCapabilities();
  readonly installation: AgentClientInstallation;

  private readonly logger: Logger;
  private readonly runtimeSettings?: ProviderRuntimeSettings;
  private readonly providerIdleScheduler?: OmpProviderIdleScheduler;
  private readonly noTurnScheduler?: OmpNoTurnScheduler;
  private readonly usagePollScheduler?: OmpUsagePollScheduler;
  private readonly providerIdleDeadlineMs?: number;
  private readonly runtime?: OmpRuntime;
  private readonly mountNotices = new OmpMountNoticeLedgers();

  constructor(options: OmpAgentClientOptions) {
    const runtimeSettings = mergeOmpRuntimeSettings(
      {
        command: {
          mode: "replace",
          argv: ["omp"],
        },
      },
      options.runtimeSettings,
    );
    this.logger = options.logger;
    this.runtimeSettings = runtimeSettings;
    this.installation = createOmpInstallation(runtimeSettings);
    this.providerIdleScheduler = options.providerIdleScheduler;
    this.noTurnScheduler = options.noTurnScheduler;
    this.usagePollScheduler = options.usagePollScheduler;
    this.providerIdleDeadlineMs = options.providerIdleDeadlineMs;
    this.runtime = options.runtime;
  }

  async resolveUsageLaunch() {
    return buildProviderUsageLaunch(
      "omp",
      this.runtimeSettings,
      createProviderEnv({ baseEnv: process.env, runtimeSettings: this.runtimeSettings }),
    );
  }

  private async configureNativePaseoTools(
    runtimeSession: OmpRuntimeSession,
    catalog: PaseoToolCatalog | undefined,
    config: AgentSessionConfig,
    launch: Pick<OmpStartSessionInput, "env" | "wrap">,
  ): Promise<OmpHostToolRouter | undefined> {
    if (!catalog && !config.mcpServers) {
      return;
    }
    // Paseo starts stdio MCP servers for OMP, so they run behind the agent's wrap as OMP does.
    const bridge = await OmpMcpBridge.connect({
      servers: config.mcpServers,
      cwd: config.cwd,
      logger: this.logger,
      env: { ...process.env, ...this.runtimeSettings?.env, ...launch.env },
      wrap: launch.wrap,
    });
    const router = new OmpHostToolRouter({ runtimeSession, catalog, bridge, logger: this.logger });
    try {
      await router.register();
      return router;
    } catch (error) {
      await router.close();
      throw error;
    }
  }

  private async restoreFastMode(
    runtimeSession: OmpRuntimeSession,
    config: AgentSessionConfig,
    state: OmpSessionState,
  ): Promise<OmpSessionState> {
    const value = config.providerOptions?.fast_mode;
    if (typeof value !== "boolean" || !hasOmpFastMode(state) || value === state.fastModeEnabled)
      return state;
    const result = await runtimeSession.setFastMode(value);
    return { ...state, fastModeEnabled: result.enabled, fastModeActive: result.active };
  }

  async createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    const launchMode = this.resolveLaunchMode(config.modeId, config.providerOptions);
    const startInput: OmpStartSessionInput = {
      cwd: config.cwd,
      protocolMode: "rpc-ui",
      model: config.model,
      thinkingOptionId: normalizeOmpThinkingOption(config.thinkingOptionId) ?? undefined,
      noSession: config.internal === true,
      modeId: launchMode.modeId,
      extraArgs: launchMode.extraArgs,
      systemPrompt: composeSystemPromptParts(
        config.systemPrompt,
        config.daemonAppendSystemPrompt,
        ...(config.pluginAppendSystemPrompt ?? []),
      ),
      env: launchContext?.env,
      wrap: launchContext?.wrap,
    };
    const runtimeSession = await this.resolveRuntime(config.providerOptions).startSession(
      startInput,
    );
    let hostTools: OmpHostToolRouter | undefined;
    try {
      hostTools = await this.configureNativePaseoTools(
        runtimeSession,
        launchContext?.paseoTools,
        config,
        startInput,
      );
      const initialState = await this.restoreFastMode(
        runtimeSession,
        config,
        await runtimeSession.getState(),
      );
      return new OmpAgentSession({
        runtimeSession,
        runtimeSettings: this.runtimeSettings,
        commandProfile: readOmpCommandProfile(this.runtimeSettings?.command),
        hostTools,
        restartRuntime: this.buildRestartRuntime(startInput, config, launchContext),
        config,
        initialState,
        canStopBackgroundJobs: await supportsOmpBackgroundJobKill(runtimeSession, this.logger),
        currentModeId: launchMode.modeId,
        logger: this.logger,
        providerIdleScheduler: this.providerIdleScheduler,
        noTurnScheduler: this.noTurnScheduler,
        usagePollScheduler: this.usagePollScheduler,
        providerIdleDeadlineMs: this.providerIdleDeadlineMs,
        mountNotices: this.mountNotices,
        agentId: launchContext?.agentId,
      });
    } catch (error) {
      await hostTools?.close();
      await runtimeSession.close().catch(() => undefined);
      throw error;
    }
  }

  async resumeSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    launchContext?: AgentLaunchContext,
    options?: AgentResumeSessionOptions,
  ): Promise<AgentSession> {
    const sessionFile = handle.nativeHandle;
    if (!sessionFile) {
      throw new Error("OMP resume requires a native session file handle");
    }

    const persistenceMetadata = parsePersistenceMetadata(handle.metadata);
    const resumeConfig = buildResumeConfig(persistenceMetadata, overrides, this.provider);

    if (options?.purpose === "history") {
      return new OmpHistorySession(
        handle,
        resumeConfig,
        sessionFile,
        this.provider,
        persistenceMetadata.bridgedTools,
        await resolveOmpBlobDirectory({
          env: { ...process.env, ...this.runtimeSettings?.env, ...launchContext?.env },
          cwd: resumeConfig.config.cwd,
          commandProfile: readOmpCommandProfile(this.runtimeSettings?.command),
        }),
      );
    }

    const launchMode = this.resolveLaunchMode(
      resumeConfig.modeId,
      resumeConfig.config.providerOptions,
    );
    const startInput = buildResumeStartInput({
      resumeConfig,
      sessionFile,
      launchContext,
      launchMode,
    });
    const runtimeSession = await this.startResumeRuntime({ resumeConfig, startInput });
    let hostTools: OmpHostToolRouter | undefined;
    try {
      hostTools = await this.configureNativePaseoTools(
        runtimeSession,
        launchContext?.paseoTools,
        resumeConfig.config,
        startInput,
      );
      const resumedState = await this.applyResumeModel(runtimeSession, resumeConfig.model);
      const config = {
        ...resumeConfig.config,
        model: modelToId(resumedState.model) ?? resumeConfig.config.model,
      };
      const initialState = await this.restoreFastMode(runtimeSession, config, resumedState);
      return new OmpAgentSession({
        runtimeSession,
        runtimeSettings: this.runtimeSettings,
        commandProfile: readOmpCommandProfile(this.runtimeSettings?.command),
        hostTools,
        restartRuntime: this.buildRestartRuntime(startInput, config, launchContext),
        config,
        initialState,
        canStopBackgroundJobs: await supportsOmpBackgroundJobKill(runtimeSession, this.logger),
        currentModeId: launchMode.modeId,
        logger: this.logger,
        providerIdleScheduler: this.providerIdleScheduler,
        noTurnScheduler: this.noTurnScheduler,
        usagePollScheduler: this.usagePollScheduler,
        providerIdleDeadlineMs: this.providerIdleDeadlineMs,
        mountNotices: this.mountNotices,
        agentId: launchContext?.agentId,
        live: false,
      });
    } catch (error) {
      await hostTools?.close();
      await runtimeSession.close().catch(() => undefined);
      throw error;
    }
  }

  // OMP resumes a session on the model it recorded. When that model is gone, a headless
  // OMP exits at startup instead of falling back, so retry on a model that exists: the
  // one requested for the resume, or else OMP's default.
  private async startResumeRuntime(input: {
    resumeConfig: OmpResumeConfig;
    startInput: OmpStartSessionInput;
  }): Promise<OmpRuntimeSession> {
    const { resumeConfig, startInput } = input;
    const runtime = this.resolveRuntime(resumeConfig.config.providerOptions);
    try {
      return await runtime.startSession(startInput);
    } catch (error) {
      if (!isRemovedRecordedModelError(error)) throw error;
      const fallbackModel = await this.findResumeFallbackModel({
        runtime,
        startInput,
        requestedModel: resumeConfig.model,
      });
      if (!fallbackModel) throw error;
      this.logger.warn(
        { requestedModel: resumeConfig.model, fallbackModel },
        "OMP could not start the session on its recorded model, resuming on a model that exists",
      );
      return runtime.startSession({ ...startInput, model: fallbackModel });
    }
  }

  private async findResumeFallbackModel(input: {
    runtime: OmpRuntime;
    startInput: OmpStartSessionInput;
    requestedModel: string | undefined;
  }): Promise<string | null> {
    const { runtime, startInput, requestedModel } = input;
    let probe: OmpRuntimeSession | undefined;
    try {
      probe = await runtime.startSession({
        cwd: startInput.cwd,
        protocolMode: "rpc-ui",
        noSession: true,
        env: startInput.env,
        wrap: startInput.wrap,
        modeId: startInput.modeId,
        extraArgs: [...(startInput.extraArgs ?? []), "--no-skills", "--no-title"],
      });
      const requested = parseModelReference(requestedModel ?? null);
      const available = await probe.getAvailableModels();
      const requestedIsAvailable = available.some(
        (model) => model.provider === requested?.provider && model.id === requested.id,
      );
      if (requested?.provider && requestedIsAvailable)
        return `${requested.provider}/${requested.id}`;
      return modelToId((await probe.getState()).model);
    } catch {
      return null;
    } finally {
      await probe?.close().catch(() => undefined);
    }
  }

  // Switching to the requested model after the session is up keeps the stored model in
  // step with what the user chose.
  private async applyResumeModel(
    runtimeSession: OmpRuntimeSession,
    requestedModel: string | undefined,
  ): Promise<OmpSessionState> {
    const state = await runtimeSession.getState();
    const reference = parseModelReference(requestedModel ?? null);
    if (!reference?.provider) {
      return state;
    }
    const { provider, id } = reference;
    const isRequested = (model: OmpModel | null | undefined) =>
      model?.provider === provider && model.id === id;
    if (isRequested(state.model)) {
      return state;
    }
    const availableModels = await runtimeSession.getAvailableModels();
    if (!availableModels.some(isRequested)) {
      this.logger.warn(
        { requestedModel, sessionModel: modelToId(state.model) },
        "OMP resumed on the session's model because the requested model is unavailable",
      );
      return state;
    }
    await runtimeSession.setModel(provider, id);
    return runtimeSession.getState();
  }

  private buildRestartRuntime(
    startInput: OmpStartSessionInput,
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
  ): OmpAgentSessionOptions["restartRuntime"] {
    return async (sessionFile, modeId) => {
      const launchMode = this.resolveLaunchMode(modeId, config.providerOptions);
      const next = await this.resolveRuntime(config.providerOptions).startSession({
        ...startInput,
        model: config.model,
        thinkingOptionId: normalizeOmpThinkingOption(config.thinkingOptionId) ?? undefined,
        modeId: launchMode.modeId,
        extraArgs: launchMode.extraArgs,
        ...(!startInput.noSession && sessionFile ? { session: sessionFile } : {}),
      });
      let hostTools: OmpHostToolRouter | undefined;
      try {
        hostTools = await this.configureNativePaseoTools(
          next,
          launchContext?.paseoTools,
          config,
          startInput,
        );
        const state = await next.getState();
        await this.restoreFastMode(next, config, state);
        const canStopBackgroundJobs = await supportsOmpBackgroundJobKill(next, this.logger);
        return { runtimeSession: next, hostTools, canStopBackgroundJobs };
      } catch (error) {
        await hostTools?.close();
        await next.close().catch(() => undefined);
        throw error;
      }
    };
  }

  async fetchCatalog(
    options: FetchCatalogOptions,
    context?: ProviderRefreshContext,
  ): Promise<ProviderCatalog> {
    const launchMode = this.resolveLaunchMode(undefined, options.providerOptions);
    let runtimeSession: OmpRuntimeSession | undefined;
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
        runtimeSession = await this.resolveRuntime(options.providerOptions).startSession({
          cwd: options.scope === "global" ? homedir() : options.cwd,
          protocolMode: "rpc-ui",
          modeId: launchMode.modeId,
          // Catalogue sessions only answer get_available_models. --no-skills stops OMP's
          // startup routing-hint compression calls, which the close would cancel every
          // refresh. Never add --no-tools: it skips provider extensions, and
          // get_available_models then never answers.
          extraArgs: [...launchMode.extraArgs, "--no-skills", "--no-session", "--no-title"],
          signal: context?.signal,
        });
        if (context?.signal.aborted) await closeSession();
      });
      if (!runtimeSession) throw new Error("OMP catalog runtime did not start");
      const catalogSession = runtimeSession;
      const models = (
        await runProviderRefreshActivity(context, "get_available_models", () =>
          catalogSession.getAvailableModels(null),
        )
      ).map((model) => mapOmpModel(model, this.provider));
      return { models, modes: [...OMP_MODES] };
    } finally {
      context?.signal.removeEventListener("abort", handleAbort);
      await closeSession();
    }
  }

  async listControls(config: AgentSessionConfig): Promise<AgentDraftControls> {
    const options = config.providerOptions ?? {};
    const launchMode = this.resolveLaunchMode(config.modeId, options);
    const probe = await this.resolveRuntime(options).startSession({
      cwd: config.cwd,
      protocolMode: "rpc-ui",
      model: config.model,
      modeId: launchMode.modeId,
      noSession: true,
      extraArgs: [...launchMode.extraArgs, "--no-skills", "--no-title"],
    });
    try {
      const state = await probe.getState();
      if (!hasOmpFastMode(state)) return { controls: [], options };

      return {
        controls: [OMP_FAST_CONTROL],
        options: { fast_mode: state.fastModeEnabled, ...options },
      };
    } finally {
      await probe.close();
    }
  }

  async listImportableSessions(
    options?: ListImportableSessionsOptions,
  ): Promise<ImportableProviderSession[]> {
    return await listOmpImportableSessions({
      ...options,
      sessionDir: resolveOmpProviderOptions(options?.providerOptions).runtimeOptions.sessionDir,
      runtimeSettings: this.runtimeSettings,
    });
  }

  async importSession(input: ImportProviderSessionInput, context: ImportProviderSessionContext) {
    const descriptorOptions = {
      sessionDir: resolveOmpProviderOptions(context.config.providerOptions).runtimeOptions
        .sessionDir,
      runtimeSettings: this.runtimeSettings,
    };
    const importConfig = await readOmpImportSessionConfig(
      input.providerHandleId,
      descriptorOptions,
    );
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
      const launch = await this.resolveOmpLaunch();
      const availability = await checkProviderLaunchAvailable(launch);
      return availability.available;
    } catch {
      return false;
    }
  }

  async getDiagnostic(): Promise<{ diagnostic: string }> {
    try {
      const launch = await this.resolveOmpLaunch();
      const availability = await checkProviderLaunchAvailable(launch);
      const binaryRows = await buildBinaryDiagnosticRows(launch, availability, {
        versionCommand: {
          command: availability.resolvedPath ?? launch.command,
          args: [...launch.args, "--version"],
          env: this.runtimeSettings?.env,
        },
      });
      const version = binaryRows.find((row) => row.label === "Version")?.value ?? "unknown";
      const env = { ...process.env, ...this.runtimeSettings?.env };
      const paths = resolveOmpDiagnosticPaths(env);
      const bunVersion =
        (process.versions as NodeJS.ProcessVersions & { bun?: string }).bun ?? "unavailable";

      return {
        diagnostic: formatProviderDiagnostic("Oh My Pi (OMP)", [
          ...(await buildCommandResolutionDiagnosticRows(launch, {
            knownBinaryNames: ["omp", launch.command],
            pathValue: env.PATH ?? env.Path,
          })),
          ...binaryRows,
          { label: "Version support", value: formatOmpVersionSupport(version) },
          { label: "Active profile", value: paths.profile },
          { label: "Config root", value: paths.configRoot },
          { label: "Agent directory", value: paths.agentDir },
          {
            label: "Agent database",
            value: `${paths.agentDb} (${existsSync(paths.agentDb) ? "found" : "not found"})`,
          },
          { label: "XDG data root", value: paths.xdgDataRoot },
          { label: "XDG state root", value: paths.xdgStateRoot },
          { label: "XDG cache root", value: paths.xdgCacheRoot },
          {
            label: "Bun runtime",
            value: `${bunVersion}; npm-installed OMP requires Bun >= 1.3.14`,
          },
        ]),
      };
    } catch (error) {
      this.logger.debug({ err: error }, "OMP diagnostic lookup failed");
      return {
        diagnostic: formatProviderDiagnosticError("Oh My Pi (OMP)", error),
      };
    }
  }

  private resolveLaunchMode(
    modeId: string | undefined,
    providerOptions?: Record<string, unknown>,
  ): {
    modeId: string;
    extraArgs: string[];
  } {
    return resolveOmpLaunchMode(modeId, resolveOmpProviderOptions(providerOptions).modelRoles);
  }

  private resolveRuntime(providerOptions: Record<string, unknown> | undefined): OmpRuntime {
    const { runtimeOptions } = resolveOmpProviderOptions(providerOptions);
    return this.runtime ?? createRuntime(this.logger, this.runtimeSettings, runtimeOptions);
  }

  private async resolveOmpLaunch(): Promise<ResolvedProviderLaunch> {
    return resolveProviderLaunch({
      commandConfig: this.runtimeSettings?.command,
      defaultBinary: "omp",
    });
  }
}

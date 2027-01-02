import { isDeepStrictEqual } from "node:util";
import { setImmediate } from "node:timers/promises";
import type {
  AttachedAgentTool,
  PluginSessionsRuntime,
  SessionOpenAgentFacts,
  SessionOpenWireRequest,
} from "../plugins/agent-tools.js";
import { LaunchWrapUnsupportedError, ProviderOptionsValidationError } from "./provider-options.js";
import type { AgentToolResult } from "@getpaseo/plugin/server";
import type { RuntimeCleanupCandidate } from "./idle-runtime-cleanup/index.js";
import { AgentNotFoundError, ensureAgentLoaded } from "./agent-loading.js";
import {
  AgentModeUnavailableError,
  AgentTurnBusyError,
  AgentTurnChangedError,
  isCommand,
} from "./agent-prompt.js";
import { TimelineProjection, type ProjectedTimelineRow } from "./timeline-projection.js";
import { lastAssistantMessageText } from "./assistant-message.js";
import type { PluginLifecycle } from "../plugins/lifecycle/index.js";
import { describeHookAgent, publishAgentStream } from "../plugins/lifecycle/index.js";
import {
  intersectDaemonCallers,
  SYSTEM_PLUGIN_CALLER,
  type DaemonCaller,
} from "../authorization/index.js";
import { applyRecordPatch } from "../record-patch.js";
import { AGENT_IDENTITY_ENV } from "../paseo-env.js";
import type {
  PluginSessionOpenCapabilities,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  matchesSessionQuery,
  normalizeImportSessionQuery,
} from "@getpaseo/plugin/internal/session-search";
import { stat } from "node:fs/promises";
import {
  AGENT_LIFECYCLE_STATUSES,
  type AgentLifecycleStatus,
} from "@getpaseo/protocol/agent-lifecycle";
import {
  getParentAgentIdFromLabels,
  hasOpenAgentTab,
  isDelegatedAgent,
  isOpenAgentTabLabel,
  PARENT_AGENT_ID_LABEL,
  PARENT_SERVER_ID_LABEL,
} from "@getpaseo/protocol/agent-labels";
import type { Logger } from "pino";
import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";
import { z } from "zod";
import type { TerminalManager } from "../../terminal/terminal-manager.js";

import {
  AgentTurnStartCanceledError,
  getAgentStreamEventTurnId,
  type TurnTerminalEvent,
  isTurnTerminalEvent,
  type AgentCapabilityFlags,
  type AgentClient,
  type AgentCreateSessionOptions,
  type AgentResumePurpose,
  resolveResumeSessionConfig,
  type AgentResumeSessionOptions,
  type AgentDraftControls,
  type AgentOptionControl,
  type AgentLaunchContext,
  type AgentSlashCommand,
  type AgentMode,
  type AgentModelDefinition,
  type AgentPermissionRequest,
  type AgentPermissionResponse,
  type AgentPermissionResult,
  type AgentPersistenceHandle,
  type AgentProviderNotice,
  type AgentPromptInput,
  type AgentProvider,
  type AgentRunOptions,
  type AgentSteerOptions,
  type AgentRunResult,
  type AgentSession,
  type AgentSessionConfig,
  type SteerResult,
  type AgentStreamEvent,
  type AgentTimelineItem,
  type TimelineDelivery,
  type AgentMetric,
  type HistoryReply,
  type AgentUsage,
  type AgentRuntimeInfo,
  type ConversationRewindResult,
  type ImportedTimelineEntry,
  type ImportableProviderSession,
  type ListImportableSessionsOptions,
  type ProviderSwitchTimelineItem,
  RewindAppliedError,
  RewindNotAppliedError,
  checkClientAvailability,
} from "./agent-sdk-types.js";
import { buildArchivedAgentRecord, type ArchivedStoredAgentRecord } from "./agent-archive.js";
import type {
  JsonValue,
  ProviderOptions,
  UploadedImage,
  UserMessageAuthor,
} from "@getpaseo/protocol/agent-types";
import {
  dedupeSlashCommands,
  normalizeThinkingOptionId,
  toStoredAgentRecord,
} from "./agent-projections.js";
import { sanitizeAgentMetrics, withModelMetric } from "./agent-metrics.js";
import {
  applyProviderOptionsPatch,
  exposeFeatureValuesToHook,
  convertLegacyOptions,
  convertLegacyClaudeUltracode,
  MalformedLegacyOptionError,
  resolveAdapter,
  foldHookFeatureValues,
  type ProviderOptionsPatch,
} from "./option-controls.js";
import { answerFromToolPolicy, inheritToolPolicy, preapprovedMcpTools } from "./tool-policy.js";
import { startAgentRun } from "./agent-prompt.js";
import {
  appendUniquePreviousSession,
  clearPersistedSessionTruth,
  nextAgentUpdatedAt,
  providerSessionHandles,
  type SerializableAgentConfig,
  type StoredAgentRecord,
  type AgentStorage,
} from "./agent-storage.js";
import {
  buildProviderSwitchHandoff,
  prependHandoffAttachment,
  promptHasChatHistoryAttachment,
  renderProviderPromptText,
} from "./provider-switch/index.js";
import type { AgentOwner } from "./agent-owner.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
} from "./agent-timeline-store-types.js";
import {
  AgentTimeline,
  type DeliveryEvidence,
  type DeliveryKeys,
  type TimelineAppendResult,
  type TimelineCommit,
  type TimelineHead,
  type TimelinePrompts,
  type TimelineEntry,
  type TimelineIngestResult,
  type TimelineProviderSwitchIntent,
  type TimelineRetirementCommit,
  type TimelineRewindIntent,
  type TimelineScope,
  type TimelineSearchOptions,
  type TimelineSearchResult,
  type TimelineWalkBackOptions,
} from "./timeline/index.js";
import {
  AGENT_STREAM_COALESCE_DEFAULT_WINDOW_MS,
  AgentStreamCoalescer,
} from "./agent-stream-coalescer.js";
import { limitAgentTimelineItemContent } from "./agent-timeline-content.js";
import {
  AgentRunState,
  type ForegroundPromptStart,
  type ForegroundTurnWaiter,
  type PendingForegroundRun,
  type SessionEvent,
} from "./agent-run-state.js";
import {
  invokeRewindCapability,
  RewindOutcomeUnknownError,
  type RewindMode,
} from "./rewind/rewind.js";
import {
  getNotificationOnlySourceAgentIds,
  parseAgentMessage,
  projectAgentMessages,
  type AgentPromptSource,
} from "./agent-messages/index.js";
import { isStaleProviderSessionError } from "./stale-provider-session-error.js";
import { DefaultProviderExecutableNotFoundError } from "./provider-launch-config.js";
import { AgentMcpTokenRegistry } from "./mcp-token-registry.js";
import {
  hasInternalPaseoMcpServer,
  PASEO_MCP_SERVER_NAME,
  stripInternalPaseoMcpServer,
  withRuntimePaseoMcpServer,
} from "./runtime-mcp-config.js";
import { resolveCreateAgentTitles } from "./create-agent-title.js";
import type { PaseoToolCatalogFactory } from "./tools/types.js";
import {
  isPaseoToolPolicyEnabled,
  offersAnyAgentToolInGroup,
  offersBuiltinTool,
} from "./paseo-tool-policy.js";
import { buildDefaultPaseoSystemPrompt, composeDaemonSystemPrompt } from "./system-prompt.js";
import {
  resolveDaemonToolsFromConfigOptions,
  type ResolvedDaemonToolsConfig,
} from "../tools-config.js";
import {
  ProviderSubagentStore,
  type ProviderSubagentDescriptor,
  type ProviderSubagentStoreEvent,
} from "./provider-subagents/store.js";
import {
  AgentBackgroundWorkStore,
  isDaemonBackgroundWorkItem,
  type AgentBackgroundWorkItem,
  type DaemonBackgroundWorkInput,
  type DaemonBackgroundWorkKey,
} from "./background-work/index.js";
import { countedBackgroundWork } from "@getpaseo/protocol/agent-state-bucket";
import { withTimeout } from "../../utils/promise-timeout.js";
import {
  buildSessionConfig,
  extractAttention,
  resolveStoredAgentUpdatedAt,
  toAgentPersistenceHandle,
} from "../persistence-hooks.js";

const RELOAD_SESSION_CLOSE_TIMEOUT_MS = 3_000;
const INTERRUPT_SESSION_TIMEOUT_MS = 30_000;
const FORCE_INTERRUPT_MIN_ELAPSED_MS = 2_000;
const FORCE_INTERRUPT_RESCUE_TIMEOUT_MS = 10_000;
const INTERRUPT_SETTLEMENT_TIMEOUT_MS = 2_000;
const IMPORTABLE_SESSION_LIST_TIMEOUT_MS = 90_000;

type TimeoutResult = "completed" | "timed_out";

/** How settling an open rewind ended: nothing open, retired, abandoned unchanged, or still open. */
type RewindSettlement = "none" | "retired" | "abandoned" | "open";

interface ActiveStopCancellation {
  canForce: boolean;
  startedAt: number;
  forceRequested: boolean;
  forcePromise: Promise<void> | null;
  forceStarted: Promise<void>;
  notifyForceStarted: () => void;
  startForce: (() => Promise<void> | null) | null;
  resultPromise: Promise<AgentRunCancellationResult>;
}

function submittedPromptText(prompt: AgentPromptInput): string {
  if (typeof prompt === "string") {
    return prompt;
  }
  if (!Array.isArray(prompt)) {
    return "";
  }
  return prompt
    .flatMap((block) => (block.type === "text" && !("mimeType" in block) ? [block.text] : []))
    .join("\n")
    .trim();
}

function toSerializableAgentConfig(config: AgentSessionConfig): SerializableAgentConfig {
  return {
    ...(config.modeId ? { modeId: config.modeId } : {}),
    ...(config.model ? { model: config.model } : {}),
    ...(config.thinkingOptionId ? { thinkingOptionId: config.thinkingOptionId } : {}),
    ...(config.providerOptions !== undefined ? { providerOptions: config.providerOptions } : {}),
    ...(config.toolPolicy ? { toolPolicy: structuredClone(config.toolPolicy) } : {}),
    ...(config.systemPrompt ? { systemPrompt: config.systemPrompt } : {}),
    ...(config.mcpServers ? { mcpServers: config.mcpServers } : {}),
  };
}

/** The session lists the modes it accepts. A mode it does not list can never succeed. */
function assertModeListed(params: {
  agent: Pick<ManagedAgent, "provider" | "availableModes" | "availableModesLoaded">;
  modeId: string;
  cause?: unknown;
}): void {
  const { agent, modeId, cause } = params;
  if (!agent.availableModesLoaded) return;
  if (agent.availableModes.length === 0) {
    const message =
      cause instanceof Error && cause.message
        ? cause.message
        : `${agent.provider} does not expose selectable modes`;
    throw new AgentModeUnavailableError(message, cause !== undefined ? { cause } : undefined);
  }
  if (agent.availableModes.some((mode) => mode.id === modeId)) return;
  const valid = agent.availableModes.map((mode) => mode.id).join(", ");
  throw new AgentModeUnavailableError(
    `Invalid mode "${modeId}" for ${agent.provider}. Valid modes are: ${valid}`,
    cause !== undefined ? { cause } : undefined,
  );
}

export class AgentManagerShuttingDownError extends Error {
  constructor() {
    super("Agent manager is shutting down");
    this.name = "AgentManagerShuttingDownError";
  }
}

/** A provider switch named the provider the agent is already on. */
export class AgentAlreadyOnProviderError extends Error {
  constructor(agentId: string, provider: AgentProvider) {
    super(`Agent ${agentId} is already using provider '${provider}'`);
    this.name = "AgentAlreadyOnProviderError";
  }
}

export interface SwitchAgentProviderInput {
  toProvider: AgentProvider;
  model?: string | null;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  providerOptions?: ProviderOptions | null;
  /** Initiating caller context for target session open hooks. */
  caller?: DaemonCaller;
  /**
   * Cut a running turn for the switch instead of rejecting it. The cut is not a Stop. A target
   * that is disabled or unavailable leaves the turn running.
   */
  interruptRunning?: boolean;
  /**
   * Let `interruptRunning` cut a turn that waits on a permission, which denies it. Without this
   * an unanswered permission refuses the switch.
   */
  clearPendingPermissions?: boolean;
}

type RunCancellationCause = "reload" | "replace" | "rewind" | "stop" | "switch";

export class AgentRunCancellationError extends Error {
  constructor(agentId: string, action: RunCancellationCause) {
    super(
      `Cannot ${action} agent ${agentId} because its active run cancellation was not acknowledged`,
    );
    this.name = "AgentRunCancellationError";
  }
}

export type AgentRunCancellationResult =
  | { status: "not_running" }
  | { status: "settled" }
  | { status: "refused" };

/** A session that will run in a directory needs that directory to be there. */
async function assertUsableWorkingDirectory(cwd: string): Promise<void> {
  try {
    const stats = await stat(cwd);
    if (!stats.isDirectory()) {
      throw new Error(`Working directory is not a directory: ${cwd}`);
    }
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      throw new Error(`Working directory does not exist: ${cwd}`, { cause: error });
    }
    if (error instanceof Error) {
      throw error;
    }
    throw new Error(`Failed to access working directory: ${cwd}`, { cause: error });
  }
}

interface ResumeAgentOptions {
  createdAt?: Date;
  updatedAt?: Date;
  lastUserMessageAt?: Date | null;
  labels?: Record<string, string>;
  metadata?: AgentMetadata;
  workspaceId?: string;
  owner?: AgentOwner;
  background?: boolean;
  attention?: AttentionState;
  internal?: boolean;
  approveProjectResources?: boolean;
  caller?: DaemonCaller;
}

interface PluginToolCall {
  pluginId: string;
  toolName: string;
  agentId: string;
  input: unknown;
  signal?: AbortSignal;
}

interface StopAgentBackgroundWorkOptions {
  agentId: string;
  itemId: string;
  stopToken: string;
  canManageAutomation?: boolean;
}

async function resolveResumePurpose(
  record: StoredAgentRecord | null,
  requested: AgentResumePurpose | undefined,
  cwd: string,
): Promise<AgentResumePurpose> {
  if (!record) return requested ?? "interactive";
  if (record.archivedAt) return "history";
  if (requested !== "history") return "interactive";
  try {
    await stat(cwd);
    return "interactive";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "history";
    throw error;
  }
}

interface PreparedSessionConfig {
  storedConfig: AgentSessionConfig;
  paseoToolPolicy: ProviderPaseoToolsPolicy | undefined;
}

interface NormalizeConfigOptions {
  resolveDefaultModel?: boolean;
  env?: Record<string, string>;
  /** Defaults to interactive. A history load reads persisted state and runs nothing. */
  purpose?: AgentResumePurpose;
}

interface TimeoutOptions {
  operation: Promise<void>;
  timeoutMs: number;
  onLateError?: (error: unknown) => void;
}

function formatProviderList(providers: readonly string[]): string {
  return providers.length > 0 ? providers.join(", ") : "none";
}

export { AGENT_LIFECYCLE_STATUSES, type AgentLifecycleStatus };
export type {
  AgentTimelineCursor,
  AgentTimelineFetchDirection,
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
  AgentTimelineWindow,
} from "./agent-timeline-store-types.js";

export type UsageObservedListener = (
  agentId: string,
  observation: Extract<AgentStreamEvent, { type: "usage_observed" }>,
) => void;

/**
 * Three-state config patch: `undefined` leaves the field alone, `null` clears back to default
 * (for `modeId`, asleep sessions clear to default while running sessions reject `null`),
 * and any concrete value sets the field. Empty/whitespace `modeId` strings are rejected on
 * both awake and asleep sessions.
 */
export interface AgentConfigPatch {
  modelId?: string | null;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  options?: ProviderOptionsPatch;
}

export interface ApplyAgentConfigOptions {
  expectedProvider?: AgentProvider;
}

function pickDefinedOptions(patch: ProviderOptionsPatch | undefined): ProviderOptionsPatch {
  if (!patch) return {};
  return Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
}

function normalizeConfigPatch(patch: AgentConfigPatch): AgentConfigPatch {
  const options = pickDefinedOptions(patch.options);
  const entries = Object.entries({
    ...patch,
    options: Object.keys(options).length > 0 ? options : undefined,
  }).filter(([, value]) => value !== undefined);
  return Object.fromEntries(entries) as AgentConfigPatch;
}

function normalizeConfigIdentifier(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  return value.trim().length > 0 ? value : null;
}

function setOrDeleteConfigKey<K extends "model" | "modeId" | "thinkingOptionId">(
  config: NonNullable<StoredAgentRecord["config"]>,
  key: K,
  value: string | null,
): void {
  if (value === null) {
    delete config[key];
    return;
  }
  config[key] = value;
}

function applyConfigModelField(input: {
  nextConfig: NonNullable<StoredAgentRecord["config"]>;
  runtimeInfo: AgentRuntimeInfo | undefined;
  modelId: string | null;
}): { nextRuntimeInfo: AgentRuntimeInfo | undefined; modelChanged: boolean } {
  const { nextConfig, runtimeInfo, modelId } = input;
  const normalizedModelId = normalizeConfigIdentifier(modelId);
  const previousModel = normalizeConfigIdentifier(nextConfig.model ?? runtimeInfo?.model);
  const previousRuntimeModel = normalizeConfigIdentifier(runtimeInfo?.model);
  const modelChanged =
    previousModel !== normalizedModelId ||
    (runtimeInfo !== undefined && previousRuntimeModel !== normalizedModelId);
  setOrDeleteConfigKey(nextConfig, "model", normalizedModelId);
  if (!runtimeInfo) {
    return { nextRuntimeInfo: undefined, modelChanged };
  }
  return {
    nextRuntimeInfo: { ...runtimeInfo, model: normalizedModelId },
    modelChanged,
  };
}

function mergeOwnProviderOptions(input: {
  options: ProviderOptions | undefined;
  patch: ProviderOptionsPatch;
}): ProviderOptions | undefined {
  const merged = applyProviderOptionsPatch(input);
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function applyConfigPatchToStoredRecord(input: {
  record: StoredAgentRecord;
  patch: AgentConfigPatch;
  existingOptions: ProviderOptions | undefined;
  updatedAt: string;
}): StoredAgentRecord {
  const { record, patch, existingOptions, updatedAt } = input;
  const nextConfig: NonNullable<StoredAgentRecord["config"]> = { ...record.config };
  let nextRuntimeInfo = record.runtimeInfo ? { ...record.runtimeInfo } : undefined;
  let nextLastModeId = record.lastModeId ?? null;
  let modelChanged = false;

  // Order matches live execution: model -> mode -> thinking -> options.
  if (patch.modelId !== undefined) {
    const applied = applyConfigModelField({
      nextConfig,
      runtimeInfo: nextRuntimeInfo,
      modelId: patch.modelId,
    });
    nextRuntimeInfo = applied.nextRuntimeInfo;
    modelChanged = applied.modelChanged;
  }

  if (patch.modeId !== undefined) {
    const normalizedModeId = normalizeConfigIdentifier(patch.modeId);
    setOrDeleteConfigKey(nextConfig, "modeId", normalizedModeId);
    nextLastModeId = normalizedModeId;
    if (nextRuntimeInfo) {
      nextRuntimeInfo.modeId = normalizedModeId;
    }
  }

  if (patch.thinkingOptionId !== undefined) {
    const normalizedThinkingOptionId = normalizeThinkingOptionId(patch.thinkingOptionId);
    setOrDeleteConfigKey(nextConfig, "thinkingOptionId", normalizedThinkingOptionId);
    if (nextRuntimeInfo) {
      nextRuntimeInfo.thinkingOptionId = normalizedThinkingOptionId;
    }
  }

  if (patch.options) {
    const mergedOptions = mergeOwnProviderOptions({
      options: existingOptions,
      patch: patch.options,
    });
    if (mergedOptions) {
      nextConfig.providerOptions = mergedOptions;
    } else {
      delete nextConfig.providerOptions;
    }
  }

  const nextRecord: StoredAgentRecord = {
    ...record,
    config: Object.keys(nextConfig).length > 0 ? nextConfig : null,
    lastModeId: nextLastModeId,
    ...(nextRuntimeInfo ? { runtimeInfo: nextRuntimeInfo } : {}),
    updatedAt,
  };
  if (modelChanged) {
    delete nextRecord.controls;
  }
  return nextRecord;
}

export type AgentManagerEvent =
  | { type: "out_of_band_completed"; agentId: string; commandId: string }
  | { type: "agent_state"; agent: ManagedAgent }
  | { type: "stored_agent_updated"; record: StoredAgentRecord }
  | {
      type: "agent_removed";
      agentId: string;
      workspaceId?: string;
      internal: boolean;
      title?: string | null;
      wasActive?: boolean;
      hasQueuedMessageFrom?: (subscriberAgentId: string) => boolean;
    }
  | { type: "provider_subagent"; event: ProviderSubagentStoreEvent }
  | {
      /** Active rows anchored in `[retireFromSeq, seq)` left the conversation; they stay stored. */
      type: "timeline_retirement";
      agentId: string;
      epoch: string;
      seq: number;
      retireFromSeq: number;
      /** Retirements of this history so far, including this one. */
      retirementCount: number;
    }
  | { type: "background_work"; agentId: string; items: AgentBackgroundWorkItem[] }
  /** The agents `agentId` awaits a finish notification from changed in number. */
  | { type: "waiting_on"; agentId: string }
  | {
      type: "agent_stream";
      agentId: string;
      event: AgentStreamEvent;
      seq?: number;
      /** Canonical stored row anchor (`timeline_rows.seq_start`); present for committed timeline rows. */
      seqStart?: number;
      epoch?: string;
      /** Retirements of the history when this row committed; present with `seq`. */
      retirementCount?: number;
      timestamp?: string;
    };

export type AgentSubscriber = (event: AgentManagerEvent) => void;

export interface SubscribeOptions {
  agentId?: string;
  replayState?: boolean;
  /** Receive events for internal agents too. Off by default for global subscribers. */
  includeInternal?: boolean;
}

type ProviderSubagentStreamEvent = Extract<AgentStreamEvent, { type: "provider_subagent" }>;

/** The child history to bring into a timeline that initialization did not already fill. */
function replayedSubagentEvents(
  session: AgentSession,
  timeline: "created" | "kept" | "imported",
  providerImport: ProviderImportRegistration | undefined,
): readonly ProviderSubagentStreamEvent[] {
  if (providerImport) return providerImport.subagents;
  if (timeline !== "kept") return [];
  return session.replayedSubagents?.() ?? [];
}

interface ProviderHistory {
  entries: TimelineEntry[];
  subagents: ProviderSubagentStreamEvent[];
  sessionMetrics?: AgentMetric[];
  replies: HistoryReply[];
}

/** What Reload agent found in the provider's history; see `reconcileProviderHistory`. */
export type ProviderHistoryReconcile =
  | { kind: "unchanged" }
  | { kind: "appended" }
  | { kind: "diverged"; reason: string }
  | { kind: "rewind_open" };

export type ImportablePersistedAgentQueryOptions = Omit<ListImportableSessionsOptions, "signal"> & {
  /**
   * When set, only providers in this set are scanned, in addition to the
   * built-in importable allowlist + enabled + non-derived rules.
   */
  providerFilter?: Set<string>;
};

interface ImportAgentSessionInput {
  provider: AgentProvider;
  providerHandleId: string;
  cwd: string;
  workspaceId: string;
  assertWorkspaceActive: () => Promise<void>;
  labels?: Record<string, string>;
}

interface ProviderImportRegistration {
  reservation: ProviderSessionReservation;
  history: readonly TimelineEntry[];
  subagents: readonly ProviderSubagentStreamEvent[];
  assertWorkspaceActive: ImportAgentSessionInput["assertWorkspaceActive"];
}

export interface ManagedImportableProviderSession extends ImportableProviderSession {
  provider: AgentProvider;
}

export interface ImportableSessionProviderError {
  provider: AgentProvider;
  message: string;
}

export interface ManagedImportableSessionsResult {
  sessions: ManagedImportableProviderSession[];
  providerErrors: ImportableSessionProviderError[];
}

export interface AgentAttentionEvent {
  agentId: string;
  provider: AgentProvider;
  reason: "finished" | "error" | "permission";
  finishedTurnId?: string;
  /** When the agent's current unread attention started; null when the agent is read. */
  attentionTimestamp: Date | null;
}

export type AgentAttentionCallback = (event: AgentAttentionEvent) => void;

/** Which agents each agent awaits updates from. Agent subscriptions own the answer. */
export interface AwaitedAgents {
  awaitedCount(agentId: string): number;
  localAwaitedCount?(agentId: string): number;
  listAwaitedAgentIds(): string[];
  onAwaitedChange(listener: (agentId: string) => void): () => void;
  beginAgentArchive?(agentId: string): () => void;
}

export interface AgentArchivedContext {
  actorAgentId?: string;
  title?: string | null;
  wasActive: boolean;
  hasQueuedMessageFrom?: (subscriberAgentId: string) => boolean;
}

export type AgentArchivedCallback = (
  agentId: string,
  context?: AgentArchivedContext,
) => Promise<void> | void;

export interface AgentRemovedContext {
  title?: string | null;
  wasActive: boolean;
  hasQueuedMessageFrom?: (subscriberAgentId: string) => boolean;
}

export type AgentRemovedCallback = (
  agentId: string,
  context?: AgentRemovedContext,
) => Promise<void> | void;

export type AgentDetachedCallback = (agentId: string) => Promise<void> | void;

export interface PreClosureActiveState {
  wasActive: boolean;
  hasQueuedMessageFrom: (subscriberAgentId: string) => boolean;
}

export interface PendingResumeCancellation {
  /** This call dropped the resume. False when an earlier one did and is still storing that. */
  dropped: boolean;
  persisted: Promise<void>;
}

/** Turns a daemon restart still owes agents that have not been resumed yet. */
export interface PendingResumes {
  /** The agent's resume has not been sent yet. */
  hasPending(agentId: string): boolean;
  /** A prompt reached the agent, so it no longer needs its resume. True if it still had one. */
  supersedePending(agentId: string): boolean;
  /** Drop the agent's resume. Null when it has none left and nothing is being stored. */
  cancelPending(agentId: string): PendingResumeCancellation | null;
}

export interface ArchivedQueueBoundary {
  /** Message IDs currently queued or awaiting startup purge for `agentId`. */
  pendingIds(agentId: string): readonly string[];
  /** Sources of messages currently queued in memory for `agentId`, captured before clearing. */
  pendingSources?(agentId: string): ReadonlyArray<AgentPromptSource | null>;
  /** Clears the recipient's durable queue on archive and reports whether storage succeeded. */
  clearArchived(
    agentId: string,
    options?: { actorAgentId?: string; recipientTitle?: string | null },
  ): Promise<{ cleared: true } | { cleared: false; unclearedIds: readonly string[] }>;
}

interface LifecycleMutationTail {
  settled: Promise<void>;
  archive?: { requestedArchivedAt?: string; result: Promise<{ archivedAt: string }> };
}

interface NativeArchiveTarget {
  provider: AgentProvider;
  handle: AgentPersistenceHandle;
  nativeSessionId: string;
  storeKey: string | undefined;
  lockKey: string | undefined;
  wasEnabled: boolean;
  role: "current" | "previous";
}

interface ProviderSessionReservation {
  reserve(sessions: readonly StoredAgentRecord["persistence"][]): Promise<void>;
  assertStoresUnchanged(): void;
  settle<T>(options: {
    registeringAgent?: ActiveManagedAgent;
    validate?: () => Promise<void> | void;
    activate: () => Promise<T> | T;
  }): Promise<T>;
  retainUnclosed(sessions?: readonly StoredAgentRecord["persistence"][]): void;
  release(): void;
}

export interface ProviderAvailability {
  provider: AgentProvider;
  available: boolean;
  error: string | null;
}

interface AgentManagerRescueTimeouts {
  reloadSessionCloseMs?: number;
  interruptSessionMs?: number;
}

interface ProviderEnabledFlag {
  nativeSessionStoreKey?: AgentClient["nativeSessionStoreKey"];
  enabled: boolean;
  derivedFromProviderId?: string | null;
}
type ProviderEnabledMap = Partial<Record<AgentProvider, ProviderEnabledFlag>>;
type ProviderClientMap = Partial<Record<AgentProvider, AgentClient>>;

export interface CreateAgentOptions {
  /** Runtime-only intent from an interactive user-session boundary. */
  approveProjectResources?: boolean;
  labels?: Record<string, string>;
  metadata?: AgentMetadata;
  initialPrompt?: string;
  env?: Record<string, string>;
  persistSession?: boolean;
  initialTitle?: string | null;
  // undefined is an explicit decision: the agent never appears in the sidebar.
  workspaceId: string | undefined;
  owner?: AgentOwner;
  /** Background agents stay out of discovery, tabs, tracks and attention. Fixed at creation. */
  background?: boolean;
  /** Initiating caller context for create/open hooks; never pollutes active turn caller. */
  caller?: DaemonCaller;
}

/** A provider's first session belongs to a new agent, or to a stored one with none to resume. */
type FirstSessionOrigin =
  | { kind: "created" }
  | { kind: "reopened"; record: StoredAgentRecord; publishWhenReady?: boolean };

export interface AgentManagerOptions {
  pluginLifecycle?: PluginLifecycle;
  /** An internal workspace makes every agent created inside it internal. */
  clients?: ProviderClientMap;
  providerDefinitions?: ProviderEnabledMap;
  idFactory?: () => string;
  registry?: AgentStorage;
  onAgentAttention?: AgentAttentionCallback;
  onWorkspaceStateMayHaveChanged?: (params: { cwd: string }) => void;
  timeline?: AgentTimeline;
  terminalManager?: TerminalManager | null;
  mcpBaseUrl?: string;
  mcpTokenRegistry?: AgentMcpTokenRegistry;
  pluginSessions?: PluginSessionsRuntime;
  paseoToolsEnabled?: boolean;
  paseoToolCatalogFactory?: PaseoToolCatalogFactory;
  hasActiveVoiceTools?: (agentId: string) => boolean;
  resolvePaseoToolPolicy?: (provider: AgentProvider) => ProviderPaseoToolsPolicy | undefined;
  /** Resolve project-resource trust by opaque workspace ID. Missing/error is untrusted. */
  resolveWorkspaceProjectResourceApproval?: (workspaceId: string, cwd: string) => Promise<boolean>;
  appendSystemPrompt?: string;
  /** Whether interactive agents also get Paseo's built-in system prompt. */
  defaultSystemPromptEnabled?: boolean;
  /** The host's built-in tool switches, read at each launch. */
  resolvePaseoToolsConfig?: () => ResolvedDaemonToolsConfig;
  agentStreamCoalesceWindowMs?: number;
  rescueTimeouts?: AgentManagerRescueTimeouts;
  beforeSteerUnavailableFallback?: (input: {
    agentId: string;
    expectedTurnId: string;
  }) => Promise<void>;
  logger: Logger;
}

export type ActiveTurnSteerDispatchResult =
  | { status: "inactive" | "steered" | "busy" }
  | { status: "replaced"; iterator: AsyncGenerator<AgentStreamEvent> };

export interface AgentPromptSubmissionOptions extends AgentRunOptions {
  /** Daemon timeline metadata for uploaded image attachments; never forwarded to providers. */
  uploadedImages?: readonly UploadedImage[];
  /** Per-message uploaded images for multi-row queued batches so images never leak across rows. */
  uploadedImagesByMessageId?: ReadonlyMap<string, readonly UploadedImage[]>;
  /** The account behind each person's message, keyed by message id; recorded on its timeline row. */
  authorsByMessageId?: ReadonlyMap<string, UserMessageAuthor>;
  /** Initiating caller context for turn/permission hooks; stripped before provider `run`. */
  caller?: DaemonCaller;
}

export interface AgentPromptSteerOptions extends AgentSteerOptions {
  /** Daemon timeline metadata for uploaded image attachments; never forwarded to providers. */
  uploadedImages?: readonly UploadedImage[];
  /** Per-message uploaded images for multi-row queued batches so images never leak across rows. */
  uploadedImagesByMessageId?: ReadonlyMap<string, readonly UploadedImage[]>;
  /** The account behind each person's message, keyed by message id; recorded on its timeline row. */
  authorsByMessageId?: ReadonlyMap<string, UserMessageAuthor>;
  /** Whether unavailable/rejected mid-turn steering may cancel and replace the running turn. */
  allowReplace?: boolean;
  /** Initiating caller context for cross-account steer policy; stripped before provider `steer`. */
  caller?: DaemonCaller;
}

function stripSteerOptions(
  options?: AgentPromptSteerOptions,
): AgentPromptSubmissionOptions | undefined {
  if (!options) return undefined;
  const { clearPendingPermissions: _, allowReplace: _allowReplace, ...runOptions } = options;
  return runOptions;
}

function formatSubmittedTimelineItem(input: {
  item: AgentTimelineItem;
  clientMessageId: string;
  messageId: string | undefined;
  perMessageImages: ReadonlyMap<string, readonly UploadedImage[]> | undefined;
  authorsByMessageId: ReadonlyMap<string, UserMessageAuthor> | undefined;
}): AgentTimelineItem {
  const { item, clientMessageId, messageId, perMessageImages, authorsByMessageId } = input;
  if (item.type !== "user_message") return item;
  const rowClientMessageId = item.clientMessageId ?? messageId ?? clientMessageId;
  const rowImages = perMessageImages ? [...(perMessageImages.get(rowClientMessageId) ?? [])] : null;
  const author = authorsByMessageId?.get(rowClientMessageId);
  return {
    ...item,
    ...(messageId ? { messageId: item.clientMessageId ?? messageId } : {}),
    ...(rowImages && rowImages.length > 0 ? { images: rowImages } : {}),
    ...(author ? { author } : {}),
  };
}

function resolveProjectedProviderPromptText(rawText: string): {
  fallback: string;
  byMessageId: ReadonlyMap<string, string>;
} {
  const projected = projectAgentMessages({ type: "user_message", text: rawText });
  const byMessageId = new Map<string, string>();
  let singleText: string | undefined;
  let userCount = 0;
  for (const item of projected) {
    if (item.type !== "user_message") continue;
    userCount += 1;
    singleText = item.text;
    if (item.clientMessageId) {
      byMessageId.set(item.clientMessageId, item.text);
    }
  }
  return {
    fallback: userCount === 1 && singleText !== undefined ? singleText : rawText,
    byMessageId,
  };
}

function toProviderRunOptions(options?: AgentPromptSubmissionOptions): AgentRunOptions | undefined {
  if (!options) return undefined;
  const {
    uploadedImages: _,
    uploadedImagesByMessageId: _byMsg,
    authorsByMessageId: _authors,
    caller: _caller,
    ...providerOptions
  } = options;
  return providerOptions;
}

function toProviderSteerOptions(options?: AgentPromptSteerOptions): AgentSteerOptions | undefined {
  if (!options) return undefined;
  const {
    uploadedImages: _,
    uploadedImagesByMessageId: _byMsg,
    authorsByMessageId: _authors,
    allowReplace: _allowReplace,
    caller: _caller,
    ...providerOptions
  } = options;
  return providerOptions;
}

export interface WaitForAgentOptions {
  signal?: AbortSignal;
  waitForActive?: boolean;
}

export interface WaitForAgentResult {
  status: AgentLifecycleStatus;
  permission: AgentPermissionRequest | null;
  lastMessage: string | null;
}

export interface WaitForAgentStartOptions {
  signal?: AbortSignal;
}

export type AttentionState =
  | { requiresAttention: false }
  | {
      requiresAttention: true;
      attentionReason: "finished" | "error" | "permission";
      attentionTimestamp: Date;
    };

/** Private helpers and background agents report to their creator, never to the user. */
function raisesAttention(agent: Pick<ManagedAgent, "internal" | "background">): boolean {
  return !agent.internal && !agent.background;
}

/** The attention a read agent gets back when marked unread; null while it is still working. */
function unreadAttentionReason(status: AgentLifecycleStatus): "finished" | "error" | null {
  if (status === "idle" || status === "closed") return "finished";
  if (status === "error") return "error";
  return null;
}

function resolveInitialAttention(input: AttentionState | undefined): AttentionState {
  if (input == null || !input.requiresAttention) {
    return { requiresAttention: false };
  }
  return {
    requiresAttention: true,
    attentionReason: input.attentionReason,
    attentionTimestamp: new Date(input.attentionTimestamp),
  };
}

interface StreamEventFlags {
  shouldDispatchEvent: boolean;
  shouldNotifyWaiters: boolean;
  caller?: DaemonCaller;
}

type ActiveTurnTerminalDisposition = "closed_current" | "stale" | "untracked";

interface TurnOutcome {
  type: TurnTerminalEvent["type"];
  turnId?: string;
}

/**
 * What `emitState` stores when its caller takes part in storing. Omitted, it stores the agent.
 * "changes": the caller has stored it, so only what this update itself changes.
 * "deferred": the caller stores it afterwards, so nothing here.
 */
type EmitStatePersist = "changes" | "deferred";

type SnapshotOverrides = NonNullable<Parameters<AgentStorage["applySnapshot"]>[1]>;

interface HandleStreamEventOptions {
  delivery?: TimelineDelivery;
  fromHistory?: boolean;
}

interface StreamEventDispatch {
  agent: ActiveManagedAgent;
  event: AgentStreamEvent;
  options: HandleStreamEventOptions | undefined;
  isForegroundEvent: boolean;
  eventTurnId: string | undefined;
  terminalDisposition: ActiveTurnTerminalDisposition;
  flags: StreamEventFlags;
}

interface ManagedAgentBase {
  id: string;
  provider: AgentProvider;
  cwd: string;
  /**
   * Workspace this agent belongs to, stamped at creation. Independent of cwd:
   * cwd answers "where does it run", workspaceId answers "which workspace owns it".
   * Null/undefined for legacy agents created before ownership stamping.
   */
  workspaceId?: string;
  owner?: AgentOwner;
  capabilities: AgentCapabilityFlags;
  /** Whether `capabilities` was read from an interactive session (never true for history-only sessions). */
  capabilitiesLoaded?: boolean;
  config: AgentSessionConfig;
  /** Explicit launch overrides, before per-opening hooks and daemon-owned variables. */
  launchEnv?: Record<string, string>;
  runtimeInfo?: AgentRuntimeInfo;
  createdAt: Date;
  updatedAt: Date;
  availableModes: AgentMode[];
  /** Whether `availableModes` was loaded from an interactive session (or received via `mode_changed`). */
  availableModesLoaded?: boolean;
  /**
   * Last-known slash commands for the current interactive session:
   * `undefined` = never fetched yet, `null` = provider does not support `listCommands`, array = known commands.
   */
  commands?: AgentSlashCommand[] | null;
  controls?: AgentOptionControl[];
  /** `config.json` defaults deep-merged with `config.providerOptions`; refreshed on every state emit. */
  effectiveOptions?: ProviderOptions;
  currentModeId: string | null;
  pendingPermissions: Map<string, AgentPermissionRequest>;
  /** Owning turn ID per pending permission when the provider scoped the request to a turn. */
  pendingPermissionTurnIds: Map<string, string>;
  bufferedPermissionResolutions: Map<
    string,
    Extract<AgentStreamEvent, { type: "permission_resolved" }>
  >;
  inFlightPermissionResponses: Set<string>;
  /** Requests the tool policy answered, whose resolution no client has to hear about. */
  policyAnsweredPermissions: Set<string>;
  /** Claims the next turn across a replacement or ready queued follow-up without falsifying raw lifecycle. */
  pendingTurnClaim: "replacement" | "queued_follow_up" | null;
  persistence: AgentPersistenceHandle | null;
  lastUserMessageAt: Date | null;
  activeTurnId: string | null;
  activeTurnStartedAt: Date | null;
  /** Caller per active turn ID, retired atomically on turn terminal events. */
  turnCallers: Map<string, DaemonCaller>;
  /** Caller per pending permission request ID (requester until responded, then responder). */
  permissionCallers: Map<string, DaemonCaller>;
  lastUsage?: AgentUsage;
  /** Provider-owned session metrics, replaced whole on every provider update. */
  sessionMetrics?: AgentMetric[];
  lastError?: string;
  lastSettledTurnId?: string | null;
  /**
   * Set when a timeline write the run did not wait for failed, so the history is missing items.
   * Kept as `lastError` and an error lifecycle through the turn's end; the next run clears it.
   */
  historySaveError?: string;
  attention: AttentionState;
  foregroundTurnWaiters: Set<ForegroundTurnWaiter>;
  finalizedForegroundTurnIds: Set<string>;
  unsubscribeSession: (() => void) | null;
  /**
   * Internal agents are hidden from listings and don't trigger notifications.
   */
  internal?: boolean;
  /**
   * Background agents are durable but hidden from default discovery and never raise attention.
   * Fixed at creation.
   */
  background?: boolean;
  /**
   * User-defined labels for categorizing agents (e.g., { surface: "workspace" }).
   */
  labels: Record<string, string>;
  /** Plugin-owned data. Paseo persists and forwards it and never reads a key. */
  metadata: AgentMetadata;
}

type ManagedAgentWithSession = ManagedAgentBase & {
  session: AgentSession;
};

type ManagedAgentInitializing = ManagedAgentWithSession & {
  lifecycle: "initializing";
  activeForegroundTurnId: null;
};

type ManagedAgentIdle = ManagedAgentWithSession & {
  lifecycle: "idle";
  activeForegroundTurnId: null;
};

type ManagedAgentRunning = ManagedAgentWithSession & {
  lifecycle: "running";
  activeForegroundTurnId: string | null;
};

type ManagedAgentError = ManagedAgentWithSession & {
  lifecycle: "error";
  activeForegroundTurnId: null;
  lastError: string;
};

type ManagedAgentClosed = ManagedAgentBase & {
  lifecycle: "closed";
  session: null;
  activeForegroundTurnId: null;
};

export type LiveAgentCommandsResult =
  | { kind: "commands"; commands: AgentSlashCommand[] }
  | { kind: "unsupported" }
  | { kind: "unavailable" };

export type ManagedAgent =
  | ManagedAgentInitializing
  | ManagedAgentIdle
  | ManagedAgentRunning
  | ManagedAgentError
  | ManagedAgentClosed;

export interface AgentMetricsSnapshot {
  total: number;
  subscriptionCount: number;
  byLifecycle: Record<string, number>;
  withActiveForegroundTurn: number;
  timelineStats: {
    totalItems: number;
    maxItemsPerAgent: number;
  };
}

type ActiveManagedAgent =
  | ManagedAgentInitializing
  | ManagedAgentIdle
  | ManagedAgentRunning
  | ManagedAgentError;

type LiveManagedAgent = ActiveManagedAgent;
type AgentLabelPatch = Record<string, string | null>;
type AgentMetadata = Record<string, JsonValue>;

function attachManagedTurnIdentity(
  agent: ActiveManagedAgent,
  event: AgentStreamEvent,
  fromHistory: boolean,
): { event: AgentStreamEvent; turnId: string | undefined } {
  const existingTurnId = getAgentStreamEventTurnId(event);
  if (fromHistory || existingTurnId !== undefined) {
    return { event, turnId: existingTurnId };
  }
  switch (event.type) {
    case "turn_started": {
      const turnId =
        agent.activeForegroundTurnId ?? agent.activeTurnId ?? `autonomous-${randomUUID()}`;
      return { event: { ...event, turnId }, turnId };
    }
    case "turn_completed":
    case "turn_failed":
    case "turn_canceled": {
      const turnId = agent.activeForegroundTurnId ?? agent.activeTurnId ?? undefined;
      return turnId ? { event: { ...event, turnId }, turnId } : { event, turnId };
    }
    case "timeline": {
      // A notice with no open run is a display turn of its own.
      const turnId =
        agent.activeForegroundTurnId ??
        agent.activeTurnId ??
        (event.item.type === "notification" ? randomUUID() : undefined);
      return turnId ? { event: { ...event, turnId }, turnId } : { event, turnId };
    }
    default:
      return { event, turnId: undefined };
  }
}

function streamEventRecordsActivity({
  event,
  lifecycle,
}: {
  event: AgentStreamEvent;
  lifecycle: ActiveManagedAgent["lifecycle"];
}): boolean {
  // A reopened runtime can announce its thread and replay its token count without a turn.
  return (
    event.type !== "thread_started" && (event.type !== "usage_updated" || lifecycle === "running")
  );
}

function limitAgentStreamEventContent(event: AgentStreamEvent): AgentStreamEvent {
  return event.type === "timeline"
    ? { ...event, item: limitAgentTimelineItemContent(event.item) }
    : event;
}

interface WriteLabelsResult {
  record: StoredAgentRecord | null;
  live: boolean;
}

interface AgentMetadataPatch {
  title?: string;
  labels?: AgentLabelPatch;
  metadata?: Record<string, JsonValue | null>;
}

type SessionEventQueueItem =
  | ({ kind: "event" } & SessionEvent)
  | { kind: "barrier"; wait: Promise<unknown> };

const MAX_PROVIDER_SUBAGENT_TIMELINE_BATCH = 256;

const SYSTEM_ERROR_PREFIX = "[System Error]";
const HISTORY_SAVE_ERROR_PREFIX = "Conversation history could not be saved";

function normalizePersistenceForConfig(
  handle: AgentPersistenceHandle | null,
  config: AgentSessionConfig,
  options?: { stripConfig?: boolean },
): AgentPersistenceHandle | null {
  if (!handle) {
    return null;
  }
  const {
    mcpServers: _launchMcpServers,
    pluginAppendSystemPrompt: _pluginAppendSystemPrompt,
    daemonAppendSystemPrompt: _daemonAppendSystemPrompt,
    ...rest
  } = handle.metadata ?? {};
  const metadata = options?.stripConfig
    ? (() => {
        const {
          modeId: _modeId,
          model: _model,
          thinkingOptionId: _thinkingOptionId,
          providerOptions: _providerOptions,
          toolPolicy: _toolPolicy,
          systemPrompt: _systemPrompt,
          ...providerMetadata
        } = rest;
        return providerMetadata;
      })()
    : rest;
  return {
    ...handle,
    metadata: {
      ...metadata,
      cwd: config.cwd,
      ...(config.mcpServers ? { mcpServers: config.mcpServers } : {}),
    },
  };
}

interface SubscriptionRecord {
  callback: AgentSubscriber;
  agentId: string | null;
  includeInternal: boolean;
}

interface SteerEventBarrier {
  events: SessionEvent[];
}

const STARTING_OR_RUNNING: Set<AgentLifecycleStatus> = new Set(["initializing", "running"]);
const AgentIdSchema = z.guid();

// Not the protocol's isAgentBusy, which also counts what the agent waits on after its turn.
function isStartingOrRunning(status: AgentLifecycleStatus): boolean {
  return STARTING_OR_RUNNING.has(status);
}

function abortMessage(reason: unknown, fallbackMessage: string): string {
  if (typeof reason === "string") return reason;
  if (reason instanceof Error) return reason.message;
  return fallbackMessage;
}

function createAbortError(signal: AbortSignal | undefined, fallbackMessage: string): Error {
  const message = abortMessage(signal?.reason, fallbackMessage);
  return Object.assign(new Error(message), { name: "AbortError" });
}

/** The user labels and plugin metadata an agent carries; both default to empty. */
function agentEntityData(source?: { labels?: Record<string, string>; metadata?: AgentMetadata }) {
  return { labels: source?.labels ?? {}, metadata: source?.metadata ?? {} };
}

// PASEO_WORKSPACE_ID lets an agent rename or archive its own workspace; several workspaces can
// share one cwd, so the agent can't work it out from PASEO_AGENT_CWD.
function agentIdentityEnv({
  agentId,
  cwd,
  opening,
}: {
  agentId: string;
  cwd: string;
  opening: { workspaceId?: string | null } | undefined;
}): Record<string, string> {
  const workspaceId = opening?.workspaceId;
  return {
    [AGENT_IDENTITY_ENV.agentId]: agentId,
    [AGENT_IDENTITY_ENV.agentCwd]: cwd,
    ...(workspaceId ? { [AGENT_IDENTITY_ENV.workspaceId]: workspaceId } : {}),
  };
}

// Launch env and the registered agent must agree, or the next snapshot erases the stored workspace.
function resolveResumeWorkspaceId({
  options,
  record,
}: {
  options: { workspaceId?: string } | undefined;
  record: Pick<StoredAgentRecord, "workspaceId"> | null;
}): string | undefined {
  return options?.workspaceId ?? record?.workspaceId;
}

function validateAgentId(agentId: string, source: string): string {
  const result = AgentIdSchema.safeParse(agentId);
  if (!result.success) {
    throw new Error(`${source}: agentId must be a UUID`);
  }
  return result.data;
}

function toTimelineEntry(event: Extract<AgentStreamEvent, { type: "timeline" }>): TimelineEntry {
  return {
    item: event.item,
    provider: event.provider,
    ...(event.timestamp ? { timestamp: event.timestamp } : {}),
  };
}

/** The live event that publishes a row committed from provider history. */
function historyEvent(provider: AgentProvider, commit: TimelineCommit): AgentStreamEvent {
  return {
    type: "timeline",
    provider,
    item: commit.row.item,
    ...(commit.row.turnMetrics ? { turnMetrics: commit.row.turnMetrics } : {}),
  };
}

function projectImportedTimelineEntries(
  provider: AgentProvider,
  entries: readonly ImportedTimelineEntry[],
): TimelineEntry[] {
  const projected: TimelineEntry[] = [];
  // Finds the footer row a turn's stats belong on, by the same rule live turns use.
  const projection = new TimelineProjection();
  for (const entry of entries) {
    for (const item of projectAgentMessages(entry.item)) {
      const timelineEntry: TimelineEntry = {
        item,
        provider,
        ...(entry.timestamp ? { timestamp: entry.timestamp } : {}),
      };
      projected.push(timelineEntry);
      projection.append({
        seq: projected.length,
        timestamp: entry.timestamp ?? "",
        item,
      });
    }
    if (entry.turnMetrics) {
      const metrics = sanitizeAgentMetrics(entry.turnMetrics);
      if (metrics.length > 0) {
        const footer = projection.stampTurnMetrics(metrics);
        if (footer) {
          projected[footer.seqEnd - 1] = {
            ...projected[footer.seqEnd - 1],
            turnMetrics: metrics,
          };
        }
      }
    }
  }
  return projected;
}

function resolveImportedAgentTitle(
  config: AgentSessionConfig,
  entries: readonly Pick<TimelineEntry, "item">[],
): string | null {
  const initialPrompt = getFirstUserMessageTextFromEntries(entries);
  if (!initialPrompt) {
    return null;
  }
  const { explicitTitle, provisionalTitle } = resolveCreateAgentTitles({
    configTitle: config.title,
    initialPrompt,
  });
  return explicitTitle ?? provisionalTitle ?? null;
}

function getFirstUserMessageTextFromEntries(
  entries: readonly Pick<TimelineEntry, "item">[],
): string | null {
  for (const entry of entries) {
    const item = entry.item;
    if (item.type !== "user_message") {
      continue;
    }
    const text = item.text.trim();
    if (text) {
      return text;
    }
  }
  return null;
}

function shouldDetachFromArchivedParent(
  parent: Pick<StoredAgentRecord, "workspaceId">,
  child: StoredAgentRecord,
): boolean {
  const isCrossWorkspace =
    parent.workspaceId !== undefined &&
    child.workspaceId !== undefined &&
    parent.workspaceId !== child.workspaceId;
  return isCrossWorkspace || hasOpenAgentTab(child.labels);
}

function detachedAgentLabelPatch(labels: Record<string, string>): AgentLabelPatch {
  const patch: AgentLabelPatch = {
    [PARENT_AGENT_ID_LABEL]: null,
    [PARENT_SERVER_ID_LABEL]: null,
  };
  for (const label of Object.keys(labels)) {
    if (isOpenAgentTabLabel(label)) {
      patch[label] = null;
    }
  }
  return patch;
}

/**
 * How long an archived internal agent stays readable by id. Storage plays this
 * role for public agents; internal agents never reach it, and a one-shot helper
 * can finish and auto-archive before its creator's `waitForFinish` arrives.
 */
const RETIRED_INTERNAL_AGENT_TTL_MS = 10 * 60 * 1000;
const RETIRED_INTERNAL_AGENT_LIMIT = 500;

export interface RetiredInternalAgent {
  record: ArchivedStoredAgentRecord;
  lastMessage: string | null;
}

function toPersistenceHandle(
  stored: NonNullable<StoredAgentRecord["persistence"]>,
): AgentPersistenceHandle {
  return {
    provider: stored.provider,
    sessionId: stored.sessionId,
    ...(stored.nativeHandle !== undefined ? { nativeHandle: stored.nativeHandle } : {}),
    ...(stored.metadata ? { metadata: stored.metadata } : {}),
  };
}

function resolveResumeConfigAndHandle(
  handle: AgentPersistenceHandle,
  overrides: Partial<AgentSessionConfig> | undefined,
  authoritativeConfig: boolean,
): { mergedConfig: AgentSessionConfig; resumeHandle: AgentPersistenceHandle } {
  const metadata = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
  const mergedConfig = resolveResumeSessionConfig({
    provider: handle.provider,
    metadata,
    overrides,
    authoritativeConfig,
  });
  const resumeHandle = authoritativeConfig
    ? (normalizePersistenceForConfig(handle, mergedConfig, { stripConfig: true }) ?? handle)
    : handle;
  return { mergedConfig, resumeHandle };
}

function toResumeOptionsFromStored(storedRecord: StoredAgentRecord) {
  return {
    createdAt: new Date(storedRecord.createdAt),
    updatedAt: new Date(resolveStoredAgentUpdatedAt(storedRecord)),
    lastUserMessageAt: storedRecord.lastUserMessageAt
      ? new Date(storedRecord.lastUserMessageAt)
      : null,
    labels: storedRecord.labels,
    workspaceId: storedRecord.workspaceId,
    owner: storedRecord.owner,
    background: storedRecord.background,
    lastSettledTurnId: storedRecord.lastSettledTurnId ?? null,
    approveProjectResources: !storedRecord.archivedAt,
  };
}

/** What a stored agent keeps when it opens a new session because it has none to resume. */
function reopenedRegistrationOptions(origin: {
  record: StoredAgentRecord;
  publishWhenReady?: boolean;
}) {
  const { createdAt, updatedAt, lastUserMessageAt, lastSettledTurnId } = toResumeOptionsFromStored(
    origin.record,
  );
  return {
    createdAt,
    updatedAt,
    lastUserMessageAt,
    lastSettledTurnId,
    attention: extractAttention(origin.record),
    restoring: true,
    publishWhenReady: origin.publishWhenReady,
  };
}

function buildSwitchTargetSessionConfig(
  input: SwitchAgentProviderInput,
  source: {
    cwd: string;
    baseConfig: Partial<AgentSessionConfig> | StoredAgentRecord["config"] | undefined;
    internal: boolean;
    persistedTitle: string | null;
  },
): AgentSessionConfig {
  return stripInternalPaseoMcpServer({
    provider: input.toProvider,
    cwd: source.cwd,
    ...(input.model ? { model: input.model } : {}),
    ...(input.modeId ? { modeId: input.modeId } : {}),
    ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
    ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
    ...(source.baseConfig?.toolPolicy ? { toolPolicy: source.baseConfig.toolPolicy } : {}),
    ...(source.baseConfig?.systemPrompt ? { systemPrompt: source.baseConfig.systemPrompt } : {}),
    ...(source.baseConfig?.mcpServers ? { mcpServers: source.baseConfig.mcpServers } : {}),
    ...(source.internal ? { internal: true } : {}),
    ...(source.persistedTitle ? { title: source.persistedTitle } : {}),
  });
}

function buildInitialRegisterPersistOptions(
  title: string | null,
  previousSessions: AgentPersistenceHandle[] | undefined,
): SnapshotOverrides {
  return previousSessions !== undefined ? { title, previousSessions } : { title };
}

function extractSwitchSourceFromLive(
  live: ActiveManagedAgent,
  storedRecord: StoredAgentRecord | null,
) {
  return {
    fromProvider: live.provider,
    fromPersistence: live.persistence ?? null,
    fromModel: live.runtimeInfo?.model ?? live.config.model ?? null,
    cwd: live.cwd,
    workspaceId: live.workspaceId,
    labels: live.labels,
    metadata: live.metadata,
    owner: live.owner,
    background: live.background,
    launchEnv: live.launchEnv,
    createdAt: live.createdAt,
    lastUserMessageAt: live.lastUserMessageAt,
    baseConfig: live.config as Partial<AgentSessionConfig>,
    internal: Boolean(live.internal || storedRecord?.internal),
    titleCandidate: live.config.title ?? storedRecord?.title ?? undefined,
    storedTitle: storedRecord?.title ?? null,
  };
}

function extractSwitchSourceFromStored(storedRecord: StoredAgentRecord) {
  return {
    fromProvider: storedRecord.provider,
    fromPersistence: storedRecord.persistence
      ? toPersistenceHandle(storedRecord.persistence)
      : null,
    fromModel: storedRecord.runtimeInfo?.model ?? storedRecord.config?.model ?? null,
    cwd: storedRecord.cwd,
    workspaceId: storedRecord.workspaceId,
    labels: storedRecord.labels ?? {},
    metadata: storedRecord.metadata ?? {},
    owner: storedRecord.owner,
    background: storedRecord.background ?? false,
    launchEnv: storedRecord.launchEnv,
    createdAt: new Date(storedRecord.createdAt),
    lastUserMessageAt: storedRecord.lastUserMessageAt
      ? new Date(storedRecord.lastUserMessageAt)
      : null,
    baseConfig: storedRecord.config ?? undefined,
    internal: Boolean(storedRecord.internal),
    titleCandidate: storedRecord.title ?? undefined,
    storedTitle: storedRecord.title ?? null,
  };
}

const PROVIDER_AVAILABILITY_TTL_MS = 60_000;
const PROVIDER_AVAILABILITY_ERROR_TTL_MS = 10_000;

export class AgentManager {
  private readonly pluginLifecycle: PluginLifecycle | undefined;
  private readonly retiredInternalAgents = new Map<
    string,
    RetiredInternalAgent & { expiresAt: number }
  >();
  private readonly sessionStoreProviders = new Map<AgentProvider, readonly AgentProvider[]>();
  private providerRegistryGeneration = 0;
  private readonly clients = new Map<AgentProvider, AgentClient>();
  private readonly providerAvailabilityCache = new Map<
    AgentProvider,
    { result: ProviderAvailability; expiresAtMs: number }
  >();
  private readonly providerAvailabilityInFlight = new Map<
    AgentProvider,
    { generation: number; promise: Promise<ProviderAvailability> }
  >();
  private readonly providerAvailabilityGeneration = new Map<AgentProvider, number>();
  private readonly draftCommandsInFlight = new Map<string, Promise<AgentSlashCommand[]>>();
  private readonly draftControlsInFlight = new Map<string, Promise<AgentDraftControls>>();
  private readonly providerEnabled = new Map<AgentProvider, boolean>();
  private readonly providerDefinitions = new Map<AgentProvider, ProviderEnabledFlag>();
  private readonly agents = new Map<string, LiveManagedAgent>();
  private readonly timeline: AgentTimeline;
  private readonly providerSubagents: ProviderSubagentStore;
  /**
   * Provider children each parent's current runtime reported running. A stored descriptor's status
   * is only the last report, possibly from provider history or an earlier runtime, so workspace
   * activity and idle cleanup read this instead.
   */
  private readonly pendingProviderStarts = new Set<Promise<unknown>>();
  private readonly runningProviderSubagents = new Map<string, Set<string>>();
  private readonly backgroundWork = new AgentBackgroundWorkStore();
  private awaitedAgents?: AwaitedAgents;
  private readonly agentsAwaitingInitialSnapshotPersist = new Set<string>();
  private readonly sessionEventTails = new Map<string, Promise<void>>();
  private readonly sessionEventQueues = new Map<string, SessionEventQueueItem[]>();
  private readonly steerEventBarriers = new Map<string, SteerEventBarrier>();
  private readonly foregroundMutationTails = new Map<string, Promise<void>>();
  private readonly replacementMutationTails = new Map<string, Promise<void>>();
  private readonly runs = new AgentRunState();
  private readonly subscribers = new Set<SubscriptionRecord>();
  private readonly stopListeners = new Set<(agentId: string) => void>();
  private pendingResumes: PendingResumes | null = null;
  private queuedFollowUpHook: {
    hasReadyFollowUp: (agentId: string) => boolean;
    onForegroundTurnFinalized: (agentId: string) => void;
  } | null = null;
  private readonly usageListeners = new Set<UsageObservedListener>();
  private readonly idFactory: () => string;
  private readonly registry?: AgentStorage;
  private readonly previousStatuses = new Map<string, AgentLifecycleStatus>();
  private readonly backgroundTasks = new Set<Promise<void>>();
  private readonly agentRegistrationTasks = new Set<Promise<void>>();
  private readonly inFlightAgentCloses = new Map<string, Promise<void>>();
  private readonly historySessions = new WeakSet<AgentSession>();
  private readonly runtimeClosingSessions = new WeakSet<AgentSession>();
  private readonly commandsPopulatedAfterTurn = new WeakSet<AgentSession>();
  private readonly commandsFetchInFlight = new WeakMap<
    AgentSession,
    Promise<LiveAgentCommandsResult>
  >();
  private readonly reloadedSessionCloses = new WeakMap<AgentSession, Promise<void>>();
  private readonly runtimeCleanupIdentities = new WeakMap<
    AgentSession,
    { readonly openedAt: number }
  >();
  private readonly collectingRuntimes = new Set<string>();
  /** Every provider switch in progress, from the call until it settles. */
  private readonly activeProviderSwitches = new Map<string, Set<Promise<void>>>();
  /** Agents whose session a switch is replacing. No turn, rewind or cancel may start on them. */
  private readonly providerSwitchReservations = new Set<string>();
  private readonly lifecycleMutationTails = new Map<string, LifecycleMutationTail>();
  private readonly nativeArchiveTails = new Map<string, Promise<void>>();
  private readonly activatingProviderSessions = new Map<string, "restored" | "imported">();
  private readonly unclosedProviderSessions = new Set<string>();
  private readonly pendingAgentInitializations = new Map<string, Promise<ManagedAgent>>();
  private readonly pendingCancellations = new Map<string, Promise<unknown>>();
  private readonly activeStopCancellations = new Map<string, ActiveStopCancellation>();
  private readonly timedOutStopRuns = new WeakSet<object>();
  private readonly pendingSubmittedPrompts = new Map<
    string,
    {
      agentId: string;
      displayText: string;
      providerPromptText: string;
      authorsByMessageId: ReadonlyMap<string, UserMessageAuthor> | undefined;
    }
  >();
  private readonly agentStreamCoalescer: AgentStreamCoalescer;
  private mcpBaseUrl: string | null;
  private readonly mcpTokenRegistry: AgentMcpTokenRegistry;
  private readonly launchingAgents = new Set<string>();
  private readonly pluginSessions: PluginSessionsRuntime | undefined;
  private paseoToolsEnabled = true;
  private paseoToolCatalogFactory: PaseoToolCatalogFactory | null = null;
  private hasActiveVoiceTools: (agentId: string) => boolean = () => false;
  private readonly paseoToolPolicies = new Map<string, ProviderPaseoToolsPolicy | undefined>();
  private readonly resolvePaseoToolPolicy: (
    provider: AgentProvider,
  ) => ProviderPaseoToolsPolicy | undefined;
  private appendSystemPrompt: string;
  private defaultSystemPromptEnabled: boolean;
  private readonly resolvePaseoToolsConfig: () => ResolvedDaemonToolsConfig;
  private onAgentAttention?: AgentAttentionCallback;
  private onAgentArchived?: AgentArchivedCallback;
  private onAgentRemoved?: AgentRemovedCallback;
  private onAgentDetached?: AgentDetachedCallback;
  private archivedQueueBoundary?: ArchivedQueueBoundary;
  private onWorkspaceStateMayHaveChanged?: (params: { cwd: string }) => void;
  private logger: Logger;
  private readonly rescueTimeouts: Required<AgentManagerRescueTimeouts>;
  private readonly beforeSteerUnavailableFallback?: AgentManagerOptions["beforeSteerUnavailableFallback"];
  private readonly resolveWorkspaceProjectResourceApproval:
    | AgentManagerOptions["resolveWorkspaceProjectResourceApproval"]
    | undefined;
  private acceptingAgentRegistrations = true;

  constructor(options: AgentManagerOptions) {
    this.pluginLifecycle = options.pluginLifecycle;
    this.pluginSessions = options.pluginSessions;
    this.timeline = options.timeline ?? new AgentTimeline();
    this.providerSubagents = new ProviderSubagentStore(this.timeline);
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.registry = options?.registry;
    this.onAgentAttention = options?.onAgentAttention;
    this.onWorkspaceStateMayHaveChanged = options?.onWorkspaceStateMayHaveChanged;
    this.mcpBaseUrl = options?.mcpBaseUrl ?? null;
    this.mcpTokenRegistry = options?.mcpTokenRegistry ?? new AgentMcpTokenRegistry();
    this.configurePaseoTools(options);
    this.resolvePaseoToolPolicy = options.resolvePaseoToolPolicy ?? (() => undefined);
    this.resolveWorkspaceProjectResourceApproval = options.resolveWorkspaceProjectResourceApproval;
    this.appendSystemPrompt = options.appendSystemPrompt ?? "";
    this.defaultSystemPromptEnabled = options.defaultSystemPromptEnabled === true;
    this.resolvePaseoToolsConfig =
      options.resolvePaseoToolsConfig ?? (() => resolveDaemonToolsFromConfigOptions({}));
    this.logger = options.logger.child({ module: "agent", component: "agent-manager" });
    this.rescueTimeouts = {
      reloadSessionCloseMs:
        options.rescueTimeouts?.reloadSessionCloseMs ?? RELOAD_SESSION_CLOSE_TIMEOUT_MS,
      interruptSessionMs:
        options.rescueTimeouts?.interruptSessionMs ?? INTERRUPT_SESSION_TIMEOUT_MS,
    };
    this.beforeSteerUnavailableFallback = options.beforeSteerUnavailableFallback;
    this.agentStreamCoalescer = new AgentStreamCoalescer({
      windowMs: options.agentStreamCoalesceWindowMs ?? AGENT_STREAM_COALESCE_DEFAULT_WINDOW_MS,
      timers: { setTimeout, clearTimeout },
      onFlush: ({ agentId, item, provider, turnId }) => {
        this.trackTimelineWrite(
          agentId,
          this.recordAndDispatchTimelineItem(agentId, item, provider, turnId, {
            notifyWaiters: true,
          }),
        );
      },
    });
    this.updateProviderRegistry({
      providerDefinitions: options.providerDefinitions ?? {},
      clients: options.clients ?? {},
    });
  }

  private configurePaseoTools(options: AgentManagerOptions): void {
    this.paseoToolsEnabled = options.paseoToolsEnabled ?? true;
    this.paseoToolCatalogFactory = options.paseoToolCatalogFactory ?? null;
    this.hasActiveVoiceTools = options.hasActiveVoiceTools ?? (() => false);
  }

  registerClient(provider: AgentProvider, client: AgentClient): void {
    this.clients.set(provider, client);
    this.invalidateProviderAvailability(provider);
  }

  invalidateProviderAvailability(provider?: AgentProvider): void {
    if (provider !== undefined) {
      this.providerAvailabilityGeneration.set(
        provider,
        (this.providerAvailabilityGeneration.get(provider) ?? 0) + 1,
      );
      this.providerAvailabilityCache.delete(provider);
      this.providerAvailabilityInFlight.delete(provider);
      return;
    }

    const keys = new Set<AgentProvider>([
      ...this.clients.keys(),
      ...this.providerAvailabilityCache.keys(),
      ...this.providerAvailabilityInFlight.keys(),
      ...this.providerAvailabilityGeneration.keys(),
    ]);
    for (const key of keys) {
      this.providerAvailabilityGeneration.set(
        key,
        (this.providerAvailabilityGeneration.get(key) ?? 0) + 1,
      );
    }
    this.providerAvailabilityCache.clear();
    this.providerAvailabilityInFlight.clear();
  }

  updateProviderRegistry(input: {
    providerDefinitions: ProviderEnabledMap;
    clients: ProviderClientMap;
    retiredProviders?: readonly AgentProvider[];
  }): void {
    this.providerEnabled.clear();
    this.providerDefinitions.clear();
    for (const [provider, definition] of Object.entries(input.providerDefinitions)) {
      if (definition) {
        this.providerEnabled.set(provider, definition.enabled);
        this.providerDefinitions.set(provider, definition);
      }
    }

    this.clients.clear();
    this.sessionStoreProviders.clear();
    this.providerRegistryGeneration += 1;
    for (const [provider, client] of Object.entries(input.clients)) {
      if (client) this.clients.set(provider, client);
    }
    // Disabling a profile removes its client, but its unarchived agents still own threads.
    const stores = new Map<string, AgentProvider[]>();
    for (const provider of this.getConfiguredProviderIds()) {
      const key = this.getNativeSessionStoreKey(provider);
      if (!key) continue;
      const group = stores.get(key) ?? [];
      group.push(provider);
      stores.set(key, group);
    }
    for (const group of stores.values()) {
      // The first id represents this store for import filtering and serialization.
      group.sort();
      for (const provider of group) this.sessionStoreProviders.set(provider, group);
    }
    this.invalidateProviderAvailability();

    for (const provider of input.retiredProviders ?? []) {
      for (const agent of this.agents.values()) {
        if (agent.provider !== provider) continue;
        void this.closeAgent(agent.id).catch((error) => {
          this.logger.warn(
            { err: error, agentId: agent.id, provider },
            "Failed to close agent after provider retirement",
          );
        });
      }
    }
  }

  private getNativeSessionStoreKey(provider: AgentProvider): string | undefined {
    return (
      this.clients.get(provider)?.nativeSessionStoreKey?.() ??
      this.providerDefinitions.get(provider)?.nativeSessionStoreKey?.()
    );
  }

  getSessionStoreProviders(provider: AgentProvider): readonly AgentProvider[] {
    return this.sessionStoreProviders.get(provider) ?? [provider];
  }

  private providerSessionReservationKey(
    provider: AgentProvider,
    handle: string,
    storeKey = this.getNativeSessionStoreKey(provider),
  ): string {
    const store = storeKey ? `store:${storeKey}` : `provider:${provider}`;
    return JSON.stringify([store, handle]);
  }

  // Different agents have separate lifecycle lanes. Hold each handle across the
  // ownership lookup and activation, including aliases learned during import.
  private createProviderSessionReservation(restoringAgentId?: string): ProviderSessionReservation {
    const reserved = new Set<string>();
    let checkedGeneration = this.providerRegistryGeneration;
    const stores = new Map<AgentProvider, { key?: string; handles: Set<string> }>();
    const checkOwners = async (
      providers: readonly AgentProvider[],
      handle: string,
      registeringAgent?: ActiveManagedAgent,
    ): Promise<void> => {
      const owners = await this.requireRegistry().listByProviderSession(providers, handle, {
        includePreviousSessions: true,
      });
      if (owners.some((owner) => owner.id !== restoringAgentId && !owner.archivedAt)) {
        throw new Error("Provider session is already imported");
      }
      // A failed initial write followed by a failed close leaves a live writer
      // with no stored owner. Archived history runtimes are already accounted for.
      for (const agent of this.agents.values()) {
        const session = agent.persistence;
        if (
          agent !== registeringAgent &&
          agent.id !== restoringAgentId &&
          session &&
          providers.includes(session.provider) &&
          providerSessionHandles(session).some((entry) => entry.handle === handle) &&
          !owners.some((owner) => owner.id === agent.id)
        ) {
          throw new Error("Provider session is already imported");
        }
      }
    };
    const assertStoresUnchanged = () => {
      for (const [provider, { key }] of stores) {
        if (this.getNativeSessionStoreKey(provider) !== key) {
          throw new Error(`Native session store changed for provider '${provider}'`);
        }
      }
    };
    const assertNoUnclosedHandles = () => {
      for (const key of reserved) {
        if (this.unclosedProviderSessions.has(key)) {
          throw new Error("Provider session is already imported");
        }
      }
    };
    return {
      reserve: async (sessions) => {
        if (!this.registry) return;
        assertStoresUnchanged();
        const pending: { providers: readonly AgentProvider[]; handle: string }[] = [];
        for (const session of sessions) {
          if (!session) continue;
          const providers = this.getSessionStoreProviders(session.provider);
          const storeKey = this.getNativeSessionStoreKey(session.provider);
          const group = stores.get(session.provider) ?? {
            key: storeKey,
            handles: new Set<string>(),
          };
          stores.set(session.provider, group);
          for (const { handle } of providerSessionHandles(session)) {
            const key = this.providerSessionReservationKey(session.provider, handle);
            if (this.unclosedProviderSessions.has(key)) {
              throw new Error("Provider session is already imported");
            }
            if (reserved.has(key)) continue;
            const existing = this.activatingProviderSessions.get(key);
            if (existing) throw new Error(`Provider session is already being ${existing}`);
            this.activatingProviderSessions.set(key, restoringAgentId ? "restored" : "imported");
            reserved.add(key);
            group.handles.add(handle);
            pending.push({ providers, handle });
          }
        }
        for (const { providers, handle } of pending) {
          await checkOwners(providers, handle);
        }
      },
      assertStoresUnchanged,
      settle: async ({ registeringAgent, validate, activate }) => {
        const runValidation = async () => {
          const result = validate?.();
          if (result) await result;
        };
        await runValidation();
        assertStoresUnchanged();
        assertNoUnclosedHandles();
        // A profile can leave the store, acquire a thread and return with the same name.
        while (checkedGeneration !== this.providerRegistryGeneration) {
          checkedGeneration = this.providerRegistryGeneration;
          for (const [provider, group] of stores) {
            const peers = this.getSessionStoreProviders(provider);
            for (const handle of group.handles) {
              await checkOwners(peers, handle, registeringAgent);
            }
          }
          await runValidation();
          assertStoresUnchanged();
          assertNoUnclosedHandles();
        }
        return activate();
      },
      retainUnclosed: (sessions) => {
        for (const key of reserved) {
          this.unclosedProviderSessions.add(key);
        }
        for (const session of sessions ?? []) {
          if (!session) continue;
          const storeKey = stores.has(session.provider)
            ? stores.get(session.provider)?.key
            : this.getNativeSessionStoreKey(session.provider);
          for (const { handle } of providerSessionHandles(session)) {
            this.unclosedProviderSessions.add(
              this.providerSessionReservationKey(session.provider, handle, storeKey),
            );
          }
        }
      },
      release: () => {
        for (const key of reserved) this.activatingProviderSessions.delete(key);
      },
    };
  }

  /**
   * Deduplicates concurrent storage-backed loads for one agent on this manager instance.
   * Owns both close barriers, the pending lookup, and the live lookup ordering.
   */
  async ensureAgentInitialized(
    agentId: string,
    initialize: () => Promise<ManagedAgent>,
  ): Promise<ManagedAgent> {
    await this.waitForAgentClose(agentId);

    const inflight = this.pendingAgentInitializations.get(agentId);
    if (inflight) {
      return inflight;
    }

    const existing = this.getAgent(agentId);
    if (existing) {
      return existing;
    }

    // A close may have started after the first barrier observed no in-flight
    // work. Once the live lookup is empty, this second barrier closes that gap
    // before storage-backed resume begins.
    await this.waitForAgentClose(agentId);

    const laterInflight = this.pendingAgentInitializations.get(agentId);
    if (laterInflight) {
      return laterInflight;
    }

    let promise!: Promise<ManagedAgent>;
    promise = Promise.resolve()
      .then(initialize)
      .finally(() => {
        if (this.pendingAgentInitializations.get(agentId) === promise) {
          this.pendingAgentInitializations.delete(agentId);
        }
      });
    this.pendingAgentInitializations.set(agentId, promise);
    return promise;
  }

  getRegisteredProviderIds(): AgentProvider[] {
    return Array.from(this.clients.keys());
  }

  setAgentAttentionCallback(callback: AgentAttentionCallback): void {
    this.onAgentAttention = callback;
  }

  setAgentArchivedCallback(callback: AgentArchivedCallback): void {
    this.onAgentArchived = callback;
  }

  setAgentRemovedCallback(callback: AgentRemovedCallback): void {
    this.onAgentRemoved = callback;
  }

  setAgentDetachedCallback(callback: AgentDetachedCallback): void {
    this.onAgentDetached = callback;
  }

  setArchivedQueueBoundary(boundary: ArchivedQueueBoundary): void {
    this.archivedQueueBoundary = boundary;
  }

  /** Removes archived queue IDs whose durable queue rows were confirmed purged at startup. */
  async removeArchivedQueueIds(agentId: string, ids: readonly string[]): Promise<void> {
    if (!this.registry || !ids.length) return;
    try {
      await this.runLifecycleMutation(agentId, () =>
        this.registry!.setArchivedQueueIds(agentId, ids, { mode: "remove" }),
      );
    } catch (error) {
      this.logger.warn({ err: error, agentId }, "Could not remove purged archived queue ids");
    }
  }

  setMcpBaseUrl(url: string | null): void {
    this.mcpBaseUrl = url;
  }

  prepareForShutdown(): void {
    this.acceptingAgentRegistrations = false;
  }

  setPaseoToolsEnabled(enabled: boolean): void {
    this.paseoToolsEnabled = enabled;
  }

  isPaseoToolsEnabled(): boolean {
    return this.paseoToolsEnabled;
  }

  setPaseoToolCatalogFactory(factory: PaseoToolCatalogFactory | null): void {
    this.paseoToolCatalogFactory = factory;
  }

  /**
   * Reopens an idle agent whose plugin attachment changed in a way the running provider session cannot pick up:
   * env, instructions, MCP servers, or tool definitions. A plugin change that leaves the agent's launch as it was
   * keeps the session, with its background work and subagents. A changed launch waits until that work ends.
   */
  async reloadStalePluginSession(agentId: string): Promise<void> {
    if (!(await this.needsPluginSessionReload(agentId))) return;
    await this.trackAgentRegistrationOperation(
      this.runLifecycleMutation(agentId, async () => {
        if (!(await this.needsPluginSessionReload(agentId))) return;
        const session = this.getAgent(agentId)?.session;
        if (!session || !(await this.canStopPluginSession(agentId, session))) return;
        if (this.getAgent(agentId)?.session !== session || !this.isPluginSessionIdle(agentId)) {
          return;
        }
        await this.reloadSession(agentId);
      }),
    );
  }

  private async canStopPluginSession(agentId: string, session: AgentSession): Promise<boolean> {
    if (!session.canStopRuntime) return true;
    try {
      return await withTimeout(
        session.canStopRuntime(),
        10_000,
        `Runtime safety probe timed out for ${agentId}`,
      );
    } catch (error) {
      this.logger.debug(
        { agentId, err: error },
        "Could not confirm runtime safety for plugin reopen",
      );
      return false;
    }
  }

  private async needsPluginSessionReload(agentId: string): Promise<boolean> {
    const agent = this.getAgent(agentId);
    if (!agent || agent.lifecycle === "closed" || this.hasInFlightRun(agentId)) return false;
    return (await this.refreshPluginTools(agentId)).stale && this.isPluginSessionIdle(agentId);
  }

  private isPluginSessionIdle(agentId: string): boolean {
    const agent = this.getAgent(agentId);
    if (!agent || agent.lifecycle === "closed" || this.hasInFlightRun(agentId)) return false;
    const backgroundWorkItemCount = this.backgroundWork
      .list(agentId)
      .filter((item) => !isDaemonBackgroundWorkItem(item)).length;
    const runningSubagentCount = this.runningProviderSubagents.get(agentId)?.size ?? 0;
    if (backgroundWorkItemCount === 0 && runningSubagentCount === 0) return true;
    // Reopening closes the provider process, and its shells, monitors and subagents with it. The session stays stale,
    // so the first idle prompt after that work ends reopens it. Daemon-owned items (heartbeats) outlive the session.
    this.logger.info(
      { agentId, backgroundWorkItemCount, runningSubagentCount },
      "Deferring stale plugin session reopen while background work is active",
    );
    return false;
  }

  getPluginTools(agentId: string): readonly AttachedAgentTool[] {
    return this.pluginSessions?.sessionTools(agentId) ?? [];
  }

  /**
   * Brings a live session's plugin tools up to date with the running plugins. A plugin restart gives it a new
   * instance; only that plugin's open is rerun for the session, without reopening it or interrupting its turn.
   */
  async refreshPluginTools(agentId: string): Promise<{ stale: boolean }> {
    if (!this.pluginSessions) return { stale: false };
    return this.pluginSessions.refreshSession(agentId, {
      reservedToolNames: () => this.reservedAgentToolNames(agentId),
      agentFacts: () => this.pluginOpenAgentFacts(agentId),
    });
  }

  /** The agent fields a reopen would put in its plugin open request. */
  private async pluginOpenAgentFacts(agentId: string): Promise<SessionOpenAgentFacts> {
    const agent = this.requireAgent(agentId);
    return {
      workspaceId: agent.workspaceId ?? null,
      title: await this.resolveInitialPersistedTitle(agentId, agent.config, null),
      background: agent.background === true,
      ...agentEntityData(agent),
    };
  }

  /**
   * Resolves the plugin's current instance of the tool at call time, so a launch-time catalog reaches a restarted
   * plugin and never a different plugin that took the name.
   */
  async executePluginTool({
    pluginId,
    toolName,
    agentId,
    input,
    signal,
  }: PluginToolCall): Promise<AgentToolResult> {
    const agent = this.getAgent(agentId);
    if (!agent || agent.lifecycle === "closed") throw new Error(`Agent is not live: ${agentId}`);
    if (!this.pluginSessions) throw new Error("Plugin tools are unavailable");
    await this.refreshPluginTools(agentId);
    const tool = this.getPluginTools(agentId).find(
      (entry) => entry.pluginId === pluginId && entry.name === toolName,
    );
    if (!tool) return { isError: true, text: `Plugin tool is not available: ${toolName}` };
    const record = await this.registry?.get(agentId);
    return this.pluginSessions.callTool(
      tool.pluginId,
      tool.pluginInstanceId,
      describeHookAgent({ ...agent, title: record?.title ?? agent.config.title }),
      tool.name,
      input,
      signal,
    );
  }

  /**
   * Paseo's own tool names for the agent, including the ones its provider disables. The catalog also lists the
   * agent's plugin tools; the plugin session owner settles those names between plugins itself.
   */
  private async reservedAgentToolNames(agentId: string): Promise<ReadonlySet<string>> {
    if (!this.paseoToolCatalogFactory) return new Set();
    const pluginToolNames = new Set(this.getPluginTools(agentId).map((tool) => tool.name));
    const catalog = await this.paseoToolCatalogFactory({
      callerAgentId: agentId,
      paseoToolPolicy: {},
    });
    return new Set([...catalog.tools.keys()].filter((name) => !pluginToolNames.has(name)));
  }

  private detachPluginTools(agentId: string): void {
    this.pluginSessions?.closeSession(agentId);
  }

  getPaseoToolPolicy(agentId: string): ProviderPaseoToolsPolicy | undefined {
    return this.paseoToolPolicies.get(agentId);
  }

  private syncAgentMcpTokenAfterLaunch(agentId: string, launchConfig: AgentSessionConfig): void {
    if (!hasInternalPaseoMcpServer(launchConfig)) {
      this.mcpTokenRegistry.revoke(agentId);
    }
  }

  /**
   * Returns the active per-agent MCP capability token if one is issued for the
   * agent, without minting a new token.
   */
  getAgentMcpToken(agentId: string): string | null {
    return this.mcpTokenRegistry.get(agentId);
  }

  /**
   * Returns whether `agentId` is currently launching or running as a live,
   * non-closed agent eligible to use a per-agent MCP capability token.
   */
  isAgentMcpCallerActive(agentId: string): boolean {
    return this.launchingAgents.has(agentId) || this.agents.has(agentId);
  }

  setAppendSystemPrompt(prompt: string | null | undefined): void {
    this.appendSystemPrompt = prompt ?? "";
  }

  /** Applies from the next launch; running agents keep their prompt. */
  setDefaultSystemPromptEnabled(enabled: boolean): void {
    this.defaultSystemPromptEnabled = enabled;
  }

  public getMetricsSnapshot(): AgentMetricsSnapshot {
    const byLifecycle: Record<string, number> = {};
    let withActiveForegroundTurn = 0;
    let totalItems = 0;
    let maxItemsPerAgent = 0;

    for (const agent of this.agents.values()) {
      byLifecycle[agent.lifecycle] = (byLifecycle[agent.lifecycle] ?? 0) + 1;

      if (agent.activeForegroundTurnId !== null) {
        withActiveForegroundTurn++;
      }

      const len = this.timeline.residentSize({ agentId: agent.id });
      if (len === null) {
        continue;
      }

      totalItems += len;
      if (len > maxItemsPerAgent) {
        maxItemsPerAgent = len;
      }
    }

    return {
      total: this.agents.size,
      subscriptionCount: this.subscribers.size,
      byLifecycle,
      withActiveForegroundTurn,
      timelineStats: {
        totalItems,
        maxItemsPerAgent,
      },
    };
  }

  private touchUpdatedAt(agent: ManagedAgent): Date {
    agent.updatedAt = nextAgentUpdatedAt(agent.updatedAt.getTime());
    return agent.updatedAt;
  }

  private nextStoredUpdatedAt(record: StoredAgentRecord): string {
    return nextAgentUpdatedAt(Date.parse(record.updatedAt)).toISOString();
  }

  hasPendingPermissions(agentId: string): boolean {
    return (this.agents.get(agentId)?.pendingPermissions.size ?? 0) > 0;
  }

  /**
   * The agent's session can take a prompt into a running turn. A session declares it by offering
   * steerActiveTurn. A provider can still refuse one steer; the prompt then replaces the turn.
   */
  canSteer(agentId: string): boolean {
    return Boolean(this.agents.get(agentId)?.session?.steerActiveTurn);
  }

  private hasActiveProviderSwitch(agentId: string): boolean {
    return (this.activeProviderSwitches.get(agentId)?.size ?? 0) > 0;
  }

  private async waitForProviderSwitch(agentId: string): Promise<void> {
    while (true) {
      const [running] = this.activeProviderSwitches.get(agentId) ?? [];
      if (!running) return;
      await running;
    }
  }

  hasPendingTurnWork(agentId: string): boolean {
    const agent = this.agents.get(agentId);
    if (!agent || agent.lifecycle !== "running") {
      return false;
    }
    return !this.runs.isNotificationOnlyRun(agentId);
  }

  wasTurnNotificationOnly(agentId: string, turnId: string): boolean {
    return this.runs.wasTurnNotificationOnly(agentId, turnId);
  }

  isRunTriggeredOnlyByNotificationFrom(
    agentId: string,
    excludedSourceIds: ReadonlySet<string>,
  ): boolean {
    return this.runs.isRunTriggeredOnlyByNotificationFrom(agentId, excludedSourceIds);
  }

  wasTurnTriggeredOnlyByNotificationFrom(
    agentId: string,
    turnId: string,
    subscriberAgentId: string,
  ): boolean {
    return this.runs.wasTurnTriggeredOnlyByNotificationFrom(agentId, turnId, subscriberAgentId);
  }

  hasInFlightRun(agentId: string): boolean {
    if (this.providerSwitchReservations.has(agentId)) {
      return true;
    }
    const agent = this.agents.get(agentId);
    if (!agent) {
      return false;
    }

    return (
      agent.lifecycle === "running" ||
      Boolean(agent.activeForegroundTurnId) ||
      this.runs.hasRun(agentId)
    );
  }

  setPendingResumes(pendingResumes: PendingResumes): void {
    this.pendingResumes = pendingResumes;
  }

  /** The agent still waits for its restart resume, so its work is unfinished. */
  hasPendingResume(agentId: string): boolean {
    return this.pendingResumes?.hasPending(agentId) ?? false;
  }

  /** A wakeup, a permission request or a restart resume will continue the agent's work. */
  hasPendingActivity(agentId: string): boolean {
    return (
      this.hasPendingWakeup(agentId) ||
      this.hasPendingPermissions(agentId) ||
      this.hasPendingResume(agentId)
    );
  }

  /** A prompt takes over an agent that still waits for its restart resume. */
  supersedePendingResume(agentId: string): boolean {
    return this.pendingResumes?.supersedePending(agentId) ?? false;
  }

  /**
   * Stop, archive or kill of an agent that still waits for its restart resume. Await it before
   * writing the agent's record.
   */
  async stopPendingResume(agentId: string): Promise<void> {
    const cancellation = this.pendingResumes?.cancelPending(agentId);
    if (!cancellation) return;
    if (cancellation.dropped) {
      for (const listener of this.stopListeners) listener(agentId);
    }
    await cancellation.persisted;
  }

  /**
   * Notify before a turn, running or still owed by a restart, is stopped with no prompt replacing
   * it: Stop, `cancel_agent`, archive and kill, not a replacing prompt, a reload, or a rewind.
   * Listeners run before the agent settles.
   */
  onStop(listener: (agentId: string) => void): () => void {
    this.stopListeners.add(listener);
    return () => this.stopListeners.delete(listener);
  }

  /**
   * Coordinates foreground turn end with the message delivery queue so a ready queued follow-up
   * claims the next turn seamlessly without flashing idle to clients.
   */
  setQueuedFollowUpHook(
    hook: {
      hasReadyFollowUp: (agentId: string) => boolean;
      onForegroundTurnFinalized: (agentId: string) => void;
    } | null,
  ): void {
    this.queuedFollowUpHook = hook;
  }

  /** Releases a queued follow-up turn claim when no ready follow-up remains and emits idle state. */
  releasePendingTurnClaim(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (!agent || agent.pendingTurnClaim !== "queued_follow_up") return;
    if (this.hasInFlightRun(agentId)) return;
    if (this.queuedFollowUpHook?.hasReadyFollowUp(agentId)) return;
    agent.pendingTurnClaim = null;
    this.touchUpdatedAt(agent);
    this.emitState(agent);
  }

  /** Account usage an agent's provider observed while working (see `usage_observed`). */
  onUsageObserved(listener: UsageObservedListener): () => void {
    this.usageListeners.add(listener);
    return () => this.usageListeners.delete(listener);
  }

  subscribe(callback: AgentSubscriber, options?: SubscribeOptions): () => void {
    const targetAgentId =
      options?.agentId == null ? null : validateAgentId(options.agentId, "subscribe");
    const record: SubscriptionRecord = {
      callback,
      agentId: targetAgentId,
      includeInternal: options?.includeInternal === true,
    };
    this.subscribers.add(record);

    if (options?.replayState !== false) {
      if (record.agentId) {
        const agent = this.agents.get(record.agentId);
        if (agent) {
          callback({
            type: "agent_state",
            agent: { ...agent },
          });
        }
      } else {
        // Global subscribers skip internal agents unless they opted in.
        for (const agent of this.agents.values()) {
          if (agent.internal && !record.includeInternal) {
            continue;
          }
          callback({
            type: "agent_state",
            agent: { ...agent },
          });
        }
      }
    }

    return () => {
      this.subscribers.delete(record);
    };
  }

  subscriptionCount(): number {
    return this.subscribers.size;
  }

  listAgents(options?: { includeInternal?: boolean }): ManagedAgent[] {
    return Array.from(this.agents.values())
      .filter((agent) => options?.includeInternal === true || !agent.internal)
      .map((agent) => Object.assign({}, agent));
  }

  /** Archived internal agents still readable by id; see getRetiredInternalAgent. */
  listRetiredInternalAgents(): RetiredInternalAgent[] {
    const now = Date.now();
    const retired: RetiredInternalAgent[] = [];
    for (const [agentId, entry] of this.retiredInternalAgents) {
      if (entry.expiresAt <= now) {
        this.retiredInternalAgents.delete(agentId);
        continue;
      }
      retired.push({ record: entry.record, lastMessage: entry.lastMessage });
    }
    return retired;
  }

  async listImportableSessions(
    options?: ImportablePersistedAgentQueryOptions,
  ): Promise<ManagedImportableSessionsResult> {
    const query = normalizeImportSessionQuery(options?.query);
    const providerEntries = Array.from(this.clients.entries()).filter(
      ([provider, client]) =>
        client.capabilities.supportsSessionListing &&
        !!client.listImportableSessions &&
        this.isProviderImportable(provider, options?.providerFilter),
    );
    const providerResults = await Promise.all(
      providerEntries.map(async ([provider, client]) => {
        const cancellation = new AbortController();
        try {
          const sessions = await withTimeout(
            client.listImportableSessions!({
              signal: cancellation.signal,
              limit: options?.limit,
              query: options?.query,
              scanLimit: options?.scanLimit,
              cwd: options?.cwd,
            }),
            IMPORTABLE_SESSION_LIST_TIMEOUT_MS,
            `Timed out listing importable sessions for provider '${provider}' after ${IMPORTABLE_SESSION_LIST_TIMEOUT_MS}ms`,
          );
          return {
            sessions: sessions
              .filter((session) => matchesImportableSessionQuery(session, query))
              .map((session) => Object.assign(session, { provider })),
            error: null,
          };
        } catch (error) {
          cancellation.abort(error);
          // Some providers read history without a CLI, so only skip when listing needs one.
          if (error instanceof DefaultProviderExecutableNotFoundError) {
            return { sessions: [], error: null };
          }
          this.logger.warn(
            { err: error, provider },
            "Failed to list importable sessions for provider",
          );
          return {
            sessions: [],
            error: {
              provider,
              message: error instanceof Error ? error.message : String(error),
            },
          };
        }
      }),
    );
    const limit = options?.limit ?? 20;
    const providerSessionLists: ManagedImportableProviderSession[][] = [];
    const providerErrors: ImportableSessionProviderError[] = [];
    for (const result of providerResults) {
      if (result.sessions.length > 0) {
        providerSessionLists.push(result.sessions);
      }
      if (result.error) {
        providerErrors.push(result.error);
      }
    }

    return {
      sessions: mergeTopImportableProviderSessions(providerSessionLists, limit),
      providerErrors,
    };
  }

  private isProviderImportable(
    provider: AgentProvider,
    providerFilter: Set<string> | undefined,
  ): boolean {
    if (this.providerEnabled.get(provider) === false) {
      return false;
    }
    if (providerFilter && !providerFilter.has(provider)) {
      return false;
    }
    return true;
  }

  async listProviderAvailability(options?: {
    forceRefresh?: boolean;
  }): Promise<ProviderAvailability[]> {
    return Promise.all(
      Array.from(this.clients.keys()).map((provider) =>
        this.getProviderAvailability(provider, options),
      ),
    );
  }

  async getProviderAvailability(
    provider: AgentProvider,
    options?: { forceRefresh?: boolean },
  ): Promise<ProviderAvailability> {
    const client = this.clients.get(provider);
    if (!client) {
      return {
        provider,
        available: false,
        error: `No client registered for provider '${provider}'`,
      };
    }

    const forceRefresh = options?.forceRefresh === true;
    if (!forceRefresh) {
      const cached = this.providerAvailabilityCache.get(provider);
      if (cached && Date.now() < cached.expiresAtMs) {
        return cached.result;
      }
      const inFlight = this.providerAvailabilityInFlight.get(provider);
      if (inFlight) {
        return inFlight.promise;
      }
    } else {
      this.invalidateProviderAvailability(provider);
    }

    const generation = this.providerAvailabilityGeneration.get(provider) ?? 0;
    const probe = (async (): Promise<ProviderAvailability> => {
      let result: ProviderAvailability;
      let ttlMs = PROVIDER_AVAILABILITY_TTL_MS;
      try {
        const checked = await checkClientAvailability(client);
        result = {
          provider,
          available: checked.status === "available",
          error: checked.status === "error" ? checked.message : null,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn({ err: error, provider }, "Failed to check provider availability");
        result = {
          provider,
          available: false,
          error: message,
        };
        ttlMs = PROVIDER_AVAILABILITY_ERROR_TTL_MS;
      }
      if ((this.providerAvailabilityGeneration.get(provider) ?? 0) === generation) {
        this.providerAvailabilityCache.set(provider, {
          result,
          expiresAtMs: Date.now() + ttlMs,
        });
      }
      return result;
    })().finally(() => {
      const current = this.providerAvailabilityInFlight.get(provider);
      if (current && current.generation === generation && current.promise === probe) {
        this.providerAvailabilityInFlight.delete(provider);
      }
    });

    this.providerAvailabilityInFlight.set(provider, { generation, promise: probe });
    return probe;
  }

  private async requireProviderAvailableForSession(
    provider: AgentProvider,
    options?: { recheckIfUnavailable?: boolean },
  ): Promise<void> {
    let availability = await this.getProviderAvailability(provider);
    if (!availability.available && options?.recheckIfUnavailable) {
      availability = await this.getProviderAvailability(provider, { forceRefresh: true });
    }
    if (!availability.available) {
      throw new Error(
        availability.error ??
          `Provider '${provider}' is not available. Please ensure the CLI is installed.`,
      );
    }
  }

  private draftRequestKey(config: AgentSessionConfig): string {
    return JSON.stringify([
      config.provider,
      config.cwd,
      config.model ?? null,
      config.modeId ?? null,
      config.thinkingOptionId ?? null,
      config.providerOptions ?? null,
    ]);
  }

  async listDraftCommands(config: AgentSessionConfig): Promise<AgentSlashCommand[]> {
    const normalizedConfig = await this.normalizeConfig(config, { resolveDefaultModel: false });
    const client = this.requireClient(normalizedConfig.provider);
    if (!normalizedConfig.model) {
      return [];
    }
    await this.requireProviderAvailableForSession(normalizedConfig.provider);

    const requestKey = this.draftRequestKey(normalizedConfig);
    const existing = this.draftCommandsInFlight.get(requestKey);
    if (existing) {
      return existing;
    }

    const pending = (async (): Promise<AgentSlashCommand[]> => {
      if (client.listCommands) {
        return await client.listCommands(normalizedConfig);
      }

      const session = await client.createSession(normalizedConfig);
      try {
        if (!session.listCommands) {
          throw new Error(
            `Provider '${normalizedConfig.provider}' does not support listing commands`,
          );
        }
        return await session.listCommands();
      } finally {
        try {
          await session.close();
        } catch (error) {
          this.logger.warn(
            { err: error, provider: normalizedConfig.provider },
            "Failed to close draft command listing session",
          );
        }
      }
    })().finally(() => {
      if (this.draftCommandsInFlight.get(requestKey) === pending) {
        this.draftCommandsInFlight.delete(requestKey);
      }
    });

    this.draftCommandsInFlight.set(requestKey, pending);
    return pending;
  }

  async listDraftControls(config: AgentSessionConfig): Promise<AgentDraftControls> {
    const normalizedConfig = await this.normalizeConfig(config, { resolveDefaultModel: false });
    const client = this.requireClient(normalizedConfig.provider);
    const options = this.effectiveOptionsFor(
      normalizedConfig.provider,
      normalizedConfig.providerOptions,
    );
    if (!normalizedConfig.model && !client.listControls) {
      return { controls: [], options };
    }
    await this.requireProviderAvailableForSession(normalizedConfig.provider);

    const requestKey = this.draftRequestKey(normalizedConfig);
    const existing = this.draftControlsInFlight.get(requestKey);
    if (existing) {
      return existing;
    }

    const pending = (async (): Promise<AgentDraftControls> => {
      if (client.listControls) {
        return await client.listControls(normalizedConfig);
      }

      const session = await client.createSession(normalizedConfig);
      try {
        // The options a session opens with, as create would report them, so the controls'
        // selection matches what the first turn runs with.
        return {
          controls: session.controls ?? [],
          options: this.openedEffectiveOptions({ session, launchedOptions: options }),
        };
      } finally {
        try {
          await session.close();
        } catch (error) {
          this.logger.warn(
            { err: error, provider: normalizedConfig.provider },
            "Failed to close draft feature listing session",
          );
        }
      }
    })().finally(() => {
      if (this.draftControlsInFlight.get(requestKey) === pending) {
        this.draftControlsInFlight.delete(requestKey);
      }
    });

    this.draftControlsInFlight.set(requestKey, pending);
    return pending;
  }

  usageSession(id: string) {
    const agent = this.agents.get(id);
    return agent?.session?.usageSession?.() ?? null;
  }

  getAgent(id: string): ManagedAgent | null {
    const agent = this.agents.get(id);
    return agent ? { ...agent } : null;
  }

  private canQuerySessionCommands(agent: ActiveManagedAgent): boolean {
    return (
      this.acceptingAgentRegistrations &&
      this.agents.get(agent.id) === agent &&
      !this.historySessions.has(agent.session) &&
      !this.inFlightAgentCloses.has(agent.id) &&
      !this.collectingRuntimes.has(agent.id) &&
      !this.reloadedSessionCloses.has(agent.session) &&
      !this.runtimeClosingSessions.has(agent.session)
    );
  }

  /**
   * Fetches and persists slash commands for a live interactive session.
   * Returns `unavailable` when the agent is absent, shutting down, or history-only (unless
   * `upgradeHistory` is true, in which case the manager promotes the session before querying).
   */
  async queryLiveAgentCommands(
    agentId: string,
    options?: { upgradeHistory?: boolean },
  ): Promise<LiveAgentCommandsResult> {
    let agent = this.agents.get(agentId);
    if (!agent) {
      return { kind: "unavailable" };
    }
    if (this.historySessions.has(agent.session)) {
      if (!options?.upgradeHistory) {
        return { kind: "unavailable" };
      }
      await this.ensureInteractiveSession(agentId);
      agent = this.agents.get(agentId);
      if (!agent) {
        return { kind: "unavailable" };
      }
    }
    if (!this.canQuerySessionCommands(agent)) {
      return { kind: "unavailable" };
    }
    return this.fetchAndPersistSessionCommands(agent);
  }

  private populateSessionCommandsOnce(agent: ActiveManagedAgent): void {
    const session = agent.session;
    if (this.commandsPopulatedAfterTurn.has(session)) return;
    if (!this.canQuerySessionCommands(agent)) return;
    const task = this.fetchAndPersistSessionCommands(agent).then(
      (result) => {
        if (
          result.kind !== "unavailable" &&
          this.canQuerySessionCommands(agent) &&
          agent.session === session
        ) {
          this.commandsPopulatedAfterTurn.add(session);
        }
        return undefined;
      },
      (error) => {
        this.logger.debug(
          { err: error, agentId: agent.id, provider: agent.provider },
          "Failed to populate session slash commands",
        );
      },
    );
    this.trackBackgroundTask(task);
  }

  private fetchAndPersistSessionCommands(
    agent: ActiveManagedAgent,
  ): Promise<LiveAgentCommandsResult> {
    const session = agent.session;
    const existing = this.commandsFetchInFlight.get(session);
    if (existing) {
      return existing;
    }

    const pending = (async (): Promise<LiveAgentCommandsResult> => {
      if (!this.canQuerySessionCommands(agent) || agent.session !== session) {
        return { kind: "unavailable" };
      }
      if (!session.listCommands) {
        agent.commands = null;
        await this.persistSnapshot(agent);
        return { kind: "unsupported" };
      }
      const raw = await session.listCommands();
      const commands = dedupeSlashCommands(raw);
      if (!this.canQuerySessionCommands(agent) || agent.session !== session) {
        return { kind: "unavailable" };
      }
      agent.commands = commands;
      await this.persistSnapshot(agent);
      return { kind: "commands", commands };
    })().finally(() => {
      if (this.commandsFetchInFlight.get(session) === pending) {
        this.commandsFetchInFlight.delete(session);
      }
    });

    this.commandsFetchInFlight.set(session, pending);
    return pending;
  }

  async waitForAgentClose(agentId: string): Promise<void> {
    // Loading during reload must wait for the replacement, not resume another writer.
    await this.lifecycleMutationTails.get(agentId)?.settled;
    await this.inFlightAgentCloses?.get(agentId)?.catch(() => undefined);
  }

  /**
   * A live entry stays in the map while idle runtime cleanup closes it, but using it would
   * race the close. Callers must take the loader's close barrier instead of the live entry.
   */
  private hasUsableResidentRuntime(agentId: string): boolean {
    return this.agents.has(agentId) && !this.collectingRuntimes.has(agentId);
  }

  /** The agent's timeline head, including its displayed row count, without reading any row. */
  async describeTimeline(id: string): Promise<TimelineHead> {
    const head = await this.timeline.describe({
      agentId: validateAgentId(id, "describeTimeline"),
    });
    if (!head) {
      throw new Error(`Unknown agent '${id}'`);
    }
    return head;
  }

  /** What the agent's history shows of messages sent to it, without reading the rest of it. */
  async findDeliveryEvidence(id: string, keys: DeliveryKeys): Promise<DeliveryEvidence> {
    await this.requireHistory(id);
    return await this.timeline.findDeliveryEvidence({ agentId: id }, keys);
  }

  /** The agent's active prompt rows and timeline head, without its replies or tool output. */
  async getTimelinePrompts(id: string): Promise<TimelinePrompts> {
    await this.requireHistory(id);
    return await this.timeline.readPrompts({ agentId: id });
  }

  /** The timeline head of a loaded agent, or null when this agent is not loaded. Never loads. */
  async getLoadedTimelineHead(id: string): Promise<TimelineHead | null> {
    if (!this.getAgent(id)) return null;
    return await this.timeline.describe({ agentId: id });
  }

  async fetchTimeline(
    id: string,
    options?: AgentTimelineFetchOptions,
  ): Promise<AgentTimelineFetchResult> {
    await this.requireHistory(id);
    return await this.timeline.fetch({ agentId: id }, options);
  }

  async *walkTimelineBack(
    id: string,
    options?: TimelineWalkBackOptions,
  ): AsyncGenerator<ProjectedTimelineRow, void, undefined> {
    await this.requireHistory(id);
    yield* this.timeline.walkBack({ agentId: id }, options);
  }

  async searchTimeline(id: string, options: TimelineSearchOptions): Promise<TimelineSearchResult> {
    await this.requireHistory(id);
    return await this.timeline.search({ agentId: id }, options);
  }

  async listProviderSubagents(
    parentAgentId: string,
    options?: { includeArchived?: boolean },
  ): Promise<ProviderSubagentDescriptor[]> {
    this.requirePublicParent(parentAgentId);
    return await this.providerSubagents.list(parentAgentId, options);
  }

  async archiveProviderSubagents(
    parentAgentId: string,
    options?: {
      subagentIds?: readonly string[];
      parentSubagentId?: string | null;
      archivedAt?: string;
    },
  ): Promise<{
    archived: Array<{ subagentId: string; archivedAt: string }>;
    skippedIds: string[];
  }> {
    this.requirePublicParent(parentAgentId);
    const result = await this.providerSubagents.archiveFinished(parentAgentId, options);
    for (const event of result.events) {
      this.publishProviderSubagent(event);
    }
    return {
      archived: result.archived,
      skippedIds: result.skippedIds,
    };
  }

  listAgentBackgroundWork(agentId: string): AgentBackgroundWorkItem[] {
    const agent = this.agents.get(agentId);
    if (agent?.internal || (!agent && !this.backgroundWork.summary(agentId))) {
      throw new Error(`Unknown agent '${agentId}'`);
    }
    return this.backgroundWork.list(agentId);
  }

  setDaemonBackgroundWork(input: DaemonBackgroundWorkInput): void {
    this.publishBackgroundWork(input.agentId, this.backgroundWork.setDaemonBackgroundWork(input));
  }

  removeDaemonBackgroundWork(key: DaemonBackgroundWorkKey): void {
    this.publishBackgroundWork(key.agentId, this.backgroundWork.removeDaemonBackgroundWork(key));
  }

  async stopAgentBackgroundWork({
    agentId,
    itemId,
    stopToken,
    canManageAutomation,
  }: StopAgentBackgroundWorkOptions): Promise<void> {
    if (isDaemonBackgroundWorkItem({ id: itemId })) {
      if (this.agents.get(agentId)?.internal) throw new Error(`Unknown agent '${agentId}'`);
      if (!canManageAutomation)
        throw new Error("Managing automation is required to stop daemon background work");
      await this.backgroundWork.stopDaemon(agentId, itemId, stopToken);
      return;
    }
    this.requirePublicAgent(agentId);
    // Inventory events share the session queue; drain events already received before
    // authorizing the token, including a reconnect's ownership revocation.
    await this.sessionEventTails.get(agentId)?.catch(() => undefined);
    const { session } = this.requirePublicAgent(agentId);
    if (!session?.stopBackgroundWork) throw new Error("Background work cannot be stopped");
    const providerItemId = this.backgroundWork.authorizeProviderStop(agentId, itemId, stopToken);
    await session.stopBackgroundWork(providerItemId);
  }

  getAgentBackgroundWorkSummary(agentId: string) {
    return this.backgroundWork.summary(agentId);
  }

  /**
   * Whatever the agent started and still waits to hear from: its counted background work plus the
   * agents it awaits a finish notification from. Clients read this one number.
   */
  getAgentWaitingOn(agentId: string): number {
    return (
      countedBackgroundWork(this.backgroundWork.summary(agentId)) +
      (this.awaitedAgents?.awaitedCount(agentId) ?? 0)
    );
  }

  /**
   * Subset of `getAgentWaitingOn` backed by work on this host (counted background work plus local
   * awaited agents, excluding remote-host subscriptions). Used by cross-host subscribers to prevent
   * mutual cross-host cycles from latching at `waitingOn > 0`.
   */
  getAgentLocalWaitingOn(agentId: string): number {
    return (
      countedBackgroundWork(this.backgroundWork.summary(agentId)) +
      (this.awaitedAgents?.localAwaitedCount?.(agentId) ??
        this.awaitedAgents?.awaitedCount(agentId) ??
        0)
    );
  }

  /**
   * Agent IDs currently holding non-zero counted background work or awaited agents in memory
   * (`getAgentWaitingOn(id) > 0`), so callers sorting by `status_priority` can merge them without
   * hydrating archived rows.
   */
  listBusyAgentIds(): string[] {
    const ids = new Set<string>(this.backgroundWork.listRunningAgentIds());
    for (const agentId of this.awaitedAgents?.listAwaitedAgentIds() ?? []) {
      ids.add(agentId);
    }
    return Array.from(ids);
  }

  /** Counts the agents each agent awaits, and announces a change in that count. */
  setAwaitedAgents(awaited: AwaitedAgents): void {
    this.awaitedAgents = awaited;
    awaited.onAwaitedChange((agentId) => this.dispatch({ type: "waiting_on", agentId }));
  }

  /** The live session started work that will start another turn by itself. */
  hasPendingWakeup(agentId: string): boolean {
    return this.agents.get(agentId)?.session.hasPendingWakeup?.() ?? false;
  }

  private publishBackgroundWork(agentId: string, items: AgentBackgroundWorkItem[] | null): void {
    if (items) this.dispatch({ type: "background_work", agentId, items });
  }

  private clearProviderBackgroundWork(agentId: string): void {
    this.publishBackgroundWork(agentId, this.backgroundWork.clear(agentId));
  }

  /** The children each loaded public agent's current runtime reports running. */
  async listProviderSubagentActivity(): Promise<ProviderSubagentDescriptor[]> {
    // A provider can already be persisting a start before it enters the live set.
    if (this.pendingProviderStarts.size) await Promise.allSettled(this.pendingProviderStarts);
    if (!this.runningProviderSubagents.size) return [];
    interface ParentActivity {
      ids: ReadonlySet<string>;
      children: ProviderSubagentDescriptor[];
    }
    const reads: ParentActivity[] = [];
    const batch: Promise<ParentActivity>[] = [];
    for (const parent of this.agents.values()) {
      if (parent.internal) continue;
      const ids = this.runningProviderSubagents.get(parent.id);
      if (!ids?.size) continue;
      batch.push(
        this.providerSubagents.list(parent.id, { ids }).then((children) => ({ ids, children })),
      );
      if (batch.length === 128) {
        reads.push(...(await Promise.all(batch)));
        batch.length = 0;
        await setImmediate();
      }
    }
    reads.push(...(await Promise.all(batch)));
    // Closing a runtime detaches its set, even if a replacement reports the same child IDs.
    return reads.flatMap(({ ids, children }) =>
      children.filter(
        (child) =>
          this.runningProviderSubagents.get(child.parentAgentId) === ids && ids.has(child.id),
      ),
    );
  }

  async getProviderSubagent(
    parentAgentId: string,
    subagentId: string,
  ): Promise<ProviderSubagentDescriptor | null> {
    this.requirePublicParent(parentAgentId);
    return await this.providerSubagents.get(parentAgentId, subagentId);
  }

  async fetchProviderSubagentTimeline(
    parentAgentId: string,
    subagentId: string,
    options?: AgentTimelineFetchOptions,
  ): Promise<AgentTimelineFetchResult> {
    this.requirePublicParent(parentAgentId);
    await this.requireHistory(parentAgentId);
    return this.providerSubagents.fetchTimeline(parentAgentId, subagentId, options);
  }

  async createAgent(
    config: AgentSessionConfig,
    agentId: string | undefined,
    options: CreateAgentOptions,
  ): Promise<ManagedAgent> {
    const resolvedAgentId = validateAgentId(agentId ?? this.idFactory(), "createAgent");
    return this.trackAgentRegistrationOperation(
      this.runLifecycleMutation(resolvedAgentId, () =>
        this.createAgentInternal(config, resolvedAgentId, options),
      ),
    );
  }

  private requireSessionConfig(record: StoredAgentRecord): AgentSessionConfig {
    const config = buildSessionConfig(record, {
      validProviders: this.getRegisteredProviderIds(),
    });
    if (!config) {
      throw new Error(`Agent ${record.id} references unavailable provider '${record.provider}'`);
    }
    return config;
  }

  private createFromRecordUnlocked(
    record: StoredAgentRecord,
    options?: {
      caller?: DaemonCaller;
      publishWhenReady?: boolean;
    },
  ): Promise<ManagedAgent> {
    const config = this.requireSessionConfig(record);
    return this.createAgentInternal(
      config,
      record.id,
      {
        approveProjectResources: !record.archivedAt,
        labels: record.labels,
        metadata: record.metadata,
        workspaceId: record.workspaceId,
        owner: record.owner,
        background: record.background,
        env: record.launchEnv,
        initialTitle: record.title,
        ...(options?.caller ? { caller: options.caller } : {}),
      },
      { kind: "reopened", record, publishWhenReady: options?.publishWhenReady },
    );
  }

  private createAgentInternal(
    config: AgentSessionConfig,
    resolvedAgentId: string,
    options: CreateAgentOptions,
    origin: FirstSessionOrigin = { kind: "created" },
  ): Promise<ManagedAgent> {
    return this.launchAgent(resolvedAgentId, () =>
      this.createAgentSession(config, resolvedAgentId, options, origin),
    );
  }

  private async createAgentSession(
    config: AgentSessionConfig,
    resolvedAgentId: string,
    options: CreateAgentOptions,
    origin: FirstSessionOrigin,
  ): Promise<ManagedAgent> {
    this.assertAcceptingAgentRegistrations();
    config = this.withConvertedOptions(config);
    // A reopened agent was created before: its record already holds what the hooks decided.
    if (this.pluginLifecycle && !config.internal && origin.kind === "created") {
      const sent = exposeFeatureValuesToHook(config);
      const request = await this.pluginLifecycle.before(
        "agent.create.before",
        {
          config: sent,
          env: options.env,
          metadata: options.metadata ?? {},
          workspaceId: options.workspaceId ?? null,
        },
        options.caller,
      );
      // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01. A plugin written
      // against the previous SDK edits `config.featureValues`.
      config = {
        ...foldHookFeatureValues({
          returned: request.config,
          sent,
          convert: (values) => this.convertLegacyOptions(request.config.provider, values),
        }),
        internal: config.internal,
      };
      options = { ...options, env: request.env, metadata: request.metadata ?? options.metadata };
    }
    config = await this.withInheritedToolPolicy(config, options.labels);
    if (origin.kind === "reopened") this.discardRuntimeState(resolvedAgentId);
    else await this.deleteAgentState(resolvedAgentId);
    const { storedConfig, paseoToolPolicy } = await this.prepareSessionConfig(config, {
      env: options?.env,
    });
    this.requireEnabledProvider(storedConfig.provider);
    const client = await this.requireAvailableClient({
      provider: storedConfig.provider,
    });
    this.paseoToolPolicies.set(resolvedAgentId, paseoToolPolicy);
    const { launchContext, toolSupport } = await this.buildLaunchContext(
      resolvedAgentId,
      client,
      storedConfig,
      paseoToolPolicy,
      options?.env,
      {
        reason: "create",
        purpose: "interactive",
        workspaceId: options.workspaceId ?? null,
        title: options.initialTitle ?? storedConfig.title ?? null,
        background: options.background,
        labels: options.labels ?? {},
        metadata: options.metadata ?? {},
        approveProjectResources: options.approveProjectResources === true,
        internal: storedConfig.internal === true,
        caller: options.caller,
      },
    );
    const providerLaunchConfig = this.resolveProviderLaunchConfig(
      storedConfig,
      launchContext,
      toolSupport,
    );
    const createOptions = this.buildCreateSessionOptions(options);
    const launchedOptions = this.launchOptionsFor({ client, own: storedConfig.providerOptions });
    const session = await client.createSession(providerLaunchConfig, launchContext, createOptions);
    await this.requireExternalMcpSupport(session, providerLaunchConfig, launchContext);
    const agent = await this.registerSession(session, storedConfig, resolvedAgentId, {
      launchedOptions,
      labels: options.labels,
      metadata: options.metadata,
      initialTitle: options.initialTitle,
      workspaceId: options.workspaceId,
      owner: options.owner,
      background: options.background,
      launchEnv: options.env ? { ...options.env } : undefined,
      ...(origin.kind === "reopened" ? reopenedRegistrationOptions(origin) : {}),
    });
    this.syncAgentMcpTokenAfterLaunch(resolvedAgentId, providerLaunchConfig);
    if (!agent.internal && origin.kind === "created") {
      this.pluginLifecycle?.emit(
        "agent.create.after",
        {
          agent: describeHookAgent({ ...agent, title: agent.config.title }),
        },
        options.caller,
      );
    }
    return agent;
  }

  private buildCreateSessionOptions(options?: {
    persistSession?: boolean;
  }): AgentCreateSessionOptions | undefined {
    return options?.persistSession === undefined
      ? undefined
      : { persistSession: options.persistSession };
  }

  private resumeStoredRecordUnlocked(
    record: StoredAgentRecord,
    handle: AgentPersistenceHandle,
    options?: {
      purpose?: AgentResumePurpose;
      caller?: DaemonCaller;
    },
  ): Promise<ManagedAgent> {
    const config = this.requireSessionConfig(record);
    return this.resumeAgentFromPersistenceInternal(
      handle,
      config,
      record.id,
      {
        ...toResumeOptionsFromStored(record),
        ...(options?.caller ? { caller: options.caller } : {}),
      },
      {
        ...(options?.purpose ? { purpose: options.purpose } : {}),
        authoritativeConfig: true,
      },
      record,
    );
  }

  /**
   * Open an agent from its stored record, deciding inside the lifecycle lane whether to resume
   * an existing provider handle or create the agent's first session.
   */
  loadAgentFromRecord(
    agentId: string,
    purpose?: AgentResumePurpose,
    options?: { caller?: DaemonCaller },
  ): Promise<ManagedAgent> {
    const parsed = AgentIdSchema.safeParse(agentId);
    if (!parsed.success) {
      return Promise.reject(new AgentNotFoundError(agentId));
    }
    const resolvedAgentId = parsed.data;
    return this.trackAgentRegistrationOperation(
      this.runLifecycleMutation(resolvedAgentId, async () => {
        const record = await this.requireRegistry().get(resolvedAgentId);
        if (!record) throw new AgentNotFoundError(resolvedAgentId);
        return this.loadStoredRecordUnlocked(record, {
          purpose,
          caller: options?.caller,
          publishWhenReady: purpose === "history",
        });
      }),
    );
  }

  private loadStoredRecordUnlocked(
    record: StoredAgentRecord,
    options?: {
      purpose?: AgentResumePurpose;
      caller?: DaemonCaller;
      publishWhenReady?: boolean;
    },
  ): Promise<ManagedAgent> {
    const handle = toAgentPersistenceHandle(this.getRegisteredProviderIds(), record.persistence);
    if (handle) {
      return this.resumeStoredRecordUnlocked(record, handle, {
        purpose: options?.purpose,
        caller: options?.caller,
      });
    }
    return this.createFromRecordUnlocked(record, {
      caller: options?.caller,
      publishWhenReady: options?.publishWhenReady,
    });
  }

  // Reconstruct an agent from provider persistence. Callers should explicitly
  // hydrate timeline history after resume.
  resumeAgentFromPersistence(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    agentId?: string,
    options?: ResumeAgentOptions,
    resumeOptions?: AgentResumeSessionOptions,
  ): Promise<ManagedAgent> {
    const resolvedAgentId = validateAgentId(
      agentId ?? this.idFactory(),
      "resumeAgentFromPersistence",
    );
    return this.trackAgentRegistrationOperation(
      this.runLifecycleMutation(resolvedAgentId, () =>
        this.resumeAgentFromPersistenceInternal(
          handle,
          overrides,
          resolvedAgentId,
          options,
          resumeOptions,
        ),
      ),
    );
  }

  private resumeAgentFromPersistenceInternal(
    handle: AgentPersistenceHandle,
    overrides: Partial<AgentSessionConfig> | undefined,
    agentId: string,
    options?: ResumeAgentOptions,
    resumeOptions?: AgentResumeSessionOptions,
    storedRecord?: StoredAgentRecord,
  ): Promise<ManagedAgent> {
    return this.launchAgent(agentId, () =>
      this.resumeAgentSession(handle, overrides, agentId, options, resumeOptions, storedRecord),
    );
  }

  private async resumeAgentSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    agentId?: string,
    options?: ResumeAgentOptions,
    resumeOptions?: AgentResumeSessionOptions,
    storedRecord?: StoredAgentRecord,
  ): Promise<ManagedAgent> {
    this.assertAcceptingAgentRegistrations();
    const resolvedAgentId = validateAgentId(
      agentId ?? this.idFactory(),
      "resumeAgentFromPersistence",
    );
    const authoritativeConfig = resumeOptions?.authoritativeConfig === true;
    const { mergedConfig, resumeHandle } = resolveResumeConfigAndHandle(
      handle,
      overrides,
      authoritativeConfig,
    );
    // Decide residency from durable state inside the lifecycle lane. A loader may
    // have read the record before a queued archive or restore completed. Residency is
    // settled before the config is prepared, because a history load reads an archived
    // agent whose working directory may be gone.
    const record =
      storedRecord ?? (this.registry ? await this.registry.get(resolvedAgentId) : null);
    const requestedPurpose = resumeOptions?.purpose;
    const purpose = await resolveResumePurpose(record, requestedPurpose, mergedConfig.cwd);
    const currentResumeOptions: AgentResumeSessionOptions = {
      purpose,
      ...(authoritativeConfig ? { authoritativeConfig: true } : {}),
    };

    const launchEnv = record?.launchEnv;
    const workspaceId = resolveResumeWorkspaceId({ options, record });
    const { storedConfig, paseoToolPolicy } = await this.prepareSessionConfig(mergedConfig, {
      purpose,
      env: launchEnv,
      resolveDefaultModel: !authoritativeConfig,
    });
    const client = this.requireClient(handle.provider);
    await this.requireProviderAvailableForSession(handle.provider, {
      recheckIfUnavailable: true,
    });
    this.paseoToolPolicies.set(resolvedAgentId, paseoToolPolicy);
    const { launchContext, toolSupport } = await this.buildLaunchContext(
      resolvedAgentId,
      client,
      storedConfig,
      paseoToolPolicy,
      launchEnv,
      {
        reason: "resume",
        purpose,
        workspaceId,
        title: record?.title ?? mergedConfig.title ?? null,
        background: options?.background,
        ...agentEntityData(record ?? options),
        approveProjectResources: options?.approveProjectResources === true,
        internal: isInternalResume(storedConfig, record, options),
        caller: options?.caller,
      },
    );
    const providerLaunchConfig = this.resolveProviderLaunchConfig(
      storedConfig,
      launchContext,
      toolSupport,
    );
    const launchedOptions = this.launchOptionsFor({ client, own: storedConfig.providerOptions });
    const session = await client.resumeSession(
      resumeHandle,
      providerLaunchConfig,
      launchContext,
      currentResumeOptions,
    );
    if (purpose === "history") this.historySessions.add(session);
    await this.requireExternalMcpSupport(session, providerLaunchConfig, launchContext);
    const registered = await this.registerSession(session, storedConfig, resolvedAgentId, {
      launchedOptions,
      ...options,
      // Stored loads pass the single in-lane snapshot here; explicit-handle callers may have
      // read metadata and attention before a queued write updated the stored record.
      ...(record
        ? {
            metadata: record.metadata,
            attention: extractAttention(record),
            // Shown until the reopened session reports its own.
            sessionMetrics: record.sessionMetrics,
            storedRuntimeInfo: record.runtimeInfo,
          }
        : {}),
      workspaceId,
      launchEnv,
      persistence:
        purpose === "interactive" && session.persistenceUpdatedOnResume
          ? (session.describePersistence() ?? resumeHandle)
          : resumeHandle,
      restoring: true,
      importMissingHistory: true,
      // A history read can need an interactive runtime when the working directory still exists.
      // Its status must still reflect the read, which does not start a turn.
      publishWhenReady: requestedPurpose === "history",
    });
    this.syncAgentMcpTokenAfterLaunch(resolvedAgentId, providerLaunchConfig);
    return await this.settleStoredRewind(registered);
  }

  importProviderSession(input: ImportAgentSessionInput): Promise<ManagedAgent> {
    const resolvedAgentId = validateAgentId(this.idFactory(), "importProviderSession");
    return this.trackAgentRegistrationOperation(
      this.launchAgent(resolvedAgentId, async () => {
        const reservation = this.createProviderSessionReservation();
        try {
          return await this.importAgentSession(input, resolvedAgentId, reservation);
        } finally {
          reservation.release();
        }
      }),
    );
  }

  private async importAgentSession(
    input: ImportAgentSessionInput,
    resolvedAgentId: string,
    reservation: ProviderSessionReservation,
  ): Promise<ManagedAgent> {
    this.assertAcceptingAgentRegistrations();
    this.requireEnabledProvider(input.provider);
    await reservation.reserve([{ provider: input.provider, sessionId: input.providerHandleId }]);

    const client = await this.requireAvailableClient({ provider: input.provider });
    if (!client.importSession) {
      throw new Error(`Provider '${input.provider}' does not support importing sessions`);
    }

    const { storedConfig, paseoToolPolicy } = await this.prepareSessionConfig(
      {
        provider: input.provider,
        cwd: input.cwd,
      },
      { resolveDefaultModel: false },
    );
    let handedToRegistration = false;
    let unregisteredSession: AgentSession | undefined;
    let unregisteredPersistence: AgentPersistenceHandle | undefined;
    this.paseoToolPolicies.set(resolvedAgentId, paseoToolPolicy);
    try {
      const { launchContext, toolSupport } = await this.buildLaunchContext(
        resolvedAgentId,
        client,
        storedConfig,
        paseoToolPolicy,
        undefined,
        {
          reason: "import",
          purpose: "interactive",
          workspaceId: input.workspaceId,
          labels: input.labels ?? {},
          approveProjectResources: true,
        },
      );
      const providerLaunchConfig = this.resolveProviderLaunchConfig(
        storedConfig,
        launchContext,
        toolSupport,
      );
      const launchedOptions = this.launchOptionsFor({ client, own: storedConfig.providerOptions });
      reservation.assertStoresUnchanged();
      const imported = await client.importSession(
        {
          providerHandleId: input.providerHandleId,
          cwd: input.cwd,
        },
        { config: providerLaunchConfig, storedConfig, launchContext },
      );
      unregisteredSession = imported.session;
      unregisteredPersistence = imported.persistence;
      await reservation.reserve([imported.persistence]);
      await this.requireExternalMcpSupport(imported.session, providerLaunchConfig, launchContext, {
        closeOnFailure: false,
      });
      const runtimeInfo = await imported.session.getRuntimeInfo();
      const importedConfig = await this.normalizeConfig(
        stripInternalPaseoMcpServer({
          ...imported.config,
          model: runtimeInfo.model ?? imported.config.model,
        }),
        { resolveDefaultModel: false },
      );
      const importedEntries = projectImportedTimelineEntries(input.provider, imported.timeline);
      const initialTitle = resolveImportedAgentTitle(importedConfig, importedEntries);

      reservation.assertStoresUnchanged();
      handedToRegistration = true;
      const agent = await this.registerSession(imported.session, importedConfig, resolvedAgentId, {
        launchedOptions,
        labels: input.labels,
        workspaceId: input.workspaceId,
        providerImport: {
          reservation,
          history: importedEntries,
          subagents: imported.providerSubagentEvents ?? [],
          assertWorkspaceActive: input.assertWorkspaceActive,
        },
        sessionMetrics: imported.sessionMetrics,
        persistence: imported.persistence,
        initialTitle,
        publishWhenReady: true,
      });
      this.syncAgentMcpTokenAfterLaunch(resolvedAgentId, providerLaunchConfig);
      return agent;
    } finally {
      if (!handedToRegistration) {
        await this.discardUnregisteredImport(resolvedAgentId, { importedHistory: false });
        if (unregisteredSession && !(await this.closeUnregisteredSession(unregisteredSession))) {
          reservation.retainUnclosed([unregisteredPersistence]);
        }
      }
    }
  }

  private async discardUnregisteredImport(
    agentId: string,
    options: { importedHistory: boolean },
  ): Promise<void> {
    this.paseoToolPolicies.delete(agentId);
    if (options.importedHistory) {
      await this.timeline.delete({ agentId }).catch((err) => {
        this.logger.warn({ err, agentId }, "Failed to clean up aborted import history");
      });
    }
  }

  /**
   * Hot-reloads an active agent session, optionally with config overrides (voice-mode toggles and
   * similar config swaps). The timeline is kept as it is. Reload agent then brings in what the
   * provider's history adds with `reconcileProviderHistory`.
   */
  reloadAgentSession(
    agentId: string,
    overrides?: Partial<AgentSessionConfig>,
    options?: {
      rehydrateFromDisk?: boolean;
      requireVoiceSpeak?: boolean;
      caller?: DaemonCaller;
    },
  ): Promise<ManagedAgent> {
    return this.trackAgentRegistrationOperation(
      this.runLifecycleMutation(agentId, async () => {
        await this.reconcilePendingProviderSwitchUnlocked(agentId);
        return (await this.reloadSession(agentId, overrides, options)).agent;
      }),
    );
  }

  /**
   * Reconciles any open durable provider-switch intent left behind by a crash or partial failure.
   * Safe to call before loading a stored agent or inspecting its history.
   */
  async reconcilePendingProviderSwitch(agentId: string): Promise<void> {
    const scope: TimelineScope = { agentId };
    const head = await this.timeline.describe(scope);
    if (!head?.providerSwitch) return;
    await this.runLifecycleMutation(agentId, () =>
      this.reconcilePendingProviderSwitchUnlocked(agentId),
    );
  }

  private async reconcilePendingProviderSwitchUnlocked(agentId: string): Promise<void> {
    const scope: TimelineScope = { agentId };
    const head = await this.timeline.describe(scope);
    const intent = head?.providerSwitch;
    if (!intent) return;
    if (intent.phase === "preparing") {
      await this.timeline.abandonProviderSwitch(scope, intent.id);
      return;
    }
    if (this.registry) {
      const record = await this.registry.get(agentId);
      if (record) {
        const previousSessions = appendUniquePreviousSession(
          record.previousSessions,
          intent.fromPersistence,
        );
        const repaired: StoredAgentRecord = {
          ...clearPersistedSessionTruth(record),
          provider: intent.toProvider,
          config: intent.toConfig ?? null,
          lastModeId: intent.toConfig?.modeId ?? null,
          persistence: intent.targetPersistence ?? null,
          ...(previousSessions ? { previousSessions } : {}),
          controls: undefined,
          runtimeInfo: undefined,
          sessionMetrics: undefined,
          lastStatus: "closed",
          updatedAt: new Date().toISOString(),
        };
        await this.registry.upsert(repaired);
      }
    }
    await this.timeline.completeProviderSwitch(scope, intent.id);
  }

  /**
   * Moves an agent to a fresh session on another provider under the same `agentId`. Its visible
   * history stays, a durable `provider_switch` marker records the move, and the first prompt sent
   * afterwards carries the history to the new provider.
   */
  switchAgentProvider(agentId: string, input: SwitchAgentProviderInput): Promise<ManagedAgent> {
    const resolvedAgentId = validateAgentId(agentId, "switchAgentProvider");
    let finish!: () => void;
    const finished = new Promise<void>((settle) => {
      finish = settle;
    });
    const switches = this.activeProviderSwitches.get(resolvedAgentId) ?? new Set();
    this.activeProviderSwitches.set(resolvedAgentId, switches);
    switches.add(finished);
    return this.trackAgentRegistrationOperation(
      this.runLifecycleMutation(resolvedAgentId, () =>
        this.launchAgent(resolvedAgentId, () =>
          this.switchAgentProviderUnlocked(resolvedAgentId, input),
        ),
      ).finally(() => {
        switches.delete(finished);
        if (switches.size === 0) this.activeProviderSwitches.delete(resolvedAgentId);
        finish();
      }),
    );
  }

  private assertSourceAgentCanSwitch(params: {
    agentId: string;
    live: ActiveManagedAgent | null;
    interruptRunning?: boolean;
    clearPendingPermissions?: boolean;
    allowedPendingPermissionIds?: ReadonlySet<string>;
  }): void {
    const {
      agentId,
      live,
      interruptRunning,
      clearPendingPermissions,
      allowedPendingPermissionIds,
    } = params;
    if (!live) return;
    const running = this.hasInFlightRun(agentId);
    if (running && !interruptRunning) {
      throw new AgentTurnBusyError(`Cannot switch provider while agent ${agentId} is running`);
    }
    const hasBlockingPermission =
      allowedPendingPermissionIds !== undefined
        ? [...live.pendingPermissions.keys()].some((id) => !allowedPendingPermissionIds.has(id))
        : live.pendingPermissions.size > 0;
    const interruptClearsPermissions = running && clearPendingPermissions === true;
    if (hasBlockingPermission && !interruptClearsPermissions) {
      throw new Error(
        `Cannot switch provider while agent ${agentId} has pending permission requests`,
      );
    }
  }

  /**
   * Refuse a switch that cannot happen, then cut a running turn if the caller asked for it. The
   * cut comes last, so a refused switch leaves the turn running.
   */
  private async admitProviderSwitch(
    agentId: string,
    input: SwitchAgentProviderInput,
    storedRecord: StoredAgentRecord | null,
  ): Promise<{ targetClient: AgentClient; allowedPendingPermissionIds: ReadonlySet<string> }> {
    if (storedRecord?.archivedAt) {
      throw new Error(`Agent is archived: ${agentId}`);
    }
    const live = this.agents.get(agentId) ?? null;
    const currentProvider = live?.provider ?? storedRecord?.provider;
    if (!currentProvider) {
      throw new AgentNotFoundError(agentId);
    }
    if (input.toProvider === currentProvider) {
      throw new AgentAlreadyOnProviderError(agentId, input.toProvider);
    }
    this.assertSourceAgentCanSwitch({
      agentId,
      live,
      interruptRunning: input.interruptRunning,
      clearPendingPermissions: input.clearPendingPermissions,
    });
    this.requireEnabledProvider(input.toProvider);
    const targetClient = await this.requireAvailableClient({ provider: input.toProvider });
    // A turn or a permission request can arrive while the target is checked.
    this.assertSourceAgentCanSwitch({
      agentId,
      live,
      interruptRunning: input.interruptRunning,
      clearPendingPermissions: input.clearPendingPermissions,
    });
    const wasRunning = this.hasInFlightRun(agentId);
    // Snapshot only approvals already present before interrupting so a failed target launch keeps
    // them answerable while any new request arriving during switch still blocks commit.
    const allowedPendingPermissionIds =
      wasRunning && input.clearPendingPermissions === true && live
        ? new Set(live.pendingPermissions.keys())
        : new Set<string>();
    if (wasRunning) {
      await this.cancelAgentRunBefore(agentId, "switch");
    }
    return { targetClient, allowedPendingPermissionIds };
  }

  private async ensureSourceAgentReadyForSwitch(params: {
    agentId: string;
    scope: TimelineScope;
    storedRecord: StoredAgentRecord | null;
    allowedPendingPermissionIds: ReadonlySet<string>;
  }): Promise<ActiveManagedAgent | null> {
    const { agentId, scope, storedRecord, allowedPendingPermissionIds } = params;
    const existingLive = this.agents.get(agentId) ?? null;
    if (existingLive) {
      this.assertSourceAgentCanSwitch({ agentId, live: existingLive, allowedPendingPermissionIds });
      await this.settleOpenRewind(existingLive, { judge: false });
      return existingLive;
    }
    if (!storedRecord) {
      throw new AgentNotFoundError(agentId);
    }
    return await this.prepareDormantAgentForSwitch(agentId, scope, storedRecord);
  }

  private async prepareDormantAgentForSwitch(
    agentId: string,
    scope: TimelineScope,
    storedRecord: StoredAgentRecord,
  ): Promise<ActiveManagedAgent | null> {
    const existingHead = await this.timeline.describe(scope);
    if (existingHead?.rewind) {
      if (!existingHead.rewind.cut) {
        throw new RewindOutcomeUnknownError();
      }
      const completion = await this.timeline.completeRewind(scope, existingHead.rewind.id, {
        publish: (commit) => this.publishRetirement(agentId, commit),
      });
      if (completion.kind === "unpublished") {
        this.logger.error(
          { err: completion.error, agentId },
          "Failed to publish committed rewind before provider switch",
        );
      }
      return null;
    }
    if (existingHead) {
      return null;
    }
    const handle = toAgentPersistenceHandle(
      this.getRegisteredProviderIds(),
      storedRecord.persistence,
    );
    if (!handle) {
      await this.timeline.open(scope);
      return null;
    }
    await this.resumeStoredRecordUnlocked(storedRecord, handle);
    return this.requireSessionAgent(agentId);
  }

  private async extractSwitchSourceContext(
    agentId: string,
    existingLive: ActiveManagedAgent | null,
    storedRecord: StoredAgentRecord | null,
  ) {
    const raw = existingLive
      ? extractSwitchSourceFromLive(existingLive, storedRecord)
      : extractSwitchSourceFromStored(storedRecord!);
    const persistedTitle = await this.resolveInitialPersistedTitle(
      agentId,
      {
        provider: raw.fromProvider,
        cwd: raw.cwd,
        title: raw.titleCandidate,
      },
      raw.storedTitle,
    );
    return {
      ...raw,
      persistedTitle,
    };
  }

  private async closeLiveSessionForSwitch(
    existingLive: ActiveManagedAgent | null,
    agentId: string,
  ): Promise<void> {
    if (!existingLive) return;
    await this.closeReloadedSession(existingLive.session, agentId);
    await this.drainSessionEvents(agentId);
    await this.cancelRunningProviderSubagents(agentId);
    this.clearProviderBackgroundWork(agentId);
    // Notify stream consumers and agent.permission.after hooks for approvals the source session
    // did not report resolving during close (e.g. PluginAgentSession discards events on close).
    this.resolvePendingPermissionsForAgent(
      existingLive,
      existingLive.provider,
      undefined,
      "Provider switched",
    );
    await this.prepareAgentForClosure(existingLive, "provider switched");
  }

  private async commitProviderSwitchMarker(
    agentId: string,
    scope: TimelineScope,
    intentId: string,
    markerItem: ProviderSwitchTimelineItem,
    targetPersistence: AgentPersistenceHandle | null,
  ): Promise<void> {
    const commitResult = await this.timeline.commitProviderSwitch(scope, intentId, {
      markerEntry: { provider: markerItem.toProvider, item: markerItem },
      targetPersistence,
      publish: (commit) =>
        this.publishTimelineEvent(
          agentId,
          { type: "timeline", item: markerItem, provider: markerItem.toProvider },
          commit,
        ),
    });
    if (commitResult.kind === "absent") {
      throw new Error(`Provider switch intent '${intentId}' disappeared before commit`);
    }
    if (commitResult.kind === "unpublished") {
      this.logger.error(
        { err: commitResult.error, agentId },
        "Failed to publish committed provider switch marker",
      );
    }
  }

  private async buildPreSwitchHandoff(
    scope: TimelineScope,
    head: TimelineHead,
    fallbackFromProvider: AgentProvider,
    toProvider: AgentProvider,
    agentTitle: string | null,
    cwd: string,
  ) {
    const markerPage = await this.timeline.fetch(scope, {
      direction: "before",
      cursor: { epoch: head.epoch, seq: head.activeSegmentStartSeq + 1 },
      limit: 1,
    });
    const markerRow = markerPage.rows.find(
      (row) => row.seqStart === head.activeSegmentStartSeq && row.item.type === "provider_switch",
    );
    const fromProvider =
      markerRow?.item.type === "provider_switch"
        ? markerRow.item.fromProvider
        : fallbackFromProvider;
    return buildProviderSwitchHandoff({
      newestFirst: this.timeline.walkBack(scope, { beforeSeq: head.activeSegmentStartSeq }),
      fromProvider,
      toProvider,
      agentTitle,
      cwd,
    });
  }

  private async buildActiveSwitchHandoff(
    scope: TimelineScope,
    existingLive: ActiveManagedAgent | null,
    source: { fromProvider: AgentProvider; persistedTitle: string | null; cwd: string },
    toProvider: AgentProvider,
  ) {
    if (existingLive) {
      await this.settleOpenRewind(existingLive, { judge: false });
    }
    return buildProviderSwitchHandoff({
      newestFirst: this.timeline.walkBack(scope),
      fromProvider: source.fromProvider,
      toProvider,
      agentTitle: source.persistedTitle,
      cwd: source.cwd,
    });
  }

  private async switchAgentProviderUnlocked(
    agentId: string,
    input: SwitchAgentProviderInput,
  ): Promise<ManagedAgent> {
    this.assertAcceptingAgentRegistrations();
    await this.reconcilePendingProviderSwitchUnlocked(agentId);

    const scope: TimelineScope = { agentId };
    const storedRecord = this.registry ? await this.registry.get(agentId) : null;
    const { targetClient, allowedPendingPermissionIds } = await this.admitProviderSwitch(
      agentId,
      input,
      storedRecord,
    );
    const existingLive = await this.ensureSourceAgentReadyForSwitch({
      agentId,
      scope,
      storedRecord,
      allowedPendingPermissionIds,
    });
    const source = await this.extractSwitchSourceContext(agentId, existingLive, storedRecord);
    const targetConfig = buildSwitchTargetSessionConfig(input, source);
    const hadPreviousPaseoToolPolicy = this.paseoToolPolicies.has(agentId);
    const previousPaseoToolPolicy = this.paseoToolPolicies.get(agentId);
    const { storedConfig, paseoToolPolicy } = await this.prepareSessionConfig(targetConfig, {
      env: source.launchEnv,
    });

    let targetSession: AgentSession | undefined;
    let intent: TimelineProviderSwitchIntent | null = null;
    let closedExisting = false;
    let committed = false;
    let handedToRegistration = false;
    let reserved = false;

    try {
      this.paseoToolPolicies.set(agentId, paseoToolPolicy);
      const { launchContext, toolSupport } = await this.buildLaunchContext(
        agentId,
        targetClient,
        storedConfig,
        paseoToolPolicy,
        source.launchEnv,
        {
          reason: "create",
          purpose: "interactive",
          workspaceId: source.workspaceId ?? null,
          title: source.persistedTitle,
          background: source.background,
          labels: source.labels,
          metadata: source.metadata,
          approveProjectResources: true,
          internal: source.internal === true,
          caller: input.caller,
        },
      );
      const providerLaunchConfig = this.resolveProviderLaunchConfig(
        storedConfig,
        launchContext,
        toolSupport,
      );
      const launchedOptions = this.launchOptionsFor({
        client: targetClient,
        own: storedConfig.providerOptions,
      });

      targetSession = await targetClient.createSession(providerLaunchConfig, launchContext);
      await this.requireExternalMcpSupport(targetSession, providerLaunchConfig, launchContext);
      const targetRuntimeInfo = await targetSession.getRuntimeInfo().catch(() => undefined);
      const targetPersistence = normalizePersistenceForConfig(
        targetSession.describePersistence(),
        storedConfig,
      );

      // Re-verify idle right before committing/closing the source session, then immediately
      // reserve exclusive switch admission without yielding so no turn or rewind can sneak in.
      this.assertSourceAgentCanSwitch({ agentId, live: existingLive, allowedPendingPermissionIds });
      this.providerSwitchReservations.add(agentId);
      reserved = true;

      // Read handoff AFTER reserving switch admission and settling any open rewind so
      // the marker context reflects the exact active history.
      const handoff = await this.buildActiveSwitchHandoff(
        scope,
        existingLive,
        source,
        input.toProvider,
      );

      intent = await this.timeline.beginProviderSwitch(scope, {
        fromProvider: source.fromProvider,
        fromPersistence: source.fromPersistence,
        fromModel: source.fromModel,
        toProvider: input.toProvider,
        toConfig: toSerializableAgentConfig(storedConfig),
        targetPersistence,
        context: handoff.summary,
      });

      await this.closeLiveSessionForSwitch(existingLive, agentId);
      closedExisting = existingLive !== null;
      this.assertAcceptingAgentRegistrations();

      const markerItem: ProviderSwitchTimelineItem = {
        type: "provider_switch",
        fromProvider: source.fromProvider,
        toProvider: input.toProvider,
        fromModel: source.fromModel,
        toModel: targetRuntimeInfo?.model ?? storedConfig.model ?? null,
        fromSessionId: source.fromPersistence?.sessionId ?? null,
        toSessionId: targetPersistence?.sessionId ?? null,
        context: handoff.summary,
      };
      await this.commitProviderSwitchMarker(
        agentId,
        scope,
        intent.id,
        markerItem,
        targetPersistence,
      );
      committed = true;

      const previousSessions = appendUniquePreviousSession(
        storedRecord?.previousSessions,
        source.fromPersistence,
      );
      handedToRegistration = true;
      const switchedAgent = await this.registerSession(targetSession, storedConfig, agentId, {
        launchedOptions,
        labels: source.labels,
        metadata: source.metadata,
        workspaceId: source.workspaceId,
        owner: source.owner,
        background: source.background,
        launchEnv: source.launchEnv,
        createdAt: source.createdAt,
        updatedAt: new Date(),
        lastUserMessageAt: source.lastUserMessageAt,
        initialTitle: source.persistedTitle,
        previousSessions,
        restoring: true,
      });
      this.syncAgentMcpTokenAfterLaunch(agentId, providerLaunchConfig);

      await this.timeline.completeProviderSwitch(scope, intent.id);

      return switchedAgent;
    } catch (error) {
      if (!committed && intent) {
        await this.timeline.abandonProviderSwitch(scope, intent.id).catch(() => undefined);
      }
      throw error;
    } finally {
      if (reserved) this.providerSwitchReservations.delete(agentId);
      if (!handedToRegistration) {
        await this.cleanupFailedProviderSwitch({
          agentId,
          closedExisting,
          hadPreviousPaseoToolPolicy,
          previousPaseoToolPolicy,
          targetSession,
        });
      }
    }
  }

  private async cleanupFailedProviderSwitch(params: {
    agentId: string;
    closedExisting: boolean;
    hadPreviousPaseoToolPolicy: boolean;
    previousPaseoToolPolicy: ProviderPaseoToolsPolicy | undefined;
    targetSession: AgentSession | undefined;
  }): Promise<void> {
    // The closed agent drops its plugin record; a launch that never closed it leaves the rollback to launchAgent.
    if (params.closedExisting) {
      this.detachPluginTools(params.agentId);
      this.mcpTokenRegistry.revoke(params.agentId);
    }
    this.restoreToolPolicyOnSwitchFailure(
      params.agentId,
      params.hadPreviousPaseoToolPolicy,
      params.previousPaseoToolPolicy,
    );
    if (params.targetSession) {
      await this.closeUnregisteredSession(params.targetSession);
    }
  }

  private restoreToolPolicyOnSwitchFailure(
    agentId: string,
    hadPrevious: boolean,
    previous: ProviderPaseoToolsPolicy | undefined,
  ): void {
    if (hadPrevious) {
      this.paseoToolPolicies.set(agentId, previous);
    } else {
      this.paseoToolPolicies.delete(agentId);
    }
  }

  private reloadSession(
    agentId: string,
    overrides?: Partial<AgentSessionConfig>,
    options?: {
      rehydrateFromDisk?: boolean;
      requireVoiceSpeak?: boolean;
      caller?: DaemonCaller;
    },
  ): Promise<{ agent: ManagedAgent; rewind: RewindSettlement }> {
    return this.launchAgent(agentId, () => this.reopenAgentSession(agentId, overrides, options));
  }

  /**
   * Runs one provider launch: create, resume, import, or reopen. Its plugin open takes over the session once
   * `registerSession` admits the agent. A launch that fails before then discards that open, so a session still
   * running keeps its plugin tools.
   */
  private async launchAgent<T>(agentId: string, launch: () => Promise<T>): Promise<T> {
    this.launchingAgents.add(agentId);
    try {
      return await launch();
    } catch (error) {
      this.pluginSessions?.sessionLaunchFailed(agentId);
      if (!this.agents.has(agentId)) {
        this.mcpTokenRegistry.revoke(agentId);
      }
      throw error;
    } finally {
      this.launchingAgents.delete(agentId);
    }
  }

  private async reopenAgentSession(
    agentId: string,
    overrides?: Partial<AgentSessionConfig>,
    options?: {
      rehydrateFromDisk?: boolean;
      requireVoiceSpeak?: boolean;
      caller?: DaemonCaller;
    },
  ): Promise<{ agent: ManagedAgent; rewind: RewindSettlement }> {
    this.assertAcceptingAgentRegistrations();
    let existing = this.requireSessionAgent(agentId);
    if (this.hasInFlightRun(agentId)) {
      await this.cancelAgentRunBefore(agentId, "reload");
      existing = this.requireSessionAgent(agentId);
    }
    // An open rewind is judged from the resumed session's history.
    const settleRewind = ((await this.timeline.describe({ agentId }))?.rewind ?? null) !== null;
    const preservedLastUsage = existing.lastUsage;
    const preservedSessionMetrics = existing.sessionMetrics;
    const preservedLastError = existing.lastError;
    const preservedAttention = existing.attention;
    const handle = existing.persistence;
    const provider = handle?.provider ?? existing.provider;
    const client = this.requireClient(provider);
    const refreshConfig = {
      ...existing.config,
      ...overrides,
      provider,
    } as AgentSessionConfig;
    const { storedConfig, paseoToolPolicy } = await this.prepareSessionConfig(refreshConfig, {
      env: existing.launchEnv,
    });
    const hadPreviousPaseoToolPolicy = this.paseoToolPolicies.has(agentId);
    const previousPaseoToolPolicy = this.paseoToolPolicies.get(agentId);
    const { launchContext, toolSupport } = await this.buildLaunchContext(
      agentId,
      client,
      storedConfig,
      paseoToolPolicy,
      existing.launchEnv,
      {
        reason: "refresh",
        purpose: "interactive",
        workspaceId: existing.workspaceId,
        title: await this.resolveInitialPersistedTitle(agentId, existing.config, null),
        background: existing.background,
        labels: existing.labels,
        metadata: existing.metadata,
        approveProjectResources: !existing.internal,
        internal: existing.internal === true,
        caller: options?.caller,
      },
    );
    const providerLaunchConfig = this.resolveReloadLaunchConfig(
      existing,
      storedConfig,
      launchContext,
      toolSupport,
      options,
    );

    let session: AgentSession | undefined;
    let closedExisting: ManagedAgentClosed | undefined;
    let handedToRegistration = false;
    try {
      // A persisted thread can have only one writer, even when its turn is idle.
      await this.closeReloadedSession(existing.session, agentId);
      await this.drainSessionEvents(agentId);
      await this.cancelRunningProviderSubagents(agentId);
      this.clearProviderBackgroundWork(agentId);
      closedExisting = await this.prepareAgentForClosure(existing, "agent reloaded");
      await this.persistSnapshot(closedExisting);
      this.assertAcceptingAgentRegistrations();

      this.paseoToolPolicies.set(agentId, paseoToolPolicy);
      const launchedOptions = this.launchOptionsFor({ client, own: storedConfig.providerOptions });
      session = handle
        ? await client.resumeSession(handle, providerLaunchConfig, launchContext)
        : await client.createSession(providerLaunchConfig, launchContext);
      await this.requireExternalMcpSupport(session, providerLaunchConfig, launchContext);
      this.assertVoiceSpeakSupportIfRequired(session, providerLaunchConfig, launchContext, options);
      this.assertAcceptingAgentRegistrations();

      // Preserve existing labels and timeline during reload.
      handedToRegistration = true;
      // Awaited here so a failed registration reports the closed agent below.
      const snapshot = await this.registerSession(session, storedConfig, agentId, {
        launchedOptions,
        labels: existing.labels,
        metadata: existing.metadata,
        workspaceId: existing.workspaceId,
        owner: existing.owner,
        background: existing.background,
        launchEnv: existing.launchEnv,
        createdAt: existing.createdAt,
        updatedAt: existing.updatedAt,
        lastUserMessageAt: existing.lastUserMessageAt,
        lastUsage: preservedLastUsage,
        sessionMetrics: preservedSessionMetrics,
        lastError: preservedLastError,
        lastSettledTurnId: existing.lastSettledTurnId ?? null,
        attention: preservedAttention,
        restoring: true,
      });
      this.syncAgentMcpTokenAfterLaunch(agentId, providerLaunchConfig);
      return settleRewind
        ? this.settleRewindAfterResume(snapshot)
        : { agent: snapshot, rewind: "none" as const };
    } catch (error) {
      if (closedExisting && !this.agents.has(agentId)) {
        this.emitClosedAgent(closedExisting);
      } else if (this.agents.get(agentId) === existing) {
        existing.lifecycle = "error";
        existing.lastError = error instanceof Error ? error.message : String(error);
        existing.lastSettledTurnId = randomUUID();
        this.raiseErrorAttention(existing);
        this.emitState(existing);
      }
      throw error;
    } finally {
      if (!handedToRegistration) {
        // The closed agent drops its plugin record; a launch that never closed it leaves the rollback to launchAgent.
        if (closedExisting) {
          this.detachPluginTools(agentId);
          this.mcpTokenRegistry.revoke(agentId);
        }
        if (hadPreviousPaseoToolPolicy) {
          this.paseoToolPolicies.set(agentId, previousPaseoToolPolicy);
        } else {
          this.paseoToolPolicies.delete(agentId);
        }
        if (session) {
          await this.closeUnregisteredSession(session);
        }
      }
    }
  }

  /**
   * Brings in what the provider's own history adds to the agent's owned history, which is never
   * changed: rows the provider has after the owned conversation are appended as ordinary live rows.
   * A mismatch in the prompt sequence is reported as `diverged` and changes nothing.
   */
  reconcileProviderHistory(agentId: string): Promise<ProviderHistoryReconcile> {
    return this.runLifecycleMutation(agentId, async () => {
      const agent = this.requireSessionAgent(agentId);
      const session = agent.session;
      const history = await this.readProviderHistory(session.streamHistory());
      const canRecoverReply = () =>
        agent.provider === "codex" &&
        agent.session === session &&
        !isStartingOrRunning(agent.lifecycle) &&
        !this.hasInFlightRun(agentId);
      const result = await this.timeline.reconcileProviderHistory({ agentId }, history.entries, {
        replies: canRecoverReply() ? history.replies : undefined,
        canRecoverReply,
        publish: (commits) => {
          for (const commit of commits) {
            this.publishTimelineEvent(agentId, historyEvent(agent.provider, commit), commit);
          }
        },
      });
      this.logger.info({ agentId, result: result.kind }, "agent.provider_history.reconciled");
      if (result.kind === "diverged" || result.kind === "rewind_open") {
        if (result.kind === "diverged") {
          this.logger.warn({ agentId, reason: result.reason }, "agent.provider_history.diverged");
        }
        return result;
      }
      if (result.kind === "unchanged") {
        if (history.sessionMetrics !== undefined) {
          agent.sessionMetrics = history.sessionMetrics;
          this.emitState(agent);
        }
        return result;
      }
      if (result.kind === "unpublished") {
        this.logger.error({ err: result.error, agentId }, "Failed to publish provider history");
      }
      await this.applyProviderSubagentHistory(agentId, history.subagents, { dispatch: true });
      if (history.sessionMetrics !== undefined) {
        agent.sessionMetrics = history.sessionMetrics;
      }
      this.touchUpdatedAt(agent);
      this.emitState(agent);
      return { kind: "appended" };
    });
  }

  /** Whether the timeline holds the agent's history, so reads need no provider session. */
  async hasStoredHistory(agentId: string): Promise<boolean> {
    return (await this.timeline.describe({ agentId })) !== null;
  }

  /** Validates a reload's launch before it closes the running session. */
  private resolveReloadLaunchConfig(
    existing: ActiveManagedAgent,
    storedConfig: AgentSessionConfig,
    launchContext: AgentLaunchContext,
    toolSupport: SessionToolSupport,
    options?: { requireVoiceSpeak?: boolean },
  ): AgentSessionConfig {
    const providerLaunchConfig = this.resolveProviderLaunchConfig(
      storedConfig,
      launchContext,
      toolSupport,
    );
    const mcpServers = stripInternalPaseoMcpServer(providerLaunchConfig).mcpServers ?? {};
    if (
      Object.keys(mcpServers).length > 0 &&
      existing.session.capabilities.supportsMcpServers !== true
    ) {
      throw this.unsupportedMcpError(providerLaunchConfig, launchContext);
    }
    this.assertVoiceSpeakSupportIfRequired(
      existing.session,
      providerLaunchConfig,
      launchContext,
      options,
    );
    return providerLaunchConfig;
  }

  private async closeReloadedSession(session: AgentSession, agentId: string): Promise<void> {
    let operation = this.reloadedSessionCloses.get(session);
    if (!operation) {
      operation = session.close();
      this.reloadedSessionCloses.set(session, operation);
      // Keep pending closes across request timeouts; a retry must await the same release.
      void operation.catch(() => this.reloadedSessionCloses.delete(session));
    }
    const result = await this.waitWithTimeout({
      operation,
      timeoutMs: this.rescueTimeouts.reloadSessionCloseMs,
      onLateError: (error) => {
        this.logger.warn(
          { err: error, agentId },
          "Previous session close failed after refresh timeout",
        );
      },
    });
    if (result === "timed_out") {
      throw new Error("Timed out closing previous session during refresh");
    }
  }

  private async waitWithTimeout(options: TimeoutOptions): Promise<TimeoutResult> {
    let didTimeOut = false;
    let timer: NodeJS.Timeout | null = null;
    const operation = options.operation
      .then((): TimeoutResult => "completed")
      .catch((error) => {
        if (didTimeOut) {
          options.onLateError?.(error);
          return "timed_out" as const;
        }
        throw error;
      });

    try {
      return await Promise.race([
        operation,
        new Promise<TimeoutResult>((resolvePromise) => {
          timer = setTimeout(() => {
            didTimeOut = true;
            resolvePromise("timed_out");
          }, options.timeoutMs);
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * The archived snapshot of an internal agent, for a while after archive.
   * Null once it has expired or was never an internal agent.
   */
  getRetiredInternalAgent(agentId: string): RetiredInternalAgent | null {
    const entry = this.retiredInternalAgents.get(agentId);
    if (!entry) {
      return null;
    }
    if (entry.expiresAt <= Date.now()) {
      this.retiredInternalAgents.delete(agentId);
      return null;
    }
    return { record: entry.record, lastMessage: entry.lastMessage };
  }

  private retireInternalAgent(entry: RetiredInternalAgent): void {
    const now = Date.now();
    for (const [agentId, retired] of this.retiredInternalAgents) {
      if (retired.expiresAt <= now) {
        this.retiredInternalAgents.delete(agentId);
      }
    }
    while (this.retiredInternalAgents.size >= RETIRED_INTERNAL_AGENT_LIMIT) {
      const oldest = this.retiredInternalAgents.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.retiredInternalAgents.delete(oldest);
    }
    this.retiredInternalAgents.set(entry.record.id, {
      ...entry,
      expiresAt: now + RETIRED_INTERNAL_AGENT_TTL_MS,
    });
  }

  /** Capture runtime capabilities without handing lifecycle ownership to the collector. */
  getRuntimeCleanupCandidates(): RuntimeCleanupCandidate[] {
    if (!this.registry) return [];
    const candidates: RuntimeCleanupCandidate[] = [];
    for (const agent of this.agents.values()) {
      const updatedAt = agent.updatedAt;
      let identity = this.runtimeCleanupIdentities.get(agent.session);
      if (!identity) {
        identity = Object.freeze({ openedAt: Date.now() });
        this.runtimeCleanupIdentities.set(agent.session, identity);
      }
      const isEligible = () =>
        this.agents.get(agent.id) === agent &&
        agent.updatedAt === updatedAt &&
        this.runtimeHasNoPendingWork(agent);
      candidates.push({
        identity,
        agentId: agent.id,
        parentAgentId: getParentAgentIdFromLabels(agent.labels) ?? undefined,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? null,
        lastActivityAt: Math.max(updatedAt.getTime(), identity.openedAt),
        isEligible,
        canStopRuntime: agent.session.canStopRuntime?.bind(agent.session),
        closeIfEligible: async (revalidate) => {
          if (!agent.persistence?.sessionId) return false;
          // Block prompt admission before entering the close lane. A skipped close also
          // releases this barrier, so the waiting prompt keeps the existing runtime.
          this.collectingRuntimes.add(agent.id);
          try {
            return Boolean(
              await this.runLifecycleMutation(agent.id, () =>
                this.closeAgentRuntime(agent.id, () => isEligible() && revalidate()),
              ),
            );
          } finally {
            this.collectingRuntimes.delete(agent.id);
          }
        },
      });
    }
    return candidates;
  }

  private runtimeHasNoPendingWork(agent: LiveManagedAgent): boolean {
    return (
      (agent.lifecycle === "idle" || agent.lifecycle === "error") &&
      !agent.internal &&
      agent.activeForegroundTurnId === null &&
      !this.runs.hasRun(agent.id) &&
      !this.providerSwitchReservations.has(agent.id) &&
      !agent.pendingTurnClaim &&
      agent.pendingPermissions.size === 0 &&
      agent.inFlightPermissionResponses.size === 0 &&
      (this.collectingRuntimes.has(agent.id) || !this.lifecycleMutationTails.has(agent.id)) &&
      !this.foregroundMutationTails.has(agent.id) &&
      !this.replacementMutationTails.has(agent.id) &&
      !this.sessionEventTails.has(agent.id) &&
      !this.runningProviderSubagents.has(agent.id)
    );
  }

  closeAgent(agentId: string, options?: { caller?: DaemonCaller }): Promise<void> {
    const existing = this.inFlightAgentCloses.get(agentId);
    if (existing) {
      return existing;
    }

    const close = this.runLifecycleMutation(agentId, async () => {
      // A preceding reload or archive may already have closed the durable agent.
      if (this.agents.has(agentId)) {
        await this.closeAgentRuntime(agentId, undefined, { caller: options?.caller });
      }
    });
    this.inFlightAgentCloses.set(agentId, close);
    const clearClose = () => {
      if (this.inFlightAgentCloses.get(agentId) === close) {
        this.inFlightAgentCloses.delete(agentId);
      }
    };
    void close.then(clearClose, clearClose);
    return close;
  }

  private async closeAgentRuntime(
    agentId: string,
    canClose?: () => boolean,
    options?: { emitState?: boolean; caller?: DaemonCaller },
  ): Promise<ManagedAgentClosed | null> {
    const agent = this.requireAgent(agentId);
    this.logger.trace(
      {
        agentId,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId: agent.activeForegroundTurnId ?? undefined,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
        pendingPermissions: agent.pendingPermissions.size,
      },
      "agent.manager.close.start",
    );
    let persistError: unknown;
    const closedAgent = await this.shutdownAgentRuntimeUnlocked(agentId, {
      canClose,
      beforeRelease: async (closed) => {
        try {
          await this.persistSnapshot(closed);
        } catch (error) {
          persistError = error;
        }
      },
    });
    if (!closedAgent) return null;
    this.emitClosedAgent(closedAgent, {
      emitState: persistError !== undefined ? true : options?.emitState,
      caller: options?.caller,
    });
    this.logger.trace(
      {
        agentId,
        provider: closedAgent.provider,
        sessionId: closedAgent.persistence?.sessionId ?? undefined,
      },
      "agent.manager.close.complete",
    );

    if (persistError !== undefined) {
      throw persistError;
    }
    return closedAgent;
  }

  private async shutdownAgentRuntimeUnlocked(
    agentId: string,
    options?: {
      canClose?: () => boolean;
      beforeRelease?: (closedAgent: ManagedAgentClosed) => Promise<void>;
    },
  ): Promise<ManagedAgentClosed | null> {
    const agent = this.requireAgent(agentId);
    await this.drainSessionEvents(agentId);
    if (options?.canClose && !options.canClose()) return null;
    this.runtimeClosingSessions.add(agent.session);
    // Retain ownership until shutdown succeeds. A failed close may still own a
    // native writer, so publishing a resumable closed snapshot would orphan it.
    try {
      await agent.session.close();
    } catch (error) {
      this.runtimeClosingSessions.delete(agent.session);
      throw error;
    }
    await this.drainSessionEvents(agentId);
    await this.cancelRunningProviderSubagents(agentId);
    // close() drops the session's subscribers before the provider could report an empty list.
    this.clearProviderBackgroundWork(agentId);
    const closedAgent = await this.prepareAgentForClosure(agent, "agent closed");
    try {
      await options?.beforeRelease?.(closedAgent);
    } finally {
      this.detachPluginTools(agentId);
      this.mcpTokenRegistry.revoke(agentId);
    }
    return closedAgent;
  }

  /**
   * Closing a runtime stops the children it reported running. A child it never reported keeps its
   * last reported status: nothing this daemon observed says how it ended.
   */
  private async cancelRunningProviderSubagents(parentAgentId: string): Promise<void> {
    const running = this.runningProviderSubagents.get(parentAgentId);
    this.runningProviderSubagents.delete(parentAgentId);
    if (!running?.size) return;
    for (const subagent of await this.providerSubagents.list(parentAgentId, {
      ids: running,
    })) {
      const event = await this.providerSubagents.apply(parentAgentId, subagent.provider, {
        type: "upsert",
        id: subagent.id,
        status: "canceled",
      });
      if (event) this.publishProviderSubagent(event);
    }
  }

  /** Captures whether an agent currently has active work before archive/delete tears it down. */
  private capturePreClosureActiveState(agentId: string): PreClosureActiveState {
    const hasOwnNonQueueWork =
      this.hasInFlightRun(agentId) ||
      this.getAgentWaitingOn(agentId) > 0 ||
      this.hasPendingActivity(agentId);
    const pendingSources = this.archivedQueueBoundary?.pendingSources?.(agentId) ?? [];
    const pendingIdCount = this.archivedQueueBoundary?.pendingIds(agentId).length ?? 0;
    const hasAnyQueue = pendingSources.length > 0 || pendingIdCount > 0;
    const queuedMessageSenders = new Set<string>();
    for (const source of pendingSources) {
      if (source?.kind === "agent-message") {
        queuedMessageSenders.add(source.agentId);
      }
    }
    return {
      wasActive: hasOwnNonQueueWork || hasAnyQueue,
      hasQueuedMessageFrom: (subscriberAgentId: string) =>
        queuedMessageSenders.has(subscriberAgentId),
    };
  }

  /**
   * The first step of an archive. State is read before the queued resume is dropped, since that
   * resume is unfinished work. An outer archive step passes the result down instead.
   */
  private async captureAndStopPendingResume(agentId: string): Promise<PreClosureActiveState> {
    const preClosure = this.capturePreClosureActiveState(agentId);
    await this.stopPendingResume(agentId);
    return preClosure;
  }

  async archiveAgent(
    agentId: string,
    archivedAt?: string,
    options?: { actorAgentId?: string; caller?: DaemonCaller },
  ): Promise<{ archivedAt: string }> {
    return this.runAgentArchive(agentId, archivedAt, () =>
      this.archiveAgentUnlocked(agentId, archivedAt, options),
    );
  }

  /**
   * Captures activity before dropping a pending resume, blocks new subscriptions while teardown
   * runs, and always releases that guard. Shared by client archive and delete.
   */
  private async withTeardownGuard<T>(
    agentId: string,
    teardown: (preClosure: PreClosureActiveState) => Promise<T>,
  ): Promise<T> {
    const preClosure = this.capturePreClosureActiveState(agentId);
    const releaseGuard = this.awaitedAgents?.beginAgentArchive?.(agentId);
    try {
      // First, so the resume cannot start while teardown waits.
      await this.stopPendingResume(agentId);
      return await teardown(preClosure);
    } finally {
      releaseGuard?.();
    }
  }

  async archiveAgentForClient(
    agentId: string,
    options?: { actorAgentId?: string; caller?: DaemonCaller },
  ): Promise<{ archivedAt: string }> {
    return this.runAgentArchive(agentId, undefined, () =>
      this.withTeardownGuard(agentId, async (preClosure) => {
        if (this.getAgent(agentId)) {
          if (this.hasInFlightRun(agentId)) await this.cancelAgentRun(agentId);
          await this.clearAgentAttentionUnlocked(agentId).catch(() => undefined);
        }
        return await this.archiveAgentUnlocked(agentId, undefined, {
          ...options,
          preClosure,
        });
      }),
    );
  }

  private async runAgentArchive(
    agentId: string,
    requestedArchivedAt: string | undefined,
    archive: () => Promise<{ archivedAt: string }>,
  ): Promise<{ archivedAt: string }> {
    const current = this.lifecycleMutationTails.get(agentId)?.archive;
    if (current && current.requestedArchivedAt === requestedArchivedAt) return current.result;

    // Only consecutive archives share a result. The timestamp is visible before
    // the child cascade finishes, so duplicates must also wait for that outcome.
    const { result, tail } = this.enqueueLifecycleMutation(agentId, archive);
    tail.archive = { requestedArchivedAt, result };
    return result;
  }

  private async archiveAgentUnlocked(
    agentId: string,
    requestedArchivedAt?: string,
    options?: {
      actorAgentId?: string;
      caller?: DaemonCaller;
      preClosure?: PreClosureActiveState;
    },
  ): Promise<{ archivedAt: string }> {
    const preClosure = options?.preClosure ?? (await this.captureAndStopPendingResume(agentId));
    const agent = this.agents.get(agentId);
    if (!agent) {
      return this.archiveUnloadedAgentUnlocked(agentId, requestedArchivedAt, {
        actorAgentId: options?.actorAgentId,
        caller: options?.caller,
        preClosure,
      });
    }
    if (agent.internal) {
      // Nothing about an internal agent is on disk, and archiving must not put
      // it there. Its final snapshot is kept in memory for a while (see
      // getRetiredInternalAgent); the runtime is closed and the committed
      // timeline dropped, so `getAgent` returns null from here on.
      const archivedAt = requestedArchivedAt ?? new Date().toISOString();
      const lastMessage = await this.getLastAssistantMessage(agentId);
      const record = buildArchivedAgentRecord(
        toStoredAgentRecord(agent, { title: agent.config.title ?? null, internal: true }),
        { archivedAt, updatedAt: archivedAt },
      );
      await this.closeAgentRuntime(agentId, undefined, { caller: options?.caller });
      await this.deleteAgentState(agentId);
      this.retireInternalAgent({ record, lastMessage });
      await this.cascadeArchiveChildren(record, options?.caller);
      return { archivedAt };
    }
    if (!this.registry) {
      throw new Error("Agent storage is not configured");
    }

    await this.registry.applySnapshot(agent, {
      internal: agent.internal,
    });
    const stored = await this.registry.get(agentId);
    if (!stored) {
      throw new Error(`Agent ${agentId} not found in storage after snapshot`);
    }

    const archivedRecord = await this.markRecordArchived(stored, requestedArchivedAt, {
      actorAgentId: options?.actorAgentId,
      caller: options?.caller,
      preClosure,
    });
    const { archivedAt } = archivedRecord;
    agent.updatedAt = new Date(archivedRecord.updatedAt);
    await this.closeAgentRuntime(agentId, undefined, { caller: options?.caller });
    await this.archiveNativeSessions(stored);
    // The history and provider children stay: an archived chat reads them without its provider.
    this.paseoToolPolicies.delete(agentId);

    await this.cascadeArchiveChildren(archivedRecord, options?.caller);
    this.runs.discardAgentHistory(agentId);

    return { archivedAt };
  }

  private async archiveUnloadedAgentUnlocked(
    agentId: string,
    requestedArchivedAt: string | undefined,
    options: {
      actorAgentId?: string;
      caller?: DaemonCaller;
      preClosure: PreClosureActiveState;
    },
  ): Promise<{ archivedAt: string }> {
    // A concurrent archive or runtime close may have retired or unloaded the live entry
    // while this call waited behind it in the agent's lifecycle lane.
    const retiredInternal = this.getRetiredInternalAgent(agentId);
    if (retiredInternal) {
      return { archivedAt: retiredInternal.record.archivedAt };
    }
    if (this.registry) {
      const stored = await this.registry.get(agentId);
      if (stored) {
        if (stored.archivedAt) {
          return { archivedAt: stored.archivedAt };
        }
        const archived = await this.archiveSnapshotUnlocked(
          agentId,
          requestedArchivedAt ?? new Date().toISOString(),
          options,
        );
        if (!archived.archivedAt) {
          throw new Error(`Agent missing archivedAt after archive: ${agentId}`);
        }
        return { archivedAt: archived.archivedAt };
      }
    }
    validateAgentId(agentId, "archiveAgent");
    throw new Error(`Unknown agent '${agentId}'`);
  }

  // Children created via the MCP `create_agent` tool carry the parent-agent-id
  // label pointing back at the caller. Archiving the parent cascades to those
  // children so subagent fleets don't outlive their orchestrator. Detached
  // handoff agents omit this label, so they stand outside the cascade.
  private async cascadeArchiveChildren(
    parent: Pick<ArchivedStoredAgentRecord, "id" | "workspaceId" | "archivedAt">,
    caller?: DaemonCaller,
  ): Promise<void> {
    const registry = this.registry;
    if (!registry) {
      return;
    }
    const childOptions = caller ? { caller } : undefined;
    const parentAgentId = parent.id;
    const records = await registry.listActive();
    for (const record of records) {
      if (record.archivedAt) {
        continue;
      }
      if (record.labels?.[PARENT_AGENT_ID_LABEL] !== parentAgentId) {
        continue;
      }
      const child = await registry.get(record.id);
      if (!child || child.archivedAt || child.labels?.[PARENT_AGENT_ID_LABEL] !== parentAgentId) {
        continue;
      }
      await this.runLifecycleMutation(child.id, async () => {
        const currentChild = await registry.get(child.id);
        if (
          !currentChild ||
          currentChild.archivedAt ||
          currentChild.labels?.[PARENT_AGENT_ID_LABEL] !== parentAgentId
        ) {
          return;
        }
        if (shouldDetachFromArchivedParent(parent, currentChild)) {
          const detached = await this.detachAgentUnlocked(currentChild.id);
          if (!detached.live) {
            this.dispatchStoredAgentUpdated(detached.record);
          }
        } else if (this.agents.has(currentChild.id)) {
          await this.archiveAgentUnlocked(currentChild.id, parent.archivedAt, childOptions);
        } else {
          await this.archiveSnapshotUnlocked(currentChild.id, parent.archivedAt, childOptions);
        }
      });
    }
    // Internal children never reach storage, so the scan above cannot see them.
    // They have no tab to keep open and no listing to detach into, so they
    // always archive with the parent.
    for (const child of Array.from(this.agents.values())) {
      if (!child.internal || getParentAgentIdFromLabels(child.labels) !== parentAgentId) {
        continue;
      }
      await this.runLifecycleMutation(child.id, async () => {
        const current = this.agents.get(child.id);
        if (!current || getParentAgentIdFromLabels(current.labels) !== parentAgentId) {
          return;
        }
        await this.archiveAgentUnlocked(current.id, parent.archivedAt, childOptions);
      });
    }
  }

  private async markRecordArchived(
    record: StoredAgentRecord,
    archivedAt = new Date().toISOString(),
    options?: {
      actorAgentId?: string;
      caller?: DaemonCaller;
      preClosure?: PreClosureActiveState;
    },
  ): Promise<ArchivedStoredAgentRecord> {
    const preClosure = options?.preClosure ?? this.capturePreClosureActiveState(record.id);
    const archivedRecord = await this.persistArchivedRecord(record, {
      archivedAt: record.archivedAt ?? archivedAt,
      updatedAt: archivedAt,
      caller: options?.caller,
    });

    if (this.agents.has(record.id)) {
      this.notifyAgentState(record.id);
    } else if (!archivedRecord.internal) {
      this.dispatchStoredAgentUpdated(archivedRecord);
    }

    await this.fireAgentArchived(record.id, {
      actorAgentId: options?.actorAgentId,
      title: archivedRecord.title,
      wasActive: preClosure.wasActive,
      hasQueuedMessageFrom: preClosure.hasQueuedMessageFrom,
    });

    return archivedRecord;
  }

  private async persistArchivedRecord(
    record: StoredAgentRecord,
    options: { archivedAt: string; updatedAt: string; caller?: DaemonCaller },
  ): Promise<ArchivedStoredAgentRecord> {
    const pendingIds = this.archivedQueueBoundary?.pendingIds(record.id);
    const archivedRecord = buildArchivedAgentRecord(record, {
      ...options,
      ...(pendingIds?.length ? { archivedQueueIds: pendingIds } : {}),
    });
    await this.requireRegistry().upsert(archivedRecord);
    if (!record.archivedAt && !record.internal) {
      this.pluginLifecycle?.emit(
        "agent.archive.after",
        {
          agent: describeHookAgent(archivedRecord),
          archivedAt: archivedRecord.archivedAt,
        },
        options.caller,
      );
    }
    return archivedRecord;
  }

  private async fireAgentArchived(agentId: string, context?: AgentArchivedContext): Promise<void> {
    const boundary = this.archivedQueueBoundary;
    if (boundary) {
      let cleared = false;
      let unclearedIds: readonly string[] = [];
      try {
        const result = await boundary.clearArchived(
          agentId,
          context?.actorAgentId || context?.title !== undefined
            ? {
                ...(context?.actorAgentId ? { actorAgentId: context.actorAgentId } : {}),
                ...(context?.title !== undefined ? { recipientTitle: context.title } : {}),
              }
            : undefined,
        );
        cleared = result.cleared;
        if (!result.cleared) unclearedIds = result.unclearedIds;
      } catch (error) {
        this.logger.warn({ err: error, agentId }, "Could not clear archived agent's queue");
      }
      if (this.registry) {
        try {
          if (cleared) {
            await this.registry.setArchivedQueueIds(agentId, undefined);
          } else if (unclearedIds.length) {
            await this.registry.setArchivedQueueIds(agentId, unclearedIds, { mode: "merge" });
          }
        } catch (error) {
          this.logger.warn({ err: error, agentId }, "Could not persist archived queue ids");
        }
      }
    }
    const callback = this.onAgentArchived;
    if (!callback) {
      return;
    }
    try {
      await callback(agentId, context);
    } catch (error) {
      this.logger.warn({ err: error, agentId }, "onAgentArchived callback failed");
    }
  }

  private dispatchStoredAgentUpdated(record: StoredAgentRecord): void {
    this.dispatch({ type: "stored_agent_updated", record });
  }

  // Mode, model, thinking and options change inside the agent's lifecycle lane, like every other
  // mutation of one agent. A provider session therefore never has two of `setMode`, `setModel`,
  // `setThinkingOption` and `applyOptions` in flight at once, and none of them overlaps an open,
  // reload or close; providers do no sequencing of their own.

  /**
   * Rejects a legacy settings mutation (no `expectedProvider`) that arrives while a provider
   * switch is in flight so edits for the departing provider cannot land on the target session.
   */
  private assertSettingsMutationAllowedDuringSwitch(
    agentId: string,
    options?: { expectedProvider?: AgentProvider },
  ): void {
    if (!options?.expectedProvider && this.hasActiveProviderSwitch(agentId)) {
      throw new Error(
        `Cannot update settings while agent ${agentId} is switching providers without specifying expectedProvider`,
      );
    }
  }

  async applyAgentConfig(
    agentId: string,
    patch: AgentConfigPatch,
    options?: ApplyAgentConfigOptions,
  ): Promise<AgentProviderNotice | null> {
    this.assertSettingsMutationAllowedDuringSwitch(agentId, options);
    if (patch.modeId !== undefined && patch.modeId !== null && patch.modeId.trim().length === 0) {
      throw new AgentModeUnavailableError("Mode ID cannot be empty");
    }
    return this.runLifecycleMutation(agentId, async () => {
      const target = await this.resolveConfigTargetUnlocked(agentId, options);
      const normalizedPatch = normalizeConfigPatch(patch);
      if (Object.keys(normalizedPatch).length === 0) {
        return null;
      }

      if (target.kind === "live") {
        return this.applyLiveAgentConfigUnlocked(agentId, normalizedPatch);
      }

      return this.applyAsleepAgentConfigUnlocked({
        agentId,
        target,
        patch: normalizedPatch,
      });
    });
  }

  private async resolveConfigTargetUnlocked(
    agentId: string,
    options?: ApplyAgentConfigOptions,
  ): Promise<
    | { kind: "live"; provider: AgentProvider }
    | { kind: "asleep"; hasResidentHistorySession: boolean; record: StoredAgentRecord }
  > {
    const pendingCancellation = this.pendingCancellations.get(agentId);
    if (pendingCancellation) {
      await this.waitWithTimeout({
        operation: pendingCancellation.then(
          () => undefined,
          () => undefined,
        ),
        timeoutMs: this.rescueTimeouts.interruptSessionMs,
      });
    }
    await this.reconcilePendingProviderSwitchUnlocked(agentId);

    const liveAgent = this.agents.get(agentId);
    const isHistorySession = liveAgent !== undefined && this.historySessions.has(liveAgent.session);
    const record = this.registry ? await this.registry.get(agentId) : null;
    if (record?.archivedAt) {
      throw new Error(`Agent is archived: ${agentId}`);
    }
    let target:
      | { kind: "live"; provider: AgentProvider }
      | { kind: "asleep"; hasResidentHistorySession: boolean; record: StoredAgentRecord };
    if (liveAgent && !isHistorySession) {
      target = { kind: "live", provider: liveAgent.provider };
    } else if (record) {
      target = { kind: "asleep", hasResidentHistorySession: isHistorySession, record };
    } else {
      throw new AgentNotFoundError(agentId);
    }
    const currentProvider = target.kind === "live" ? target.provider : target.record.provider;
    if (options?.expectedProvider && currentProvider !== options.expectedProvider) {
      throw new Error(
        `Cannot update settings for provider '${options.expectedProvider}' because agent ${agentId} is now using '${currentProvider}'`,
      );
    }
    return target;
  }

  private async applyLiveAgentConfigUnlocked(
    agentId: string,
    patch: AgentConfigPatch,
  ): Promise<AgentProviderNotice | null> {
    let notice: AgentProviderNotice | null = null;
    let mutated = false;
    let primaryError: unknown;
    let hasPrimaryError = false;
    const runStep = async (
      step: (agent: ActiveManagedAgent) => Promise<AgentProviderNotice | null | void>,
    ): Promise<void> => {
      const stepNotice = await this.withStaleSessionRetryUnlocked(agentId, async (agent) => {
        const result = (await step(agent)) ?? null;
        this.touchUpdatedAt(agent);
        // The awaited persistSnapshot below owns durability for the bundle.
        this.emitState(agent, { persist: "deferred" });
        mutated = true;
        return result;
      });
      notice ??= stepNotice;
    };
    try {
      // Order matches legacy bundle semantics: model -> mode -> thinking -> options.
      if (patch.modelId !== undefined) {
        const modelId = patch.modelId;
        await runStep((agent) => this.applyLiveModelStepUnlocked(agent, modelId));
      }
      if (patch.modeId !== undefined) {
        if (patch.modeId === null) {
          throw new Error("Cannot clear mode on a running session");
        }
        const modeId = patch.modeId;
        await runStep((agent) => this.applyLiveModeStepUnlocked(agent, modeId));
      }
      if (patch.thinkingOptionId !== undefined) {
        const thinkingOptionId = patch.thinkingOptionId;
        await runStep((agent) => this.applyLiveThinkingStepUnlocked(agent, thinkingOptionId));
      }
      if (patch.options) {
        const optionsPatch = patch.options;
        await runStep((agent) => this.applyLiveOptionsStepUnlocked(agent, optionsPatch));
      }
    } catch (error) {
      primaryError = error;
      hasPrimaryError = true;
    }
    if (mutated) {
      const settled = this.agents.get(agentId);
      if (settled) {
        try {
          await this.persistSnapshot(settled);
        } catch (persistError) {
          if (!hasPrimaryError) {
            throw persistError;
          }
          this.logger.error(
            { err: persistError, agentId },
            "Failed to persist agent snapshot after config error",
          );
        }
      }
    }
    if (hasPrimaryError) {
      throw primaryError;
    }
    return notice;
  }

  private async applyLiveModeStepUnlocked(
    agent: ActiveManagedAgent,
    modeId: string,
  ): Promise<AgentProviderNotice | null> {
    let notice: AgentProviderNotice | null;
    try {
      notice = (await agent.session.setMode(modeId)) ?? null;
    } catch (error) {
      if (isStaleProviderSessionError(error)) {
        throw error;
      }
      // The provider refused the mode. If the session has loaded its modes and does not list it, no retry can succeed.
      assertModeListed({ agent, modeId, cause: error });
      throw error;
    }
    await this.drainSessionEvents(agent.id);
    const currentMode = (await agent.session.getCurrentMode()) ?? modeId;
    agent.config.modeId = currentMode ?? undefined;
    agent.currentModeId = currentMode;
    if (agent.runtimeInfo) {
      agent.runtimeInfo = { ...agent.runtimeInfo, modeId: currentMode };
    }
    this.refreshSessionPersistence(agent);
    return notice;
  }

  private async applyLiveModelStepUnlocked(
    agent: ActiveManagedAgent,
    modelId: string | null,
  ): Promise<void> {
    const normalizedModelId = normalizeConfigIdentifier(modelId);
    const selection = await agent.session.setModel?.(normalizedModelId);
    await this.drainSessionEvents(agent.id);

    // A reset clears the preference even when the provider retains its active model.
    let effectiveModelId = normalizedModelId;
    if (normalizedModelId !== null && selection) effectiveModelId = selection.model;

    agent.config.model = effectiveModelId ?? undefined;
    if (agent.runtimeInfo) {
      agent.runtimeInfo = { ...agent.runtimeInfo, model: effectiveModelId };
    }
    this.refreshSessionPersistence(agent);
  }

  private async applyLiveThinkingStepUnlocked(
    agent: ActiveManagedAgent,
    thinkingOptionId: string | null,
  ): Promise<AgentProviderNotice | null> {
    const normalizedThinkingOptionId = normalizeThinkingOptionId(thinkingOptionId);
    let notice: AgentProviderNotice | null = null;
    if (agent.session.setThinkingOption) {
      notice = (await agent.session.setThinkingOption(normalizedThinkingOptionId)) ?? null;
    }
    await this.drainSessionEvents(agent.id);

    let effectiveThinkingOptionId = normalizedThinkingOptionId;
    const runtimeInfo = await agent.session.getRuntimeInfo();
    if (runtimeInfo.thinkingOptionId !== undefined) {
      effectiveThinkingOptionId = runtimeInfo.thinkingOptionId;
    }

    agent.config.thinkingOptionId = effectiveThinkingOptionId ?? undefined;
    if (agent.runtimeInfo) {
      agent.runtimeInfo = {
        ...agent.runtimeInfo,
        thinkingOptionId: effectiveThinkingOptionId,
      };
    }
    this.refreshSessionPersistence(agent);
    return notice;
  }

  private async applyLiveOptionsStepUnlocked(
    agent: ActiveManagedAgent,
    requested: ProviderOptionsPatch,
  ): Promise<void> {
    const patch = this.convertLegacyOptions(agent.provider, requested);
    let ended: ProviderOptionsPatch = {};
    let sent: ProviderOptionsPatch = {};
    if (Object.keys(patch).length > 0) {
      // A provider that cannot apply options to a running agent must not store them either.
      if (!agent.session.applyOptions) {
        throw new ProviderOptionsValidationError(
          agent.provider,
          Object.keys(patch).map((key) => ({
            path: [key],
            message: "cannot change on a running session; it applies when the agent is opened",
          })),
        );
      }
      const set = Object.fromEntries(Object.entries(patch).filter(([, value]) => value != null));
      const resolved = this.effectiveOptionsFor(agent.provider, set);
      sent = Object.fromEntries(Object.keys(patch).map((key) => [key, resolved[key] ?? null]));
      const modelBefore = agent.runtimeInfo?.model;
      ended = (await agent.session.applyOptions(sent)) ?? {};
      // Changes the provider made on its own while applying are older than its final answer.
      await this.drainSessionEvents(agent.id);
      await this.refreshRuntimeInfo(agent, { emit: false });
      // An option can choose the model too, as an fx connection does. Reopening the agent on
      // the earlier preference would send that model to the new connection.
      const modelAfter = agent.runtimeInfo?.model;
      if (agent.config.model && modelAfter && modelAfter !== modelBefore) {
        agent.config.model = modelAfter;
      }
    }
    this.storeOptionsPatch({ agent, patch: { ...patch, ...ended } });
    this.updateEffectiveOptions({ agent, sent, reported: ended });
  }

  private async applyAsleepAgentConfigUnlocked(input: {
    agentId: string;
    target: { hasResidentHistorySession: boolean; record: StoredAgentRecord };
    patch: AgentConfigPatch;
  }): Promise<null> {
    const { agentId, target, patch } = input;
    const registry = this.requireRegistry();
    let record = target.record;
    const optionsPatch = patch.options;
    // Validate incoming options before evicting a resident history-only session.
    const rawConverted = optionsPatch
      ? this.convertLegacyOptions(record.provider, optionsPatch)
      : undefined;
    const convertedOptions =
      rawConverted && Object.keys(rawConverted).length > 0 ? rawConverted : undefined;
    if (target.hasResidentHistorySession) {
      // Evict without persisting, emitting state, or firing `agent.close.after`.
      await this.shutdownAgentRuntimeUnlocked(agentId);
      const refreshed = await registry.get(agentId);
      if (!refreshed) {
        throw new AgentNotFoundError(agentId);
      }
      if (refreshed.archivedAt) {
        throw new Error(`Agent is archived: ${agentId}`);
      }
      record = refreshed;
    }
    const existingOptions = convertedOptions
      ? this.convertStoredOptions(record.provider, record.config?.providerOptions ?? undefined)
      : undefined;
    const nextRecord = applyConfigPatchToStoredRecord({
      record,
      patch: { ...patch, options: convertedOptions },
      existingOptions,
      updatedAt: this.nextStoredUpdatedAt(record),
    });
    await registry.upsert(nextRecord);
    if (!nextRecord.internal) {
      this.dispatchStoredAgentUpdated(nextRecord);
    }
    return null;
  }

  /** The config as the opened session left it: its own difference from the options it was given. */
  private withOpenedOptions(input: {
    config: AgentSessionConfig;
    session: AgentSession;
  }): AgentSessionConfig {
    const { config } = input;
    const opened = input.session.openOptionsPatch;
    if (!opened || Object.keys(opened).length === 0) return config;
    return {
      ...config,
      providerOptions: mergeOwnProviderOptions({ options: config.providerOptions, patch: opened }),
    };
  }

  private storeOptionsPatch(input: { agent: ManagedAgent; patch: ProviderOptionsPatch }): void {
    const { agent } = input;
    agent.config.providerOptions = mergeOwnProviderOptions({
      options: agent.config.providerOptions,
      patch: input.patch,
    });
  }

  /**
   * What the running session has: the options it opened with, moved only by what an apply sent
   * it (defaults merged in, `null` where a removal left nothing) and by what the provider reports
   * back. The agent's own stored options keep only the raw patch.
   */
  private updateEffectiveOptions(input: {
    agent: ManagedAgent;
    sent: ProviderOptionsPatch;
    reported: ProviderOptionsPatch;
  }): void {
    input.agent.effectiveOptions = applyProviderOptionsPatch({
      options: input.agent.effectiveOptions,
      patch: { ...input.sent, ...input.reported },
    });
  }

  /**
   * Defaults merge into what the session was given; what it reports it ended up with comes
   * after, so an option it dropped does not come back from a default.
   */
  private openedEffectiveOptions(input: {
    session: AgentSession;
    launchedOptions: ProviderOptions;
  }): ProviderOptions {
    return applyProviderOptionsPatch({
      options: input.launchedOptions,
      patch: input.session.openOptionsPatch ?? {},
    });
  }

  /** The options a client opens with: its own defaults merged under the agent's. */
  private launchOptionsFor(input: {
    client: AgentClient;
    own: ProviderOptions | undefined;
  }): ProviderOptions {
    return input.client.effectiveOptions?.(input.own) ?? input.own ?? {};
  }

  /**
   * What an agent of this provider runs with, given its own options: the defaults under them.
   * Stored records are read through here before they are reopened, so the legacy conversion
   * runs here too; a record converted on open passes through unchanged. A legacy value the
   * conversion cannot read stays as stored: this describes the record, and opening or changing
   * the agent is what rejects the value.
   */
  effectiveOptionsFor(provider: AgentProvider, own: ProviderOptions | undefined): ProviderOptions {
    const client = this.clients.get(provider);
    const converted = this.convertStoredOptions(provider, own);
    return client ? this.launchOptionsFor({ client, own: converted }) : (converted ?? {});
  }

  private resolveClientCapabilities(
    client: AgentClient,
    effectiveOptions: ProviderOptions,
  ): AgentCapabilityFlags {
    return client.resolveCapabilities?.(effectiveOptions) ?? client.capabilities;
  }

  /** Resolves provider capabilities for a stored/asleep agent using already-resolved options. */
  resolveCapabilitiesFor(
    provider: AgentProvider,
    effectiveOptions: ProviderOptions,
  ): AgentCapabilityFlags | null {
    const client = this.clients.get(provider);
    if (!client) {
      return null;
    }
    return { ...this.resolveClientCapabilities(client, effectiveOptions) };
  }

  private convertStoredOptions(
    provider: AgentProvider,
    own: ProviderOptions | undefined,
  ): ProviderOptions | undefined {
    try {
      return this.convertLegacyOptions(provider, own);
    } catch (error) {
      if (error instanceof MalformedLegacyOptionError) return own;
      throw error;
    }
  }

  async setTitle(agentId: string, title: string): Promise<void> {
    await this.writeLiveTitle(this.requireAgent(agentId), title.trim());
  }

  private async writeLiveTitle(
    agent: ManagedAgent,
    title: string,
    labels?: Record<string, string>,
  ): Promise<void> {
    if (!title) return;
    if (
      this.agentsAwaitingInitialSnapshotPersist.has(agent.id) &&
      this.registry &&
      (await this.registry.get(agent.id)) === null
    ) {
      return;
    }
    if (labels) {
      await this.persistAndEmitState(agent, {
        title,
        pendingFields: { labels: applyRecordPatch(agent.labels, labels) },
      });
      return;
    }
    this.touchUpdatedAt(agent);
    await this.persistAndEmitState(agent, { title });
  }

  async setLabels(agentId: string, labels: Record<string, string>): Promise<void> {
    await this.runLifecycleMutation(agentId, async () => {
      const agent = this.requireAgent(agentId);
      await this.writeLabels(agent.id, labels);
    });
  }

  /** Applies a plugin-metadata patch (null removes a key) and returns the stored result. */
  async setMetadata(
    agentId: string,
    patch: Record<string, JsonValue | null>,
  ): Promise<AgentMetadata> {
    return this.runLifecycleMutation(agentId, async () => {
      const liveAgent = this.agents.get(agentId);
      if (liveAgent) {
        await this.persistAndEmitState(liveAgent, {
          pendingFields: { metadata: applyRecordPatch<JsonValue>(liveAgent.metadata, patch) },
        });
        return liveAgent.metadata;
      }
      const record = await this.writeStoredMetadata(agentId, { metadata: patch });
      if (!record.internal) this.dispatchStoredAgentUpdated(record);
      return record.metadata;
    });
  }

  private async writeLabels(agentId: string, patch: AgentLabelPatch): Promise<WriteLabelsResult> {
    const liveAgent = this.agents.get(agentId);
    if (liveAgent) {
      await this.persistAndEmitState(liveAgent, {
        pendingFields: { labels: applyRecordPatch(liveAgent.labels, patch) },
      });
      const record = this.registry ? await this.registry.get(agentId) : null;
      return { record, live: true };
    }

    const nextRecord = await this.writeStoredMetadata(agentId, { labels: patch });
    return { record: nextRecord, live: false };
  }

  private async writeStoredMetadata(
    agentId: string,
    patch: AgentMetadataPatch,
  ): Promise<StoredAgentRecord> {
    const registry = this.requireRegistry();
    const record = await registry.get(agentId);
    if (!record) {
      throw new Error(`Agent not found: ${agentId}`);
    }

    const nextRecord = {
      ...record,
      ...(patch.title ? { title: patch.title } : {}),
      ...(patch.labels ? { labels: applyRecordPatch(record.labels, patch.labels) } : {}),
      ...(patch.metadata ? { metadata: applyRecordPatch(record.metadata, patch.metadata) } : {}),
      updatedAt: this.nextStoredUpdatedAt(record),
    };
    await registry.upsert(nextRecord);
    return nextRecord;
  }

  async detachAgent(agentId: string): Promise<{
    record: StoredAgentRecord;
    live: boolean;
    previousParentAgentId: string | null;
  }> {
    return this.runLifecycleMutation(agentId, () => this.detachAgentUnlocked(agentId));
  }

  private async detachAgentUnlocked(agentId: string): Promise<{
    record: StoredAgentRecord;
    live: boolean;
    previousParentAgentId: string | null;
  }> {
    const registry = this.requireRegistry();
    const liveAgent = this.agents.get(agentId);
    if (liveAgent) {
      const previousParentAgentId = getParentAgentIdFromLabels(liveAgent.labels);
      const hasParentServer = Boolean(liveAgent.labels[PARENT_SERVER_ID_LABEL]);
      if (!previousParentAgentId && !hasParentServer) {
        await this.persistSnapshot(liveAgent);
        const record = await registry.get(agentId);
        if (!record) {
          throw new Error(`Agent not found in storage after detach: ${agentId}`);
        }
        return { record, live: true, previousParentAgentId: null };
      }

      const { record } = await this.writeLabels(agentId, detachedAgentLabelPatch(liveAgent.labels));
      if (!record) {
        throw new Error(`Agent not found in storage after detach: ${agentId}`);
      }
      await this.fireAgentDetached(agentId);
      return { record, live: true, previousParentAgentId };
    }

    const record = await registry.get(agentId);
    if (!record) {
      throw new Error(`Agent not found: ${agentId}`);
    }
    const previousParentAgentId = getParentAgentIdFromLabels(record.labels);
    const hasParentServer = Boolean(record.labels?.[PARENT_SERVER_ID_LABEL]);
    if (!previousParentAgentId && !hasParentServer) {
      return { record, live: false, previousParentAgentId: null };
    }

    const result = await this.writeLabels(agentId, detachedAgentLabelPatch(record.labels));
    if (!result.record) {
      throw new Error(`Agent not found in storage after detach: ${agentId}`);
    }
    await this.fireAgentDetached(agentId);
    return { record: result.record, live: false, previousParentAgentId };
  }

  private async fireAgentDetached(agentId: string): Promise<void> {
    if (!this.onAgentDetached) return;
    try {
      await this.onAgentDetached(agentId);
    } catch (error) {
      this.logger.warn({ err: error, agentId }, "onAgentDetached callback failed");
    }
  }

  notifyAgentState(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (!agent || agent.internal) {
      return;
    }
    this.touchUpdatedAt(agent);
    this.emitState(agent);
  }

  async clearAgentAttention(agentId: string): Promise<void> {
    return this.runLifecycleMutation(agentId, () => this.clearAgentAttentionUnlocked(agentId));
  }

  private async clearAgentAttentionUnlocked(agentId: string): Promise<void> {
    const agent = this.agents.get(agentId);
    if (agent) {
      if (agent.attention.requiresAttention) {
        if ((await this.registry?.get(agentId))?.archivedAt) {
          return;
        }
        agent.attention = { requiresAttention: false };
        await this.persistAndEmitState(agent);
      }
      return;
    }

    const registry = this.requireRegistry();
    const record = await registry.get(agentId);
    if (!record || record.internal || record.archivedAt || record.requiresAttention !== true) {
      return;
    }
    const nextRecord: StoredAgentRecord = {
      ...record,
      updatedAt: this.nextStoredUpdatedAt(record),
      requiresAttention: false,
      attentionReason: null,
      attentionTimestamp: null,
    };
    await registry.upsert(nextRecord);
    this.dispatchStoredAgentUpdated(nextRecord);
  }

  async markAgentUnread(agentId: string): Promise<void> {
    const liveAgent = this.agents.get(agentId);
    if (liveAgent) {
      const attentionReason = unreadAttentionReason(liveAgent.lifecycle);
      const hasPendingPermissions = liveAgent.pendingPermissions.size > 0;
      const canMarkUnread =
        attentionReason && !liveAgent.attention.requiresAttention && !hasPendingPermissions;
      if (!canMarkUnread) {
        throw new Error(`Agent is no longer settled and read: ${agentId}`);
      }
      liveAgent.attention = {
        requiresAttention: true,
        attentionReason,
        attentionTimestamp: new Date(),
      };
      await this.persistAndEmitState(liveAgent);
      return;
    }

    const registry = this.requireRegistry();
    const record = await registry.get(agentId);
    const attentionReason = record?.lastStatus ? unreadAttentionReason(record.lastStatus) : null;
    const canMarkUnread =
      record && !record.internal && !record.archivedAt && !record.requiresAttention;
    if (!canMarkUnread || !attentionReason) {
      throw new Error(`Agent is no longer settled and read: ${agentId}`);
    }
    const updatedAt = this.nextStoredUpdatedAt(record);
    const nextRecord: StoredAgentRecord = {
      ...record,
      updatedAt,
      requiresAttention: true,
      attentionReason,
      attentionTimestamp: updatedAt,
    };
    await registry.upsert(nextRecord);
    this.dispatchStoredAgentUpdated(nextRecord);
  }

  async archiveSnapshot(
    agentId: string,
    archivedAt: string,
    options?: { actorAgentId?: string },
  ): Promise<StoredAgentRecord> {
    return this.runLifecycleMutation(agentId, () =>
      this.archiveSnapshotUnlocked(agentId, archivedAt, options),
    );
  }

  private async archiveSnapshotUnlocked(
    agentId: string,
    archivedAt: string,
    options?: {
      actorAgentId?: string;
      caller?: DaemonCaller;
      preClosure?: PreClosureActiveState;
    },
  ): Promise<StoredAgentRecord> {
    const preClosure = options?.preClosure ?? (await this.captureAndStopPendingResume(agentId));
    const registry = this.requireRegistry();
    // A stored-only archive can have waited behind a persisted resume. Reuse the
    // live archive transition so its newly acquired runtime is closed as well.
    if (this.agents.has(agentId)) {
      await this.archiveAgentUnlocked(agentId, archivedAt, { ...options, preClosure });
      const archivedRecord = await registry.get(agentId);
      if (!archivedRecord) throw new Error(`Agent not found: ${agentId}`);
      return archivedRecord;
    }

    const record = await registry.get(agentId);
    if (!record) {
      throw new Error(`Agent not found: ${agentId}`);
    }

    // Archiving is the agent's latest change, as markRecordArchived records it for a loaded agent.
    const nextRecord = await this.persistArchivedRecord(record, {
      archivedAt,
      updatedAt: archivedAt,
      caller: options?.caller,
    });

    await this.archiveNativeSessions(record);

    this.paseoToolPolicies.delete(agentId);
    this.detachPluginTools(agentId);
    this.mcpTokenRegistry.revoke(agentId);
    if (!nextRecord.internal) this.dispatchStoredAgentUpdated(nextRecord);

    await this.fireAgentArchived(agentId, {
      actorAgentId: options?.actorAgentId,
      title: nextRecord.title,
      wasActive: preClosure.wasActive,
      hasQueuedMessageFrom: preClosure.hasQueuedMessageFrom,
    });
    await this.cascadeArchiveChildren(nextRecord, options?.caller);

    return nextRecord;
  }

  async unarchiveSnapshot(
    agentId: string,
    updates?: { workspaceId?: string; labels?: AgentLabelPatch },
  ): Promise<boolean> {
    return this.runLifecycleMutation(agentId, () =>
      this.unarchiveSnapshotUnlocked(agentId, updates),
    );
  }

  private async unarchiveSnapshotUnlocked(
    agentId: string,
    updates?: { workspaceId?: string; labels?: AgentLabelPatch },
  ): Promise<boolean> {
    const registry = this.requireRegistry();
    const record = await registry.get(agentId);
    if (!record || !record.archivedAt) {
      return false;
    }

    const reservation = this.createProviderSessionReservation(agentId);
    let closedAgent: ManagedAgentClosed | null = null;
    let nextRecord: StoredAgentRecord;
    try {
      await reservation.reserve([record.persistence, ...(record.previousSessions ?? [])]);

      // Close and native restore share the lifecycle lane with persisted resume.
      // No new history or interactive runtime can acquire the writer between them.
      // Defer state emission across the close so closing an archived history runtime
      // does not broadcast a spurious archived removal before the unarchived snapshot lands.
      if (this.agents.has(agentId)) {
        closedAgent = await this.closeAgentRuntime(agentId, undefined, { emitState: false });
      }
      reservation.assertStoresUnchanged();
      nextRecord = await this.restoreNativeSessions(
        record,
        () =>
          reservation.settle({
            activate: async () => {
              const restored = {
                ...record,
                ...(updates?.workspaceId ? { workspaceId: updates.workspaceId } : {}),
                ...(updates?.labels
                  ? { labels: applyRecordPatch(record.labels, updates.labels) }
                  : {}),
                archivedAt: null,
                updatedAt: new Date().toISOString(),
              };
              await registry.upsert(restored);
              return restored;
            },
          }),
        () => reservation.settle({ activate: () => undefined }),
      );
    } catch (error) {
      if (closedAgent) {
        this.emitState(closedAgent, { persist: "changes" });
      }
      throw error;
    } finally {
      reservation.release();
    }

    if (this.getAgent(agentId)) {
      this.notifyAgentState(agentId);
    } else if (!nextRecord.internal) {
      // Same publication archiveSnapshot makes, so a stored-only agent reappears for every client.
      this.dispatchStoredAgentUpdated(nextRecord);
    }
    return true;
  }

  async unarchiveSnapshotByHandle(handle: AgentPersistenceHandle): Promise<void> {
    const registry = this.requireRegistry();
    // Restoring an archived provider session is an explicit recovery operation.
    const records = await registry.listByProviderSession(handle.provider, handle.sessionId);
    // That also matches native handles; only the session id restores an agent here.
    const matched = records.find((record) => record.persistence?.sessionId === handle.sessionId);
    if (!matched) {
      return;
    }

    await this.unarchiveSnapshot(matched.id);
  }

  /**
   * Replaces the prompt and tool policy kept for a closed agent, so its next open starts from them.
   * A reload that fails after closing the old session leaves the agent closed with the config it had
   * before the reload. A live agent is left alone: its config is the one its session runs with.
   */
  async rewriteClosedAgentConfig(options: {
    agentId: string;
    config: Pick<AgentSessionConfig, "systemPrompt" | "toolPolicy">;
  }): Promise<void> {
    const { agentId, config } = options;
    await this.runLifecycleMutation(agentId, async () => {
      if (this.agents.has(agentId)) return;
      const registry = this.requireRegistry();
      const record = await registry.get(agentId);
      if (!record) return;
      const { systemPrompt: _systemPrompt, toolPolicy: _toolPolicy, ...rest } = record.config ?? {};
      await registry.upsert({
        ...record,
        config: {
          ...rest,
          ...(config.systemPrompt ? { systemPrompt: config.systemPrompt } : {}),
          ...(config.toolPolicy ? { toolPolicy: structuredClone(config.toolPolicy) } : {}),
        },
      });
    });
  }

  async updateAgentMetadata(
    agentId: string,
    updates: {
      title?: string;
      labels?: Record<string, string>;
    },
  ): Promise<void> {
    await this.runLifecycleMutation(agentId, () =>
      this.updateAgentMetadataUnlocked(agentId, updates),
    );
  }

  private async updateAgentMetadataUnlocked(
    agentId: string,
    updates: {
      title?: string;
      labels?: Record<string, string>;
    },
  ): Promise<void> {
    const liveAgent = this.agents.get(agentId);
    if (liveAgent) {
      const title = updates.title?.trim();
      if (title) {
        await this.writeLiveTitle(liveAgent, title, updates.labels);
      } else if (updates.labels) {
        await this.writeLabels(agentId, updates.labels);
      }
      return;
    }

    const record = await this.writeStoredMetadata(agentId, updates);
    if (!record.internal) this.dispatchStoredAgentUpdated(record);
  }

  private async runLifecycleMutation<T>(agentId: string, mutation: () => Promise<T>): Promise<T> {
    return this.enqueueLifecycleMutation(agentId, mutation).result;
  }

  private enqueueLifecycleMutation<T>(
    agentId: string,
    mutation: () => Promise<T>,
  ): { result: Promise<T>; tail: LifecycleMutationTail } {
    // Parent cascade classifies a child inside the same lane used by open-tab
    // label writes, so a received ownership update cannot be overtaken.
    const previous = this.lifecycleMutationTails.get(agentId)?.settled ?? Promise.resolve();
    const result = previous.then(mutation);
    const tail: LifecycleMutationTail = {
      settled: result.then(
        () => undefined,
        () => undefined,
      ),
    };
    this.lifecycleMutationTails.set(agentId, tail);
    void tail.settled.finally(() => {
      if (this.lifecycleMutationTails.get(agentId) === tail) {
        this.lifecycleMutationTails.delete(agentId);
      }
    });
    return { result, tail };
  }

  async runAgent(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentPromptSubmissionOptions,
  ): Promise<AgentRunResult> {
    try {
      return await this.runAgentOnce(agentId, prompt, options);
    } catch (error) {
      if (!isStaleProviderSessionError(error)) {
        throw error;
      }
      this.logger.info(
        { agentId, err: error },
        "Provider session went stale during runAgent; reopening from persistence",
      );
      await this.reloadAgentSession(agentId);
      return await this.runAgentOnce(agentId, prompt, options);
    }
  }

  private async runAgentOnce(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentPromptSubmissionOptions,
  ): Promise<AgentRunResult> {
    const events = this.streamAgent(agentId, prompt, options);
    const timeline: AgentTimelineItem[] = [];
    let finalText = "";
    let usage: AgentUsage | undefined;
    let canceled = false;

    for await (const event of events) {
      if (event.type === "timeline") {
        timeline.push(event.item);
      } else if (event.type === "turn_completed") {
        usage = event.usage;
      } else if (event.type === "turn_failed") {
        throw new Error(this.formatTurnFailedMessage(event));
      } else if (event.type === "turn_canceled") {
        canceled = true;
      }
    }

    finalText = this.getLastAssistantMessageFromTimeline(timeline) ?? "";

    const agent = this.requireAgent(agentId);
    const sessionId = agent.persistence?.sessionId;
    if (!sessionId) {
      throw new Error(`Agent ${agentId} has no persistence.sessionId after run completed`);
    }
    return {
      sessionId,
      finalText,
      usage,
      timeline,
      canceled,
    };
  }

  /**
   * Try to run a prompt out-of-band — i.e. without allocating a foreground turn
   * and without canceling any active turn. Returns true when the session
   * accepted the prompt as a side-effect command (e.g. /goal pause). Events
   * emitted by the handler flow through dispatchStream so they persist and
   * broadcast like normal timeline events.
   */
  async tryRunOutOfBand(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentPromptSubmissionOptions,
    onAccepted?: () => boolean | void | Promise<boolean | void>,
  ): Promise<boolean> {
    // Providers parse slash commands from the raw text, so a command another agent sent
    // must reach them without its sender envelope.
    const agentMessage = typeof prompt === "string" ? parseAgentMessage(prompt) : null;
    const rawPrompt = agentMessage?.source ? agentMessage.text : prompt;
    if (!this.hasInteractiveSession(agentId) && !isCommand(rawPrompt)) {
      return false;
    }
    const agent = await this.findOutOfBandRecipient(agentId);
    if (!agent) return false;
    const handler = agent.session.tryHandleOutOfBand?.(rawPrompt);
    if (!handler) {
      return false;
    }
    if (onAccepted) {
      const admitted = await onAccepted();
      if (admitted === false) {
        return false;
      }
    }
    this.touchUpdatedAt(agent);
    if (options?.clientMessageId) {
      await this.recordSubmittedPrompt(agent, prompt, options.clientMessageId, "accepted", {
        uploadedImages: options.uploadedImages,
        uploadedImagesByMessageId: options.uploadedImagesByMessageId,
        authorsByMessageId: options.authorsByMessageId,
      });
      this.emitState(agent);
    }
    const scope: TimelineScope = { agentId: agent.id };
    const dispatch = (event: AgentStreamEvent): void => {
      // Persist timeline items so they show up in fetchAgentTimeline; broadcast
      // for live subscribers. Other event types are broadcast only, after the
      // timeline items emitted before them.
      if (event.type === "timeline") {
        this.touchUpdatedAt(agent);
        const write = this.timeline
          .ingest(
            scope,
            { item: event.item, provider: event.provider },
            { publish: (commit) => this.publishTimelineEvent(agent.id, event, commit) },
          )
          .then((result) => this.reportUnpublished(agent.id, result));
        this.trackTimelineWrite(agent.id, write);
        return;
      }
      const timestamp = new Date().toISOString();
      const publish = (async () => {
        await this.timeline.settled(scope);
        this.dispatchStream(agent.id, event, { timestamp });
      })();
      this.trackTimelineWrite(agent.id, publish);
    };
    void this.runForegroundMutation(agentId, async () => {
      try {
        await handler.run({ emit: dispatch });
      } catch (error) {
        const text = error instanceof Error ? error.message : "Out-of-band command failed";
        dispatch({
          type: "timeline",
          provider: agent.provider,
          item: { type: "assistant_message", text: `[Error] ${text}` },
        });
      }
      if (agentMessage?.source && handler.settlesOnReturn) {
        await this.timeline.settled(scope);
        if (agent.lifecycle === "idle" && !agent.activeForegroundTurnId) {
          this.dispatch({ type: "out_of_band_completed", agentId, commandId: randomUUID() });
        }
      }
    });
    return true;
  }

  private async findOutOfBandRecipient(agentId: string): Promise<ActiveManagedAgent | null> {
    const live = this.agents.get(agentId);
    if (
      live?.session &&
      this.hasUsableResidentRuntime(agentId) &&
      !this.historySessions.has(live.session)
    ) {
      return live;
    }
    if (!this.hasUsableResidentRuntime(agentId)) {
      await this.waitForAgentClose(agentId);
      const storage = this.requireRegistry();
      // Normal dispatch owns unarchiving. Decline without loading archived history.
      if ((await storage.get(agentId))?.archivedAt) return null;
      try {
        await ensureAgentLoaded(agentId, {
          agentManager: this,
          agentStorage: storage,
          logger: this.logger,
        });
      } catch (error) {
        // Normal dispatch loads the agent again, and keeps the message when that fails too.
        this.logger.warn({ err: error, agentId }, "Could not load agent for a queued message");
        return null;
      }
    }
    return this.runLifecycleMutation(agentId, async () => {
      const record = await this.registry?.get(agentId);
      // Restore closes any history session. Normal dispatch can reopen the stored agent.
      if (record && (record.archivedAt || !this.agents.get(agentId)?.session)) return null;
      return this.upgradeHistorySessionUnlocked(this.requireSessionAgent(agentId));
    });
  }

  async appendTimelineItem(
    agentId: string,
    item: AgentTimelineItem,
  ): Promise<{ seq: number; epoch: string; retirementCount: number }> {
    const id = validateAgentId(agentId, "appendTimelineItem");
    return this.runLifecycleMutation(id, () => this.appendTimelineItemUnlocked(id, item));
  }

  private async appendTimelineItemUnlocked(agentId: string, item: AgentTimelineItem) {
    const agent = this.agents.get(agentId);
    const stored = !agent && item.type === "plugin" ? await this.registry?.get(agentId) : null;
    const provider = agent?.provider ?? stored?.provider;
    if (!provider || stored?.archivedAt || stored?.internal) {
      throw new Error(`Unknown agent '${agentId}'`);
    }
    item = limitAgentTimelineItemContent(item);
    if (agent) this.touchUpdatedAt(agent);
    const event: AgentStreamEvent = { type: "timeline", item, provider };
    const result = await this.timeline.ingest(
      { agentId },
      { item, provider },
      { publish: (commit) => this.publishTimelineEvent(agentId, event, commit) },
    );
    if (result.kind === "dropped") {
      throw new Error("Timeline item belongs to a rewound turn");
    }
    this.reportUnpublished(agentId, result);
    if (agent) {
      await this.persistSnapshot(agent);
    } else if (stored) {
      const updated = await this.writeStoredMetadata(agentId, {});
      this.dispatchStoredAgentUpdated(updated);
    }
    return { seq: result.row.seq, epoch: result.epoch, retirementCount: result.retirementCount };
  }

  async emitLiveTimelineItem(agentId: string, item: AgentTimelineItem): Promise<void> {
    const agent = this.requireAgent(agentId);
    this.touchUpdatedAt(agent);
    this.dispatchStream(agentId, {
      type: "timeline",
      item,
      provider: agent.provider,
    });
  }

  private async maybeAttachEmptySegmentHandoff(
    agent: ActiveManagedAgent,
    prompt: AgentPromptInput,
  ): Promise<AgentPromptInput> {
    if (promptHasChatHistoryAttachment(prompt)) return prompt;
    const scope: TimelineScope = { agentId: agent.id };
    const head = await this.timeline.describe(scope);
    if (!head || head.activeSegmentStartSeq <= 0) return prompt;
    const { rows: promptRows } = await this.timeline.readPrompts(scope);
    const hasAcceptedSegmentPrompt = promptRows.some(
      (row) =>
        row.seqStart > head.activeSegmentStartSeq &&
        (!row.rejected || row.providerMessageId !== undefined),
    );
    if (hasAcceptedSegmentPrompt) return prompt;

    const stored = this.registry ? await this.registry.get(agent.id) : null;
    const handoff = await this.buildPreSwitchHandoff(
      scope,
      head,
      agent.provider,
      agent.provider,
      stored?.title ?? agent.config.title ?? null,
      agent.cwd,
    );
    return prependHandoffAttachment(prompt, handoff.attachment);
  }

  // Two agents may submit prompts under the same id, so an entry belongs to one agent.
  private pendingSubmittedPromptKey(agentId: string, clientMessageId: string): string {
    return JSON.stringify([agentId, clientMessageId]);
  }

  private trackPendingSubmittedPrompt(
    agentId: string,
    options: AgentPromptSubmissionOptions | undefined,
    effectivePrompt: AgentPromptInput,
  ): void {
    if (!options?.clientMessageId) return;
    this.pendingSubmittedPrompts.set(
      this.pendingSubmittedPromptKey(agentId, options.clientMessageId),
      {
        agentId,
        displayText: resolveProjectedProviderPromptText(submittedPromptText(effectivePrompt))
          .fallback,
        providerPromptText: resolveProjectedProviderPromptText(
          renderProviderPromptText(effectivePrompt),
        ).fallback,
        authorsByMessageId: options.authorsByMessageId,
      },
    );
  }

  /** The author the daemon stamped on a prompt that is still being submitted, row by row. */
  private findPendingAuthor(
    agentId: string,
    clientMessageId: string,
  ): UserMessageAuthor | undefined {
    for (const pending of this.pendingSubmittedPrompts.values()) {
      if (pending.agentId !== agentId) continue;
      const author = pending.authorsByMessageId?.get(clientMessageId);
      if (author) return author;
    }
    return undefined;
  }

  private clearPendingSubmittedPrompt(
    agentId: string,
    options: AgentPromptSubmissionOptions | undefined,
  ): void {
    if (options?.clientMessageId) {
      this.pendingSubmittedPrompts.delete(
        this.pendingSubmittedPromptKey(agentId, options.clientMessageId),
      );
    }
  }

  private async startPendingForegroundTurn(params: {
    agent: ActiveManagedAgent;
    agentId: string;
    pendingRun: PendingForegroundRun;
    prompt: AgentPromptInput;
    options?: AgentPromptSubmissionOptions;
    promptStart?: ForegroundPromptStart;
  }): Promise<{ turnId: string; effectivePrompt: AgentPromptInput } | null> {
    const { agent, agentId, pendingRun, prompt, options, promptStart } = params;
    if (promptStart?.admit?.() === false) {
      this.runs.settleForegroundRun(agentId, pendingRun.token);
      return null;
    }
    let effectivePrompt = prompt;
    try {
      // A rewind still open from an earlier failure must settle before the conversation moves on.
      await this.settleOpenRewind(agent, { judge: false });
      effectivePrompt = await this.maybeAttachEmptySegmentHandoff(agent, prompt);
      this.trackPendingSubmittedPrompt(agentId, options, effectivePrompt);
      const result = await agent.session.startTurn(effectivePrompt, toProviderRunOptions(options));
      if (pendingRun.settled) {
        this.clearPendingSubmittedPrompt(agentId, options);
        throw new Error(`Agent ${agentId} run was canceled before its turn started`);
      }
      return { turnId: result.turnId, effectivePrompt };
    } catch (error) {
      this.clearPendingSubmittedPrompt(agentId, options);
      if (error instanceof AgentTurnStartCanceledError) {
        if (!pendingRun.settled) {
          if (options?.clientMessageId) {
            await this.recordSubmittedPrompt(
              agent,
              effectivePrompt,
              options.clientMessageId,
              "rejected",
              {
                messageId: options.clientMessageId,
                uploadedImages: options.uploadedImages,
                uploadedImagesByMessageId: options.uploadedImagesByMessageId,
                authorsByMessageId: options.authorsByMessageId,
              },
            );
          }
          await this.handleStreamEvent(agent, {
            type: "turn_canceled",
            provider: agent.provider,
            reason: "interrupted",
          });
          const wakeFollowUp = this.finalizeForegroundTurn(agent, { type: "turn_canceled" });
          this.runs.settleForegroundRun(agentId, pendingRun.token);
          if (wakeFollowUp) this.queuedFollowUpHook?.onForegroundTurnFinalized(agent.id);
        }
        return null;
      }
      if (pendingRun.settled) {
        throw error;
      }
      if (isStaleProviderSessionError(error)) {
        this.runs.settleForegroundStart(pendingRun, {
          status: "failed",
          error: error.message,
          stale: true,
        });
        agent.pendingTurnClaim = null;
        if (!agent.activeForegroundTurnId) agent.lifecycle = "idle";
        this.runs.settleForegroundRun(agentId, pendingRun.token);
        throw error;
      }
      agent.pendingTurnClaim = null;
      const errorMsg = error instanceof Error ? error.message : "Failed to start turn";
      this.runs.settleForegroundStart(pendingRun, { status: "failed", error: errorMsg });
      try {
        // A terminal rejection belongs after the submitted prompt even though no provider turn exists.
        if (options?.clientMessageId) {
          await this.recordSubmittedPrompt(
            agent,
            effectivePrompt,
            options.clientMessageId,
            "rejected",
            {
              messageId: options.clientMessageId,
              uploadedImages: options.uploadedImages,
              uploadedImagesByMessageId: options.uploadedImagesByMessageId,
              authorsByMessageId: options.authorsByMessageId,
            },
          );
        }
        await this.handleStreamEvent(agent, {
          type: "turn_failed",
          provider: agent.provider,
          error: errorMsg,
        });
        const wakeFollowUp = this.finalizeForegroundTurn(agent, { type: "turn_failed" });
        if (wakeFollowUp) this.queuedFollowUpHook?.onForegroundTurnFinalized(agent.id);
      } finally {
        // A steer waiting on this start is released only once the run is cleared.
        this.runs.settleForegroundRun(agentId, pendingRun.token);
      }
      throw error;
    }
  }

  /** False while a prompt would first have to load the agent's stored history. */
  hasInteractiveSession(agentId: string): boolean {
    const session = this.agents.get(agentId)?.session;
    if (!session || this.pendingAgentInitializations.has(agentId)) return false;
    return !this.historySessions.has(session);
  }

  async ensureInteractiveSession(agentId: string): Promise<ManagedAgent> {
    const agent = this.requireSessionAgent(agentId);
    if (this.historySessions.has(agent.session)) {
      await this.runLifecycleMutation(agentId, () =>
        this.ensureInteractiveSessionUnlocked(agentId),
      );
    }
    return { ...this.requireSessionAgent(agentId) };
  }

  /** Inside the agent's lane: a history session is upgraded before anything is applied to it. */
  private async ensureInteractiveSessionUnlocked(agentId: string): Promise<ActiveManagedAgent> {
    const agent = this.requireSessionAgent(agentId);
    if (
      this.historySessions.has(agent.session) &&
      (await this.registry?.get(agentId))?.archivedAt
    ) {
      throw new Error(`Agent is archived: ${agentId}`);
    }
    return this.upgradeHistorySessionUnlocked(agent);
  }

  private async upgradeHistorySessionUnlocked(
    agent: ActiveManagedAgent,
  ): Promise<ActiveManagedAgent> {
    if (!this.historySessions.has(agent.session)) return agent;
    // Reload validates the directory before releasing readable history.
    await this.trackAgentRegistrationOperation(this.reloadSession(agent.id));
    return this.requireSessionAgent(agent.id);
  }

  /** Inside the agent's lane: retries once after reloading a stale or retired live session. */
  private async withStaleSessionRetryUnlocked<T>(
    agentId: string,
    operation: (agent: ActiveManagedAgent) => Promise<T>,
  ): Promise<T> {
    try {
      return await operation(this.requireSessionAgent(agentId));
    } catch (error) {
      if (!isStaleProviderSessionError(error)) throw error;
      await this.runs.getPendingRun(agentId)?.settledPromise.catch(() => undefined);
      if (this.hasInFlightRun(agentId)) throw error;
      await this.trackAgentRegistrationOperation(this.reloadSession(agentId));
      return await operation(this.requireSessionAgent(agentId));
    }
  }

  private async *streamAfterHistoryLoad(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentPromptSubmissionOptions,
    promptStart?: ForegroundPromptStart,
  ): AsyncGenerator<AgentStreamEvent> {
    await this.ensureInteractiveSession(agentId);
    yield* this.streamAgent(agentId, prompt, options, promptStart);
  }

  private async *streamAfterRuntimeCollection(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentPromptSubmissionOptions,
    promptStart?: ForegroundPromptStart,
  ): AsyncGenerator<AgentStreamEvent> {
    await this.waitForAgentClose(agentId);
    await ensureAgentLoaded(agentId, {
      agentManager: this,
      agentStorage: this.requireRegistry(),
      logger: this.logger,
    });
    yield* this.streamAgent(agentId, prompt, options, promptStart);
  }

  streamAgent(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentPromptSubmissionOptions,
    promptStart?: ForegroundPromptStart,
  ): AsyncGenerator<AgentStreamEvent> {
    if (!this.hasUsableResidentRuntime(agentId) && this.registry)
      return this.streamAfterRuntimeCollection(agentId, prompt, options, promptStart);
    const existingAgent = this.requireSessionAgent(agentId);
    if (this.historySessions.has(existingAgent.session))
      return this.streamAfterHistoryLoad(agentId, prompt, options, promptStart);
    this.logger.trace(
      {
        agentId,
        provider: existingAgent.provider,
        sessionId: existingAgent.persistence?.sessionId ?? undefined,
        turnId: existingAgent.activeForegroundTurnId ?? undefined,
        lifecycle: existingAgent.lifecycle,
        activeForegroundTurnId: existingAgent.activeForegroundTurnId,
        hasTrackedRun: this.runs.hasRun(agentId),
        promptType: typeof prompt === "string" ? "string" : "structured",
        hasRunOptions: Boolean(options),
      },
      "agent.manager.stream.request",
    );
    if (
      existingAgent.activeForegroundTurnId ||
      this.runs.hasRun(agentId) ||
      this.providerSwitchReservations.has(agentId)
    ) {
      this.logger.trace(
        {
          agentId,
          provider: existingAgent.provider,
          sessionId: existingAgent.persistence?.sessionId ?? undefined,
          turnId: existingAgent.activeForegroundTurnId ?? undefined,
          lifecycle: existingAgent.lifecycle,
          hasTrackedRun: this.runs.hasRun(agentId),
        },
        "agent.manager.stream.reject",
      );
      throw new AgentTurnBusyError(`Agent ${agentId} already has an active run`);
    }

    const agent = existingAgent;
    agent.lastError = undefined;
    agent.historySaveError = undefined;

    const notificationSources = getNotificationOnlySourceAgentIds(prompt);
    const pendingRun = this.runs.createPendingRun(agentId, {
      notificationOnly: notificationSources !== null,
      notificationOnlySources: notificationSources,
    });
    promptStart?.bind(pendingRun);

    const streamForwarder = async function* streamForwarder(this: AgentManager) {
      let turnStream: ReturnType<AgentRunState["createTurnStream"]> | null = null;
      const startedTurn = await this.startPendingForegroundTurn({
        agent,
        agentId,
        pendingRun,
        prompt,
        options,
        promptStart,
      });
      if (startedTurn === null) {
        const canceledEvent: AgentStreamEvent = {
          type: "turn_canceled",
          provider: agent.provider,
          reason: "interrupted",
        };
        yield canceledEvent;
        return;
      }
      const { turnId, effectivePrompt } = startedTurn;

      agent.pendingTurnClaim = null;
      const turnStartedAt = new Date();
      agent.activeForegroundTurnId = turnId;
      this.openActiveTurn(agent, turnId, turnStartedAt, options?.caller);
      agent.attention = { requiresAttention: false };
      agent.lifecycle = "running";
      this.touchUpdatedAt(agent);
      const submittedPromptReady = this.publishAcceptedForegroundStart({
        agent,
        pendingRun,
        effectivePrompt,
        turnId,
        turnStartedAt,
        options,
        promptStart,
      });
      this.logger.trace(
        {
          agentId,
          provider: agent.provider,
          sessionId: agent.persistence?.sessionId ?? undefined,
          turnId,
          lifecycle: agent.lifecycle,
          activeForegroundTurnId: agent.activeForegroundTurnId,
        },
        "agent.manager.stream.start",
      );

      turnStream = this.runs.createTurnStream(turnId);
      this.runs.addWaiter(agent, turnStream.waiter);

      try {
        if (submittedPromptReady) {
          await submittedPromptReady;
        }
        const acceptedTurnStartedEvent: AgentStreamEvent = {
          type: "turn_started",
          provider: agent.provider,
          turnId,
        };
        yield acceptedTurnStartedEvent;
        for await (const event of turnStream.events(isTurnTerminalEvent)) {
          yield event;
        }
      } finally {
        if (turnStream) {
          this.runs.deleteWaiter(agent, turnStream.waiter);
        }
        this.runs.settleForegroundRun(agentId, pendingRun.token);
        if (!agent.activeForegroundTurnId) {
          await this.refreshRuntimeInfo(agent);
        }
      }
    }.call(this);

    return streamForwarder;
  }

  private publishAcceptedForegroundStart(params: {
    agent: ActiveManagedAgent;
    pendingRun: PendingForegroundRun;
    effectivePrompt: AgentPromptInput;
    turnId: string;
    turnStartedAt: Date;
    options: AgentPromptSubmissionOptions | undefined;
    promptStart: ForegroundPromptStart | undefined;
  }): Promise<void> | undefined {
    const { agent, pendingRun, effectivePrompt, turnId, turnStartedAt, options, promptStart } =
      params;
    const stagedSubmittedPromptEcho = options?.clientMessageId
      ? pendingRun.stagedEvents
          .map(({ event }) => event)
          .find(
            (event): event is Extract<AgentStreamEvent, { type: "timeline" }> =>
              event.type === "timeline" &&
              event.item.type === "user_message" &&
              event.item.clientMessageId === options.clientMessageId,
          )
      : undefined;
    let submittedPromptReady: Promise<void> | undefined;
    if (options?.clientMessageId) {
      // Every accepted prompt (direct or queued) publishes canonical user_message(s) before
      // turn_started and holds staged/live turn output and start settlement behind that boundary.
      submittedPromptReady = this.publishAcceptedPromptAndTurnStart({
        agent,
        effectivePrompt,
        clientMessageId: options.clientMessageId,
        turnId,
        turnStartedAt,
        options,
        stagedSubmittedPromptEcho,
      });
      promptStart?.holdStartUntil(submittedPromptReady);
    } else {
      this.dispatchStream(
        agent.id,
        { type: "turn_started", provider: agent.provider, turnId },
        {
          timestamp: turnStartedAt.toISOString(),
          caller: this.getTurnCaller(agent, turnId) ?? SYSTEM_PLUGIN_CALLER,
        },
      );
    }
    this.runs.settleForegroundStart(pendingRun, { status: "started", turnId });
    for (const { event: stagedEvent, delivery } of pendingRun.stagedEvents.splice(0)) {
      const isAcceptedTurnStart =
        stagedEvent.type === "turn_started" && getAgentStreamEventTurnId(stagedEvent) === turnId;
      if (isAcceptedTurnStart || stagedEvent === stagedSubmittedPromptEcho) {
        continue;
      }
      this.enqueueSessionEvent(agent.id, stagedEvent, delivery);
    }
    if (!submittedPromptReady) {
      this.emitState(agent);
    }
    return submittedPromptReady;
  }

  private publishAcceptedPromptAndTurnStart(params: {
    agent: ActiveManagedAgent;
    effectivePrompt: AgentPromptInput;
    clientMessageId: string;
    turnId: string;
    turnStartedAt: Date;
    options: AgentPromptSubmissionOptions;
    stagedSubmittedPromptEcho: Extract<AgentStreamEvent, { type: "timeline" }> | undefined;
  }): Promise<void> {
    const {
      agent,
      effectivePrompt,
      clientMessageId,
      turnId,
      turnStartedAt,
      options,
      stagedSubmittedPromptEcho,
    } = params;
    const echoItem =
      stagedSubmittedPromptEcho?.item.type === "user_message"
        ? stagedSubmittedPromptEcho.item
        : undefined;
    const recordWrite = this.recordSubmittedPrompt(
      agent,
      effectivePrompt,
      clientMessageId,
      "accepted",
      {
        messageId: clientMessageId,
        turnId,
        uploadedImages: options.uploadedImages,
        uploadedImagesByMessageId: options.uploadedImagesByMessageId,
        authorsByMessageId: options.authorsByMessageId,
        providerMessageId: echoItem?.messageId,
        providerPromptText: echoItem ? echoItem.text : renderProviderPromptText(effectivePrompt),
      },
    );
    this.trackTimelineWrite(agent.id, recordWrite);
    const promptReady = recordWrite
      .catch(() => undefined)
      .then(() => {
        this.dispatchStream(
          agent.id,
          { type: "turn_started", provider: agent.provider, turnId },
          {
            timestamp: turnStartedAt.toISOString(),
            caller: this.getTurnCaller(agent, turnId) ?? SYSTEM_PLUGIN_CALLER,
          },
        );
        this.emitState(agent);
        return undefined;
      })
      .finally(() => {
        this.pendingSubmittedPrompts.delete(
          this.pendingSubmittedPromptKey(agent.id, clientMessageId),
        );
      });
    this.trackBackgroundTask(promptReady);
    // Hold staged and live session events behind the canonical prompt + turn_started boundary.
    this.enqueueSessionQueueItem(agent.id, { kind: "barrier", wait: promptReady });
    return promptReady;
  }

  /** Returns true when a ready queued follow-up should be woken after `turn_completed` broadcasts. */
  private finalizeForegroundTurn(agent: ActiveManagedAgent, outcome: TurnOutcome): boolean {
    const { turnId } = outcome;
    const mutableAgent = agent;
    if (turnId) {
      this.runs.rememberFinalizedTurn(mutableAgent, turnId);
    }
    mutableAgent.activeForegroundTurnId = null;
    this.applyActiveTurnTerminal(mutableAgent, turnId);
    const terminalError = mutableAgent.lastError;
    const hasReplacementClaim = mutableAgent.pendingTurnClaim === "replacement" && !terminalError;
    const hasQueuedFollowUpClaim =
      !hasReplacementClaim &&
      !terminalError &&
      Boolean(this.queuedFollowUpHook?.hasReadyFollowUp(agent.id));
    if (hasReplacementClaim) {
      mutableAgent.pendingTurnClaim = "replacement";
    } else if (hasQueuedFollowUpClaim) {
      mutableAgent.pendingTurnClaim = "queued_follow_up";
    } else {
      mutableAgent.pendingTurnClaim = null;
    }
    // Keep raw lifecycle truthful: only an active replacement holds lifecycle "running".
    // A queued follow-up claim leaves lifecycle "idle" so in-flight run / Stop / wait checks see
    // no phantom turn, while wire snapshots and turn_completed carry nextTurnPending continuity.
    let nextLifecycle: "running" | "error" | "idle";
    if (hasReplacementClaim) {
      nextLifecycle = "running";
    } else if (terminalError) {
      nextLifecycle = "error";
    } else {
      nextLifecycle = "idle";
    }
    mutableAgent.lifecycle = nextLifecycle;
    const persistenceHandle =
      mutableAgent.session.describePersistence() ??
      (mutableAgent.runtimeInfo?.sessionId
        ? { provider: mutableAgent.provider, sessionId: mutableAgent.runtimeInfo.sessionId }
        : null);
    if (persistenceHandle) {
      mutableAgent.persistence = normalizePersistenceForConfig(
        persistenceHandle,
        mutableAgent.config,
      );
    }
    this.logger.trace(
      {
        agentId: agent.id,
        provider: agent.provider,
        sessionId: mutableAgent.persistence?.sessionId ?? undefined,
        turnId,
        lifecycle: mutableAgent.lifecycle,
        terminalError,
        pendingTurnClaim: mutableAgent.pendingTurnClaim,
      },
      "agent.manager.finalize",
    );
    if (!mutableAgent.pendingTurnClaim) {
      this.touchUpdatedAt(mutableAgent);
      this.emitState(mutableAgent, { outcome });
      return false;
    }
    return hasQueuedFollowUpClaim;
  }

  private openActiveTurn(
    agent: ActiveManagedAgent,
    turnId: string,
    startedAt: Date,
    caller?: DaemonCaller,
  ): void {
    agent.activeTurnId = turnId;
    agent.activeTurnStartedAt = startedAt;
    agent.turnCallers.set(turnId, caller ?? SYSTEM_PLUGIN_CALLER);
  }

  private applyActiveTurnTerminal(
    agent: ActiveManagedAgent,
    turnId?: string,
    fromHistory = false,
  ): ActiveTurnTerminalDisposition {
    if (fromHistory) return "stale";
    if (!agent.activeTurnId) {
      if (turnId) agent.turnCallers.delete(turnId);
      return "untracked";
    }
    if (turnId && agent.activeTurnId !== turnId) {
      agent.turnCallers.delete(turnId);
      return "stale";
    }
    agent.turnCallers.delete(agent.activeTurnId);
    agent.activeTurnId = null;
    agent.activeTurnStartedAt = null;
    return "closed_current";
  }

  private getTurnCaller(agent: ManagedAgentBase, turnId?: string): DaemonCaller | null {
    if (turnId) {
      const caller = agent.turnCallers.get(turnId);
      if (caller) return caller;
    }
    return agent.activeTurnId ? (agent.turnCallers.get(agent.activeTurnId) ?? null) : null;
  }

  /** Returns the caller owning an agent's active turn, or null if idle/unknown. */
  getActiveCaller(agentId: string): DaemonCaller | null {
    const agent = this.agents.get(agentId);
    return agent ? this.getTurnCaller(agent) : null;
  }

  private applySteerCaller(
    agent: ActiveManagedAgent,
    turnId: string,
    steerCaller?: DaemonCaller,
  ): void {
    const nextCaller = steerCaller ?? SYSTEM_PLUGIN_CALLER;
    const existing = this.getTurnCaller(agent, turnId);
    agent.turnCallers.set(
      turnId,
      existing ? intersectDaemonCallers(existing, nextCaller) : nextCaller,
    );
  }

  async replaceAgentRun(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentPromptSubmissionOptions,
    promptStart?: ForegroundPromptStart,
  ): Promise<AsyncGenerator<AgentStreamEvent>> {
    this.requireSessionAgent(agentId);
    return this.replaceRunInForegroundLane(agentId, prompt, options, promptStart);
  }

  async steerAgentRun(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentPromptSteerOptions,
  ): Promise<SteerResult> {
    const agent = this.requireSessionAgent(agentId);
    const expectedTurnId = agent.activeForegroundTurnId ?? agent.activeTurnId;
    if (!expectedTurnId || !agent.session.steerActiveTurn) {
      return { status: "unavailable" };
    }
    const result = await this.runSteerAdmission(agent, expectedTurnId, async () => {
      const admission = await agent.session.steerActiveTurn!(prompt, {
        ...toProviderSteerOptions(options),
        expectedTurnId,
      });
      if (admission.status === "accepted") {
        this.applySteerCaller(agent, expectedTurnId, options?.caller);
        this.runs.noteSteeredNotificationSources(
          agent.id,
          getNotificationOnlySourceAgentIds(prompt),
        );
        await this.recordAcceptedSteer(
          agent,
          prompt,
          options?.clientMessageId,
          expectedTurnId,
          admission.providerMessageId,
          options?.uploadedImages,
          options?.uploadedImagesByMessageId,
          options?.authorsByMessageId,
        );
      }
      return admission;
    });
    // An unavailable answer is only safe to fall back from while this admission
    // still owns the active turn. Never let an A admission replace a later B.
    if (result.status === "unavailable" && agent.activeTurnId !== expectedTurnId) {
      throw new AgentTurnChangedError("Active turn changed before steering could be delivered");
    }
    return result;
  }

  async steerOrReplaceActiveTurn(
    agentId: string,
    prompt: AgentPromptInput,
    options?: AgentPromptSteerOptions,
    promptStart?: ForegroundPromptStart,
  ): Promise<ActiveTurnSteerDispatchResult> {
    const allowReplace = options?.allowReplace ?? true;
    // A turn that is still starting has no id to steer yet. Replacing it would drop its
    // prompt, so wait until it is accepted (or fails) and steer the turn it became.
    await this.runs.waitForForegroundStart(agentId);
    const agent = this.requireSessionAgent(agentId);
    const expectedTurnId = agent.activeForegroundTurnId ?? agent.activeTurnId;
    if (!expectedTurnId) {
      return { status: "inactive" };
    }

    const result = agent.session.steerActiveTurn
      ? await this.runSteerAdmission(agent, expectedTurnId, async () => {
          const admission = await agent.session.steerActiveTurn!(prompt, {
            ...toProviderSteerOptions(options),
            expectedTurnId,
          });
          if (admission.status === "accepted") {
            this.applySteerCaller(agent, expectedTurnId, options?.caller);
            this.runs.noteSteeredNotificationSources(
              agent.id,
              getNotificationOnlySourceAgentIds(prompt),
            );
            await this.recordAcceptedSteer(
              agent,
              prompt,
              options?.clientMessageId,
              expectedTurnId,
              admission.providerMessageId,
              options?.uploadedImages,
              options?.uploadedImagesByMessageId,
              options?.authorsByMessageId,
            );
          }
          return admission;
        })
      : { status: "unavailable" as const };
    if (result.status === "accepted") {
      return { status: "steered" };
    }

    // Providers without autonomous steering keep their existing dispatch behavior. The shared
    // admission may recognize the turn, but only an accepted steer can own it without replacement.
    if (agent.activeForegroundTurnId === null && agent.activeTurnId === expectedTurnId) {
      return { status: "inactive" };
    }

    this.assertSteerAdmissionOwnsTurn(agent, expectedTurnId);
    if (!allowReplace) {
      return { status: "busy" };
    }

    await this.beforeSteerUnavailableFallback?.({ agentId, expectedTurnId });
    this.assertSteerAdmissionOwnsTurn(agent, expectedTurnId);
    return {
      status: "replaced",
      iterator: await this.replaceAdmittedForegroundTurn(
        agent,
        expectedTurnId,
        prompt,
        stripSteerOptions(options),
        promptStart,
      ),
    };
  }

  private assertSteerAdmissionOwnsTurn(agent: ActiveManagedAgent, expectedTurnId: string): void {
    if (agent.activeTurnId !== expectedTurnId) {
      throw new AgentTurnChangedError("Active turn changed before steering could be delivered");
    }
  }

  private async runSteerAdmission<T>(
    agent: ActiveManagedAgent,
    expectedTurnId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.runForegroundMutation(agent.id, async () => {
      await this.drainSessionEvents(agent.id);
      this.agentStreamCoalescer.flushFor(agent.id);
      await this.timeline.settled({ agentId: agent.id });
      this.assertSteerAdmissionOwnsTurn(agent, expectedTurnId);
      const barrier: SteerEventBarrier = { events: [] };
      this.steerEventBarriers.set(agent.id, barrier);
      try {
        return await operation();
      } finally {
        if (this.steerEventBarriers.get(agent.id) === barrier) {
          this.steerEventBarriers.delete(agent.id);
        }
        for (const { event, delivery } of barrier.events) {
          this.enqueueSessionEvent(agent.id, event, delivery);
        }
        await this.drainSessionEvents(agent.id);
      }
    });
  }

  private async runForegroundMutation<T>(agentId: string, operation: () => Promise<T>): Promise<T> {
    return this.runQueuedMutation(this.foregroundMutationTails, agentId, operation);
  }

  private async runQueuedMutation<T>(
    tails: Map<string, Promise<void>>,
    key: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = tails.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(operation);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    tails.set(key, tail);
    try {
      return await run;
    } finally {
      if (tails.get(key) === tail) {
        tails.delete(key);
      }
    }
  }

  private async replaceAdmittedForegroundTurn(
    agent: ActiveManagedAgent,
    expectedTurnId: string,
    prompt: AgentPromptInput,
    options?: AgentPromptSubmissionOptions,
    promptStart?: ForegroundPromptStart,
  ): Promise<AsyncGenerator<AgentStreamEvent>> {
    this.assertSteerAdmissionOwnsTurn(agent, expectedTurnId);
    return this.replaceRunInForegroundLane(agent.id, prompt, options, promptStart, (live) =>
      this.assertSteerAdmissionOwnsTurn(live, expectedTurnId),
    );
  }

  /**
   * Cancels the current run and reserves its replacement in one foreground mutation, so a
   * concurrent replacement or Stop cannot land between the cancel and the new run's start.
   */
  private async replaceRunInForegroundLane(
    agentId: string,
    prompt: AgentPromptInput,
    options: AgentPromptSubmissionOptions | undefined,
    promptStart?: ForegroundPromptStart,
    assertAdmission?: (agent: ActiveManagedAgent) => void,
  ): Promise<AsyncGenerator<AgentStreamEvent>> {
    // Replacements queue in arrival order; each one holds the foreground lane only while
    // it cancels and reserves, so Stop is never stuck behind a replacement that is waiting.
    return this.runQueuedMutation(this.replacementMutationTails, agentId, () =>
      this.replaceRunWhenAdmitted(agentId, prompt, options, promptStart, assertAdmission),
    );
  }

  private async replaceRunWhenAdmitted(
    agentId: string,
    prompt: AgentPromptInput,
    options: AgentPromptSubmissionOptions | undefined,
    promptStart?: ForegroundPromptStart,
    assertAdmission?: (agent: ActiveManagedAgent) => void,
  ): Promise<AsyncGenerator<AgentStreamEvent>> {
    let stalledStart: PendingForegroundRun | null = null;
    for (;;) {
      const admission = await this.runForegroundMutation(agentId, async () => {
        // Resolve the agent inside the lane: a reload while this send waited replaces it.
        const agent = this.requireSessionAgent(agentId);
        // A run that is still starting has no turn to interrupt yet. Canceling it would drop
        // its prompt, so wait for it outside the lane, where Stop can still reach it. A start
        // that outlasts the rescue timeout is canceled like any other run.
        const starting = this.runs.getPendingRun(agent.id);
        if (starting && starting.start.status !== "started" && starting !== stalledStart) {
          return { status: "starting" as const, run: starting };
        }
        assertAdmission?.(agent);
        if (!this.hasInFlightRun(agent.id)) {
          return {
            status: "reserved" as const,
            iterator: this.streamAgent(agent.id, prompt, options, promptStart),
          };
        }
        agent.pendingTurnClaim = "replacement";
        agent.lifecycle = "running";
        this.touchUpdatedAt(agent);
        this.emitState(agent);
        try {
          const result = await this.cancelAgentRunNow({ agentId: agent.id, cause: "replace" });
          if (result.status === "refused") {
            throw new AgentRunCancellationError(agent.id, "replace");
          }
          return {
            status: "reserved" as const,
            iterator: this.streamAgent(agent.id, prompt, options, promptStart),
          };
        } catch (error) {
          agent.pendingTurnClaim = null;
          throw error;
        }
      });
      if (admission.status === "reserved") {
        return admission.iterator;
      }
      const started = await this.waitWithTimeout({
        operation: Promise.race([admission.run.turnStartedPromise, admission.run.settledPromise]),
        timeoutMs: Math.min(
          INTERRUPT_SETTLEMENT_TIMEOUT_MS,
          this.rescueTimeouts.interruptSessionMs,
        ),
      });
      if (started === "timed_out") {
        stalledStart = admission.run;
      }
    }
  }

  private async recordAcceptedSteer(
    agent: ActiveManagedAgent,
    prompt: AgentPromptInput,
    clientMessageId: string | undefined,
    expectedTurnId: string,
    providerMessageId: string | undefined,
    uploadedImages?: readonly UploadedImage[],
    uploadedImagesByMessageId?: ReadonlyMap<string, readonly UploadedImage[]>,
    authorsByMessageId?: ReadonlyMap<string, UserMessageAuthor>,
  ): Promise<void> {
    if (!clientMessageId) {
      return;
    }
    await this.recordSubmittedPrompt(agent, prompt, clientMessageId, "accepted", {
      messageId: clientMessageId,
      turnId: expectedTurnId,
      uploadedImages,
      uploadedImagesByMessageId,
      authorsByMessageId,
      ...(providerMessageId ? { providerMessageId } : {}),
    });
    this.emitState(agent);
  }

  async waitForAgentRunStart(agentId: string, options?: WaitForAgentStartOptions): Promise<void> {
    const snapshot = this.getAgent(agentId);
    if (!snapshot) {
      throw new Error(`Agent ${agentId} not found`);
    }

    // A failed start is final even while its failure is still being recorded and the
    // lifecycle still reads "running".
    const pendingRun = this.runs.getPendingRun(agentId);
    if (pendingRun?.start.status === "failed") {
      throw new Error(pendingRun.start.error);
    }
    if (
      (snapshot.lifecycle === "running" || pendingRun?.start.status === "started") &&
      !snapshot.pendingTurnClaim
    ) {
      return;
    }

    if (!snapshot.activeForegroundTurnId && !pendingRun && !snapshot.pendingTurnClaim) {
      throw new Error(`Agent ${agentId} has no pending run`);
    }

    if (options?.signal?.aborted) {
      throw createAbortError(options.signal, "wait_for_agent_start aborted");
    }

    await new Promise<void>((resolvePromise, reject) => {
      if (options?.signal?.aborted) {
        reject(createAbortError(options.signal, "wait_for_agent_start aborted"));
        return;
      }

      let unsubscribe: (() => void) | null = null;
      let abortHandler: (() => void) | null = null;

      const cleanup = () => {
        if (unsubscribe) {
          try {
            unsubscribe();
          } catch {
            // ignore cleanup errors
          }
          unsubscribe = null;
        }
        if (abortHandler && options?.signal) {
          try {
            options.signal.removeEventListener("abort", abortHandler);
          } catch {
            // ignore cleanup errors
          }
          abortHandler = null;
        }
      };

      const finishOk = () => {
        cleanup();
        resolvePromise();
      };

      const finishErr = (error: unknown) => {
        cleanup();
        reject(error);
      };

      if (options?.signal) {
        abortHandler = () =>
          finishErr(createAbortError(options.signal, "wait_for_agent_start aborted"));
        options.signal.addEventListener("abort", abortHandler, { once: true });
      }

      const checkCurrentState = () => {
        const current = this.getAgent(agentId);
        if (!current) {
          finishErr(new Error(`Agent ${agentId} not found`));
          return true;
        }

        const currentPendingRun = this.runs.getPendingRun(agentId);
        if (currentPendingRun?.start.status === "failed") {
          finishErr(new Error(currentPendingRun.start.error));
          return true;
        }

        if (
          (current.lifecycle === "running" || currentPendingRun?.start.status === "started") &&
          !current.pendingTurnClaim
        ) {
          finishOk();
          return true;
        }

        if (current.lifecycle === "error" && !currentPendingRun) {
          finishErr(new Error(current.lastError ?? `Agent ${agentId} failed to start`));
          return true;
        }

        if (!currentPendingRun && !current.activeForegroundTurnId && !current.pendingTurnClaim) {
          finishErr(new Error(`Agent ${agentId} run finished before starting`));
          return true;
        }

        return false;
      };

      unsubscribe = this.subscribe(
        (event) => {
          if (event.type !== "agent_state" || event.agent.id !== agentId) {
            return;
          }
          checkCurrentState();
        },
        { agentId, replayState: false },
      );

      checkCurrentState();
    });
  }

  private consumePermissionCaller(
    agent: ActiveManagedAgent,
    requestId: string,
    fallback?: DaemonCaller | null,
  ): DaemonCaller {
    const permissionCaller = agent.permissionCallers.get(requestId);
    agent.permissionCallers.delete(requestId);
    return permissionCaller ?? fallback ?? SYSTEM_PLUGIN_CALLER;
  }

  private swapPermissionCaller(
    agent: ActiveManagedAgent,
    requestId: string,
    nextCaller?: DaemonCaller,
  ): () => void {
    const previousCaller = agent.permissionCallers.get(requestId);
    if (nextCaller !== undefined) {
      agent.permissionCallers.set(requestId, nextCaller);
    }
    return () => {
      if (previousCaller !== undefined) {
        agent.permissionCallers.set(requestId, previousCaller);
      } else {
        agent.permissionCallers.delete(requestId);
      }
    };
  }

  async respondToPermission(
    agentId: string,
    requestId: string,
    response: AgentPermissionResponse,
    options?: { caller?: DaemonCaller },
  ): Promise<AgentPermissionResult | void> {
    const agent = this.requireAgent(agentId);
    if (agent.inFlightPermissionResponses.has(requestId)) {
      throw new Error("A response to this permission request is already being submitted");
    }
    agent.inFlightPermissionResponses.add(requestId);
    const restoreCaller = this.swapPermissionCaller(agent, requestId, options?.caller);

    try {
      const result = await agent.session.respondToPermission(requestId, response);
      this.removePendingPermission(agent, requestId);

      try {
        await this.refreshSessionState(agent);
      } catch {
        // Ignore refresh errors - state sync after permission approval is best effort.
      }
      this.removePendingPermission(agent, requestId);

      this.touchUpdatedAt(agent);
      await this.persistAndEmitState(agent);

      const bufferedResolution = agent.bufferedPermissionResolutions.get(requestId);
      if (bufferedResolution) {
        agent.bufferedPermissionResolutions.delete(requestId);
        this.dispatchStream(agent.id, bufferedResolution, {
          timestamp: new Date().toISOString(),
          caller: this.consumePermissionCaller(agent, requestId),
        });
      }

      return result;
    } catch (error) {
      restoreCaller();
      throw error;
    } finally {
      agent.inFlightPermissionResponses.delete(requestId);
      agent.bufferedPermissionResolutions.delete(requestId);
    }
  }

  /** Stop the running turn. Nothing replaces it, so `onStop` listeners hear about it first. */
  cancelAgentRun(agentId: string): Promise<AgentRunCancellationResult> {
    return this.cancelRun(agentId, "stop");
  }

  private async cancelRun(
    agentId: string,
    cause: RunCancellationCause,
  ): Promise<AgentRunCancellationResult> {
    if (cause === "stop") {
      const existingStop = this.activeStopCancellations.get(agentId);
      if (existingStop?.canForce) {
        const elapsedMs = Date.now() - existingStop.startedAt;
        if (!existingStop.forceRequested && elapsedMs < FORCE_INTERRUPT_MIN_ELAPSED_MS) {
          return existingStop.resultPromise;
        }
        existingStop.forceRequested = true;
        const forcePromise = existingStop.startForce?.();
        const [result] = await Promise.all([
          existingStop.resultPromise,
          forcePromise?.catch(() => undefined),
        ]);
        return result;
      }
    }

    let notifyForceStarted!: () => void;
    const forceStarted = new Promise<void>((resolveForce) => {
      notifyForceStarted = resolveForce;
    });
    const canForce =
      cause === "stop" && typeof this.agents.get(agentId)?.session.forceInterrupt === "function";
    const stopEntry: ActiveStopCancellation | undefined =
      cause === "stop"
        ? {
            canForce,
            startedAt: Date.now(),
            forceRequested: false,
            forcePromise: null,
            forceStarted,
            notifyForceStarted,
            startForce: null,
            resultPromise: Promise.resolve({ status: "settled" }),
          }
        : undefined;

    const cancellation = this.runForegroundMutation(agentId, () => {
      const target = this.requireSessionAgent(agentId);
      if (target.pendingTurnClaim === "replacement") {
        target.pendingTurnClaim = null;
      }
      return this.cancelAgentRunNow({ agentId, cause, stopEntry });
    });
    if (stopEntry) {
      stopEntry.resultPromise = cancellation;
      this.activeStopCancellations.set(agentId, stopEntry);
    }
    this.pendingCancellations.set(agentId, cancellation);
    try {
      return await cancellation;
    } finally {
      if (stopEntry && this.activeStopCancellations.get(agentId) === stopEntry) {
        this.activeStopCancellations.delete(agentId);
      }
      if (this.pendingCancellations.get(agentId) === cancellation) {
        this.pendingCancellations.delete(agentId);
      }
    }
  }

  private cancelPendingFollowUpClaim(
    agent: ActiveManagedAgent,
    cause: RunCancellationCause,
  ): AgentRunCancellationResult {
    if (cause === "stop") {
      for (const listener of this.stopListeners) listener(agent.id);
    }
    agent.pendingTurnClaim = null;
    this.touchUpdatedAt(agent);
    this.emitState(agent);
    return cause === "stop" ? { status: "settled" } : { status: "not_running" };
  }

  private async cancelAgentRunNow({
    agentId,
    cause,
    stopEntry,
  }: {
    agentId: string;
    cause: RunCancellationCause;
    stopEntry?: ActiveStopCancellation;
  }): Promise<AgentRunCancellationResult> {
    const agent = this.requireSessionAgent(agentId);
    const run =
      this.runs.getRun(agentId) ??
      (agent.lifecycle === "running" ? this.runs.trackAutonomousRun(agentId, null) : null);
    if (!run) {
      if (agent.pendingTurnClaim === "queued_follow_up") {
        return this.cancelPendingFollowUpClaim(agent, cause);
      }
      return this.providerSwitchReservations.has(agentId)
        ? { status: "refused" }
        : { status: "not_running" };
    }
    if (cause === "stop") {
      for (const listener of this.stopListeners) listener(agentId);
      if (stopEntry && typeof agent.session.forceInterrupt === "function") {
        stopEntry.canForce = true;
        if (this.timedOutStopRuns.has(run)) {
          stopEntry.forceRequested = true;
        }
      }
    }

    const interruptedTurnId =
      agent.activeForegroundTurnId ?? this.runs.getTurnId(agentId) ?? undefined;
    const interruptAcknowledged = await this.interruptSession({
      session: agent.session,
      agentId,
      stopEntry,
    });
    const settlement = await this.waitWithTimeout({
      operation: run.settledPromise,
      timeoutMs: Math.min(INTERRUPT_SETTLEMENT_TIMEOUT_MS, this.rescueTimeouts.interruptSessionMs),
    });

    if (!interruptAcknowledged) {
      if (settlement === "timed_out" && cause === "stop") {
        this.timedOutStopRuns.add(run);
      }
      return { status: settlement === "completed" ? "settled" : "refused" };
    }

    if (settlement === "timed_out") {
      await this.forceSettleTimedOutRun(agent, run);
    }

    if (
      interruptedTurnId &&
      this.resolvePendingPermissionsForAgent(
        agent,
        agent.provider,
        undefined,
        "Interrupted",
        interruptedTurnId,
      )
    ) {
      this.touchUpdatedAt(agent);
      this.emitState(agent);
    }
    return { status: "settled" };
  }

  private async forceSettleTimedOutRun(
    agent: ActiveManagedAgent,
    run: NonNullable<ReturnType<AgentRunState["getRun"]>>,
  ): Promise<void> {
    const runTurnId = this.runs.getTurnId(agent.id);
    if (runTurnId) {
      this.logger.warn(
        { agentId: agent.id, turnId: runTurnId, kind: run.kind },
        "cancelAgentRun: acknowledged turn still active after timeout, force-canceling",
      );
      await this.dispatchSessionEvent(agent, {
        type: "turn_canceled",
        provider: agent.provider,
        reason: "interrupted",
        turnId: runTurnId,
      });
      await run.settledPromise;
      return;
    }
    if (run.kind === "foreground") {
      this.logger.warn(
        { agentId: agent.id, kind: run.kind },
        "cancelAgentRun: acknowledged pending turn still active after timeout, clearing it",
      );
      this.runs.settleForegroundRun(agent.id, run.token);
      if (agent.pendingTurnClaim !== "replacement") {
        agent.lifecycle = "idle";
        this.touchUpdatedAt(agent);
        this.emitState(agent, { outcome: { type: "turn_canceled" } });
      }
      return;
    }
    this.logger.warn(
      { agentId: agent.id, kind: run.kind },
      "cancelAgentRun: acknowledged turn still active after timeout, force-canceling",
    );
    await this.dispatchSessionEvent(agent, {
      type: "turn_canceled",
      provider: agent.provider,
      reason: "interrupted",
    });
  }

  private async cancelAgentRunBefore(
    agentId: string,
    action: "reload" | "rewind" | "switch",
  ): Promise<void> {
    const result = await this.cancelRun(agentId, action);
    if (result.status === "refused") {
      throw new AgentRunCancellationError(agentId, action);
    }
  }

  private async interruptSession({
    session,
    agentId,
    stopEntry,
  }: {
    session: AgentSession;
    agentId: string;
    stopEntry?: ActiveStopCancellation;
  }): Promise<boolean> {
    const startForce = () => {
      if (!stopEntry || typeof session.forceInterrupt !== "function") return null;
      stopEntry.forcePromise ??= this.forceInterruptSession(session, agentId);
      stopEntry.notifyForceStarted();
      return stopEntry.forcePromise;
    };
    if (stopEntry) {
      stopEntry.startForce = startForce;
      if (stopEntry.forceRequested) {
        const forcePromise = startForce();
        if (forcePromise) {
          try {
            await forcePromise;
            return true;
          } catch {
            return false;
          } finally {
            stopEntry.startForce = null;
          }
        }
      }
    }

    try {
      const interruptPromise = session.interrupt();
      const result = await this.waitWithTimeout({
        operation: stopEntry
          ? Promise.race([interruptPromise, stopEntry.forceStarted])
          : interruptPromise,
        timeoutMs: this.rescueTimeouts.interruptSessionMs,
        onLateError: (error) => {
          this.logger.warn(
            { err: error, agentId },
            "Session interrupt failed after timeout during cancel",
          );
        },
      });

      if (stopEntry?.forcePromise) {
        void interruptPromise.catch(() => undefined);
        try {
          await stopEntry.forcePromise;
          return true;
        } catch {
          return false;
        }
      }

      if (result === "timed_out") {
        this.logger.warn(
          { agentId, timeoutMs: this.rescueTimeouts.interruptSessionMs },
          "Timed out interrupting session during cancel",
        );
        return false;
      }
      return true;
    } catch (error) {
      if (stopEntry?.forcePromise) {
        try {
          await stopEntry.forcePromise;
          return true;
        } catch {
          return false;
        }
      }
      this.logger.error({ err: error, agentId }, "Failed to interrupt session");
      return false;
    } finally {
      if (stopEntry) {
        stopEntry.startForce = null;
      }
    }
  }

  private async forceInterruptSession(session: AgentSession, agentId: string): Promise<void> {
    if (!session.forceInterrupt) return;
    const timeoutMs = Math.max(
      this.rescueTimeouts.interruptSessionMs,
      FORCE_INTERRUPT_RESCUE_TIMEOUT_MS,
    );
    const result = await this.waitWithTimeout({
      operation: session.forceInterrupt(),
      timeoutMs,
      onLateError: (error) => {
        this.logger.warn(
          { err: error, agentId },
          "Session force-interrupt failed after timeout during cancel",
        );
      },
    });
    if (result === "timed_out") {
      this.logger.warn(
        { agentId, timeoutMs },
        "Timed out force-interrupting session during cancel",
      );
      throw new Error(`Timed out force-interrupting agent ${agentId}`);
    }
  }

  getPendingPermissions(agentId: string): AgentPermissionRequest[] {
    const agent = this.requireSessionAgent(agentId);
    return Array.from(agent.pendingPermissions.values());
  }

  private peekPendingPermission(agent: ManagedAgent): AgentPermissionRequest | null {
    const iterator = agent.pendingPermissions.values().next();
    return iterator.done ? null : iterator.value;
  }

  async rewind(agentId: string, messageId: string, mode: RewindMode): Promise<void> {
    // A prompt after runtime collection resumes the stored record on demand; rewind must too,
    // and a runtime collected mid-close must not serve the rewind. History reads keep taking
    // the stored path below without resuming the provider.
    const registry = this.registry;
    if (!this.hasUsableResidentRuntime(agentId) && registry) {
      const record = await registry.get(agentId);
      if (!record) throw new Error(`Unknown agent '${agentId}'`);
      if (record.archivedAt) throw new Error(`Agent is archived: ${agentId}`);
      await ensureAgentLoaded(agentId, {
        agentManager: this,
        agentStorage: registry,
        purpose: "interactive",
        logger: this.logger,
      });
    }
    let agent = this.requireSessionAgent(agentId);
    if (this.historySessions.has(agent.session)) {
      await this.ensureInteractiveSession(agentId);
      agent = this.requireSessionAgent(agentId);
    }
    // An interactive session acquires its rewind lock without yielding: without an active run,
    // the rewind holds the run from its call, so no prompt starts while it reads the history.
    const heldFromCall = this.hasInFlightRun(agentId)
      ? null
      : this.runs.createPendingRun(agentId, { holdsRewind: true });
    const scope: TimelineScope = { agentId };
    let providerMessageId: string;
    // Opening the rewind checks its target is active, before a running turn is canceled for it.
    let intent: TimelineRewindIntent | null = null;
    try {
      await this.reconcilePendingProviderSwitch(agentId);
      agent = this.requireSessionAgent(agentId);
      if (mode !== "files") await this.settleOpenRewind(agent, { judge: false });
      else await this.timeline.assertRewindTargetInActiveSegment(scope, messageId);
      providerMessageId = await this.resolveRewindTarget(agentId, messageId);
      if (mode !== "files") intent = await this.timeline.beginRewind(scope, messageId);
      if (!heldFromCall) await this.cancelAgentRunBefore(agentId, "rewind");
    } catch (error) {
      if (intent) await this.timeline.abandonRewind(scope, intent.id);
      if (heldFromCall) this.runs.settleForegroundRun(agentId, heldFromCall.token);
      throw error;
    }

    const lock = heldFromCall ?? this.runs.createPendingRun(agentId, { holdsRewind: true });
    try {
      this.logger.info(
        { agentId, provider: agent.provider, messageId, mode },
        "agent.rewind.start",
      );
      let outcome: "retired" | "unreported" = "retired";
      try {
        if (intent) {
          outcome = await this.rewindConversation(agent, intent, { providerMessageId, mode });
        } else {
          await invokeRewindCapability(agent.session, { messageId: providerMessageId, mode });
          await this.persistRewoundSession(agent);
        }
      } finally {
        this.runs.settleForegroundRun(agentId, lock.token);
      }
      // Reloading takes the agent's lifecycle lane, so it runs after the rewind releases the run.
      if (outcome === "unreported") await this.settleUnreportedRewind(agent);
      this.logger.info(
        { agentId, provider: agent.provider, messageId, mode },
        "agent.rewind.complete",
      );
    } catch (error) {
      // Native rewind can commit a fork before history refresh fails. Recovery
      // must resume that latest handle rather than the abandoned conversation.
      this.refreshSessionPersistence(agent);
      await this.persistSnapshot(agent);
      this.logger.warn(
        { err: error, agentId, provider: agent.provider, messageId, mode },
        "agent.rewind.failed",
      );
      throw error;
    }
  }

  /**
   * Provider outcome, then the persisted handle, then the retirement. A known failure abandons the
   * rewind; an unknown one leaves it open. An unreported one stays open for the resumed session's
   * history to settle. The provider call is never repeated for one rewind.
   */
  private async rewindConversation(
    agent: ActiveManagedAgent,
    intent: TimelineRewindIntent,
    target: { providerMessageId: string; mode: RewindMode },
  ): Promise<"retired" | "unreported"> {
    const scope: TimelineScope = { agentId: agent.id };
    let result: ConversationRewindResult;
    try {
      result = (await invokeRewindCapability(agent.session, {
        messageId: target.providerMessageId,
        mode: target.mode,
      })) ?? { kind: "at_target" };
    } catch (error) {
      if (error instanceof RewindNotAppliedError) {
        await this.timeline.abandonRewind(scope, intent.id);
        throw error;
      }
      if (error instanceof RewindAppliedError) {
        await this.timeline.recordRewindCut(scope, intent.id, error.cut);
        await this.completeRewind(agent, intent.id);
        throw error.cause ?? error;
      }
      throw new RewindOutcomeUnknownError({ cause: error });
    }
    if (result.kind === "unreported") {
      await this.persistRewoundSession(agent);
      return "unreported";
    }
    await this.timeline.recordRewindCut(scope, intent.id, result);
    await this.completeRewind(agent, intent.id);
    return "retired";
  }

  /**
   * The provider finished the rewind without saying what it removed. Reloading resumes its
   * persisted session, whose replayed prompts settle the open rewind. A session without a
   * persisted handle would resume as a new, empty conversation, which proves nothing.
   */
  private async settleUnreportedRewind(agent: ActiveManagedAgent): Promise<void> {
    if (!agent.persistence) throw new RewindOutcomeUnknownError();
    const { rewind } = await this.trackAgentRegistrationOperation(
      this.runLifecycleMutation(agent.id, () => this.reloadSession(agent.id)),
    );
    if (rewind === "retired") return;
    if (rewind === "abandoned") {
      throw new RewindNotAppliedError(
        "The provider finished the rewind, but its history still contains the message",
      );
    }
    throw new RewindOutcomeUnknownError();
  }

  /** Persists the session the provider now continues, then commits the retirement. */
  private async completeRewind(agent: ActiveManagedAgent, intentId: string): Promise<void> {
    await this.persistRewoundSession(agent);
    const completion = await this.timeline.completeRewind({ agentId: agent.id }, intentId, {
      publish: (commit) => this.publishRetirement(agent.id, commit),
    });
    if (completion.kind === "unpublished") {
      this.logger.error(
        { err: completion.error, agentId: agent.id },
        "Failed to publish committed rewind",
      );
    }
  }

  private async persistRewoundSession(agent: ActiveManagedAgent): Promise<void> {
    // Rewind stages provider events under the run lock; publish its final state directly.
    this.refreshSessionPersistence(agent);
    await this.refreshSessionState(agent, { emit: false });
    await this.persistAndEmitState(agent);
  }

  /**
   * Settles a rewind left open by an earlier failure. A recorded provider outcome is committed
   * without calling the provider again. An unknown one is judged from the prompts the provider's
   * history replays when `judge` is set (a freshly resumed session); otherwise it stays open.
   */
  private async settleOpenRewind(
    agent: ActiveManagedAgent,
    options: { judge: boolean },
  ): Promise<RewindSettlement> {
    const scope: TimelineScope = { agentId: agent.id };
    const intent = (await this.timeline.describe(scope))?.rewind;
    if (!intent) return "none";
    if (intent.cut) {
      await this.completeRewind(agent, intent.id);
      return "retired";
    }
    if (!options.judge) throw new RewindOutcomeUnknownError();
    const verdict = await this.timeline.judgeRewind(
      scope,
      intent.id,
      await this.readProviderPromptIds(agent.session),
    );
    this.logger.info({ agentId: agent.id, intentId: intent.id, verdict }, "agent.rewind.judged");
    if (verdict.kind === "unchanged") {
      await this.timeline.abandonRewind(scope, intent.id);
      return "abandoned";
    }
    if (verdict.kind === "applied") {
      await this.timeline.recordRewindCut(scope, intent.id, verdict.cut);
      await this.completeRewind(agent, intent.id);
      return "retired";
    }
    return "open";
  }

  /** Stored history can hold a rewind an earlier runtime, or an earlier daemon, left open. */
  private async settleStoredRewind(agent: ManagedAgent): Promise<ManagedAgent> {
    if (!(await this.timeline.describe({ agentId: agent.id }))?.rewind) return agent;
    return (await this.settleRewindAfterResume(agent)).agent;
  }

  /**
   * Judges an open rewind from the history of a session that just resumed. The resume itself
   * succeeded; a rewind that still cannot settle stays open and is reported.
   */
  private async settleRewindAfterResume(
    snapshot: ManagedAgent,
  ): Promise<{ agent: ManagedAgent; rewind: RewindSettlement }> {
    let rewind: RewindSettlement = "open";
    try {
      rewind = await this.settleOpenRewind(this.requireSessionAgent(snapshot.id), { judge: true });
    } catch (error) {
      this.logger.warn({ err: error, agentId: snapshot.id }, "agent.rewind.settle_failed");
    }
    return { agent: this.getAgent(snapshot.id) ?? snapshot, rewind };
  }

  /** The prompt ids of the provider's current history, in order. Reads; records nothing. */
  private async readProviderPromptIds(session: AgentSession): Promise<string[]> {
    const ids: string[] = [];
    for await (const event of session.streamHistory()) {
      if (event.type !== "timeline" || event.item.type !== "user_message") continue;
      if (event.item.messageId && ids.at(-1) !== event.item.messageId)
        ids.push(event.item.messageId);
    }
    return ids;
  }

  /** The provider's id for the rewound prompt. Paseo-submitted prompts need its acknowledgement. */
  private async resolveRewindTarget(agentId: string, messageId: string): Promise<string> {
    const submittedRow = await this.timeline.findSubmittedPrompt({ agentId }, messageId);
    if (submittedRow?.item.type !== "user_message" || submittedRow.item.messageId !== messageId) {
      return messageId;
    }
    if (!submittedRow.providerMessageId) {
      throw new Error("Cannot rewind before the provider acknowledges the submitted prompt");
    }
    return submittedRow.providerMessageId;
  }

  /** Keep close, record deletion and history deletion in one lane with opens and metadata edits. */
  async deleteAgent(agentId: string, options?: { caller?: DaemonCaller }): Promise<void> {
    await this.runLifecycleMutation(agentId, () => {
      const registry = this.requireRegistry();
      return this.withTeardownGuard(agentId, async (preClosure) => {
        const live = this.getAgent(agentId);
        const known = live ?? (await registry.get(agentId));
        // Preserve the last durable record across close, including while the provider is draining.
        registry.beginDelete(agentId);
        try {
          if (live) await this.closeAgentRuntime(agentId, undefined, { caller: options?.caller });
          // The record and timeline queues drain their own writes. A global flush here could
          // wait on work queued behind this lifecycle mutation.
          await this.discardRetainedAgentState(agentId, registry);
        } finally {
          registry.abandonDelete(agentId);
        }
        if (known) {
          await this.notifyAgentRemoved(
            {
              id: known.id,
              workspaceId: known.workspaceId,
              internal: known.internal,
              title: ("lifecycle" in known ? known.config.title : known.title) ?? null,
            },
            preClosure,
          );
        }
      });
    });
  }

  async deleteAgentState(agentId: string): Promise<void> {
    await this.discardRetainedAgentState(agentId);
  }

  async notifyAgentRemoved(
    agent: Pick<StoredAgentRecord, "id" | "workspaceId" | "internal" | "title">,
    context?: {
      wasActive?: boolean;
      hasQueuedMessageFrom?: (subscriberAgentId: string) => boolean;
    },
  ): Promise<void> {
    this.runs.discardAgentHistory(agent.id);
    this.dispatch({
      type: "agent_removed",
      agentId: agent.id,
      workspaceId: agent.workspaceId,
      internal: agent.internal === true,
      ...(agent.title !== undefined ? { title: agent.title } : {}),
      ...(context?.wasActive !== undefined ? { wasActive: context.wasActive } : {}),
      ...(context?.hasQueuedMessageFrom
        ? { hasQueuedMessageFrom: context.hasQueuedMessageFrom }
        : {}),
    });
    const callback = this.onAgentRemoved;
    if (!callback) return;
    try {
      await callback(agent.id, {
        ...(agent.title !== undefined ? { title: agent.title } : {}),
        wasActive: context?.wasActive ?? false,
        ...(context?.hasQueuedMessageFrom
          ? { hasQueuedMessageFrom: context.hasQueuedMessageFrom }
          : {}),
      });
    } catch (error) {
      this.logger.warn({ err: error, agentId: agent.id }, "onAgentRemoved callback failed");
    }
  }

  async getLastAssistantMessage(agentId: string, turnId?: string): Promise<string | null> {
    const scope: TimelineScope = { agentId };
    if (!(await this.timeline.describe(scope))) {
      return null;
    }
    return await this.timeline.lastAssistantMessage(scope, turnId);
  }

  private getLastAssistantMessageFromTimeline(
    timeline: readonly AgentTimelineItem[],
  ): string | null {
    return lastAssistantMessageText(timeline.map((item) => ({ item })));
  }

  /** Wait until any in-flight provider switch for `agentId` has finished or failed. */
  async waitForProviderSwitchUnlessAborted(
    agentId: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (!signal) return await this.waitForProviderSwitch(agentId);
    if (signal.aborted) throw createAbortError(signal, "wait_for_agent aborted");
    let onAbort: () => void = () => undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(createAbortError(signal, "wait_for_agent aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([this.waitForProviderSwitch(agentId), aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** Wait for an in-flight provider switch and/or starting foreground run. */
  private async waitForForegroundStart(agentId: string): Promise<void> {
    do {
      await this.waitForProviderSwitch(agentId);
      await this.runs.waitForForegroundStart(agentId);
    } while (this.hasActiveProviderSwitch(agentId));
  }

  /** A provider start has no deadline of its own, so the caller's abort ends the wait for it. */
  private async waitForForegroundStartUnlessAborted(
    agentId: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (!signal) return await this.waitForForegroundStart(agentId);
    if (signal.aborted) throw createAbortError(signal, "wait_for_agent aborted");
    let onAbort: () => void = () => undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(createAbortError(signal, "wait_for_agent aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([this.waitForForegroundStart(agentId), aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  async waitForAgentEvent(
    agentId: string,
    options?: WaitForAgentOptions,
  ): Promise<WaitForAgentResult> {
    if (!this.getAgent(agentId) && !this.hasActiveProviderSwitch(agentId)) {
      throw new Error(`Agent ${agentId} not found`);
    }
    // A provider switch or starting run publishes its running state only once the replacement
    // session is registered and its turn starts. Until then the replayed state below is either
    // absent or the idle state before the run, which would fail or end the wait early.
    await this.waitForForegroundStartUnlessAborted(agentId, options?.signal);
    const snapshot = this.getAgent(agentId);
    if (!snapshot) {
      throw new Error(`Agent ${agentId} not found`);
    }

    const pendingForegroundRun = this.runs.getPendingRun(agentId);
    const hasForegroundTurn =
      Boolean(snapshot.activeForegroundTurnId) || Boolean(pendingForegroundRun);

    const immediatePermission = this.peekPendingPermission(snapshot);
    if (immediatePermission) {
      return {
        status: snapshot.lifecycle,
        permission: immediatePermission,
        lastMessage: await this.getLastAssistantMessage(agentId),
      };
    }

    const initialStatus = snapshot.lifecycle;
    const initialBusy = isStartingOrRunning(initialStatus) || hasForegroundTurn;
    const waitForActive = options?.waitForActive ?? false;
    if (!waitForActive && !initialBusy) {
      return {
        status: initialStatus,
        permission: null,
        lastMessage: await this.getLastAssistantMessage(agentId),
      };
    }
    if (waitForActive && !initialBusy && !hasForegroundTurn) {
      return {
        status: initialStatus,
        permission: null,
        lastMessage: await this.getLastAssistantMessage(agentId),
      };
    }

    if (options?.signal?.aborted) {
      throw createAbortError(options.signal, "wait_for_agent aborted");
    }

    return await new Promise<WaitForAgentResult>((resolvePromise, reject) => {
      // Bug #1 Fix: Check abort signal AGAIN inside Promise constructor
      // to avoid race condition between pre-Promise check and abort listener registration
      if (options?.signal?.aborted) {
        reject(createAbortError(options.signal, "wait_for_agent aborted"));
        return;
      }

      let currentStatus: AgentLifecycleStatus = initialStatus;
      let hasStarted =
        isStartingOrRunning(initialStatus) ||
        Boolean(snapshot.activeForegroundTurnId) ||
        pendingForegroundRun?.start.status === "started";
      let terminalStatusOverride: AgentLifecycleStatus | null = null;
      let finished = false;

      // Bug #3 Fix: Declare unsubscribe and abortHandler upfront so cleanup can reference them
      let unsubscribe: (() => void) | null = null;
      let abortHandler: (() => void) | null = null;

      const cleanup = () => {
        // Clean up subscription
        if (unsubscribe) {
          try {
            unsubscribe();
          } catch {
            // ignore cleanup errors
          }
          unsubscribe = null;
        }

        // Clean up abort listener
        if (abortHandler && options?.signal) {
          try {
            options.signal.removeEventListener("abort", abortHandler);
          } catch {
            // ignore cleanup errors
          }
          abortHandler = null;
        }
      };

      const finish = (permission: AgentPermissionRequest | null) => {
        if (finished) {
          return;
        }
        finished = true;
        cleanup();
        // The status is the one that finished the wait, not whatever arrives while the
        // last message is read.
        const status = currentStatus;
        void this.getLastAssistantMessage(agentId)
          .then((lastMessage) => {
            resolvePromise({
              status,
              permission,
              lastMessage,
            });
            return;
          })
          .catch(reject);
      };

      // Bug #3 Fix: Set up abort handler BEFORE subscription
      // to ensure cleanup handlers exist before callback can fire
      if (options?.signal) {
        abortHandler = () => {
          cleanup();
          reject(createAbortError(options.signal, "wait_for_agent aborted"));
        };
        options.signal.addEventListener("abort", abortHandler, { once: true });
      }

      // Bug #3 Fix: Now subscribe with cleanup handlers already in place
      // This prevents race condition if callback fires synchronously with replayState: true
      unsubscribe = this.subscribe(
        (event) => {
          if (event.type === "agent_state") {
            currentStatus = event.agent.lifecycle;
            const pending = this.peekPendingPermission(event.agent);
            if (pending) {
              finish(pending);
              return;
            }
            if (isStartingOrRunning(event.agent.lifecycle)) {
              hasStarted = true;
              return;
            }
            if (!waitForActive || hasStarted) {
              if (terminalStatusOverride) {
                currentStatus = terminalStatusOverride;
              }
              finish(null);
            }
            return;
          }

          if (event.type === "agent_stream") {
            if (event.event.type === "permission_requested") {
              finish(event.event.request);
              return;
            }
            if (event.event.type === "turn_failed") {
              hasStarted = true;
              terminalStatusOverride = "error";
              return;
            }
            if (event.event.type === "turn_completed") {
              hasStarted = true;
            }
            if (event.event.type === "turn_canceled") {
              hasStarted = true;
            }
          }
        },
        { agentId, replayState: true },
      );
      // The replayed state can finish the wait before `subscribe` returns.
      if (finished) cleanup();
    });
  }

  private async registerSession(
    session: AgentSession,
    openedConfig: AgentSessionConfig,
    agentId: string,
    options: {
      createdAt?: Date;
      updatedAt?: Date;
      lastUserMessageAt?: Date | null;
      labels?: Record<string, string>;
      metadata?: AgentMetadata;
      providerImport?: ProviderImportRegistration;
      persistence?: AgentPersistenceHandle;
      /**
       * Without history in the timeline, import the provider's own history into it before the
       * agent is registered. A failed read leaves the agent unregistered and the timeline absent.
       */
      importMissingHistory?: boolean;
      lastUsage?: AgentUsage;
      storedRuntimeInfo?: AgentRuntimeInfo;
      sessionMetrics?: AgentMetric[];
      lastError?: string;
      lastSettledTurnId?: string | null;
      attention?: AttentionState;
      /**
       * Bringing a known agent back, rather than starting a new one. Its timestamps and
       * attention come from what was already recorded, and installing the session is not
       * activity in it.
       */
      /**
       * The effective options the opening resolved before the session started. Registration
       * starts from these rather than reading the defaults again, which may have been edited
       * while the provider was opening.
       */
      launchedOptions: ProviderOptions;
      restoring?: boolean;
      initialTitle?: string | null;
      previousSessions?: AgentPersistenceHandle[];
      publishWhenReady?: boolean;
      workspaceId?: string;
      owner?: AgentOwner;
      background?: boolean;
      launchEnv?: Record<string, string>;
    },
  ): Promise<ManagedAgent> {
    let registered = false;
    let importedHistory = false;
    try {
      this.assertAcceptingAgentRegistrations();
      const config = this.withOpenedOptions({ config: openedConfig, session });
      const resolvedAgentId = validateAgentId(agentId, "registerSession");
      if (this.agents.has(resolvedAgentId)) {
        throw new Error(`Agent with id ${resolvedAgentId} already exists`);
      }
      const initialPersistedTitle = await this.resolveInitialPersistedTitle(
        resolvedAgentId,
        config,
        options.initialTitle ?? null,
      );

      options.providerImport?.reservation.assertStoresUnchanged();
      const now = new Date();
      // Read history before publishing the agent: a provider failure must leave the
      // session unregistered so the registration catch closes it.
      const timelineInit = await this.initializeAgentTimelineForRegister({
        agentId: resolvedAgentId,
        session,
        now,
        // Nothing about an internal agent is on disk, its history included.
        inMemory: config.internal === true,
        options,
      });

      importedHistory = timelineInit.kind === "imported";

      const managed = this.buildManagedAgentForRegister({
        resolvedAgentId,
        session,
        config,
        effectiveOptions: this.openedEffectiveOptions({
          session,
          launchedOptions: options.launchedOptions,
        }),
        now,
        background: options.background === true,
        options:
          timelineInit.kind === "imported" &&
          timelineInit.sessionMetrics !== undefined &&
          options.sessionMetrics === undefined
            ? { ...options, sessionMetrics: timelineInit.sessionMetrics }
            : options,
      });

      // Children a session replayed are history too, so they are stored before the agent is
      // published: a failure leaves it unregistered, and no live event can get there first.
      const replayedChildren = await this.providerSubagents.applyHistory(
        resolvedAgentId,
        replayedSubagentEvents(session, timelineInit.kind, options.providerImport),
        { settleRunning: true },
      );

      // Archive enumerates live agents before marking the workspace archived.
      // Check after history replay, immediately before the agent becomes visible.
      const publishAgent = () => {
        this.assertAcceptingAgentRegistrations();
        this.runtimeCleanupIdentities.set(session, Object.freeze({ openedAt: Date.now() }));
        this.agents.set(resolvedAgentId, managed);
        registered = true;
      };
      if (options.providerImport) {
        await options.providerImport.reservation.settle({
          validate: options.providerImport.assertWorkspaceActive,
          activate: publishAgent,
        });
      } else {
        publishAgent();
      }
      // The agent now runs this launch, so its plugin open describes the running session.
      this.pluginSessions?.sessionLaunched(resolvedAgentId);
      // Initialize previousStatus to track transitions
      this.previousStatuses.set(resolvedAgentId, managed.lifecycle);
      await this.applyInitialRegisterTimeline(managed, session, timelineInit);
      await this.refreshRuntimeInfo(managed, { emit: false });
      this.assertAgentRegistrationActive(managed);
      await this.persistInitialRegistration({
        managed,
        overrides: buildInitialRegisterPersistOptions(
          initialPersistedTitle,
          options.previousSessions,
        ),
        reservation: options.providerImport?.reservation,
        importedHistory,
      });
      this.assertAgentRegistrationActive(managed);
      if (!options.publishWhenReady) {
        this.emitState(managed, { persist: "changes" });
      }

      await this.refreshSessionState(managed, { emit: false });
      const heldRequests = this.holdToolPolicyRequests(managed);
      this.assertAgentRegistrationActive(managed);
      managed.lifecycle = "idle";
      // Stamping now over a restored timestamp rewrote the workspace's "last used" in the
      // sidebar every time a chat was reopened, because workspace `statusEnteredAt` is
      // re-derived from persisted agent `updatedAt` on every daemon start.
      if (!options.restoring) {
        this.touchUpdatedAt(managed);
      }
      await this.persistSnapshot(managed);
      this.assertAgentRegistrationActive(managed);
      this.emitState(managed, { persist: "changes" });
      for (const update of replayedChildren) {
        this.publishProviderSubagent(update);
      }
      this.subscribeToSession(managed);
      for (const request of heldRequests) {
        const { provider } = request;
        this.enqueueSessionEvent(managed.id, { type: "permission_requested", provider, request });
      }
      await this.drainSessionEvents(managed.id);
      this.assertAgentRegistrationActive(managed);
      return { ...managed };
    } catch (error) {
      if (!registered) {
        if (options.providerImport) {
          await this.discardUnregisteredImport(agentId, { importedHistory });
        }
        if (!(await this.closeUnregisteredSession(session))) {
          options.providerImport?.reservation.retainUnclosed([options.persistence]);
        }
      }
      throw error;
    }
  }

  private async persistInitialRegistration({
    managed,
    overrides,
    reservation,
    importedHistory,
  }: {
    managed: ActiveManagedAgent;
    overrides: SnapshotOverrides | undefined;
    reservation?: ProviderSessionReservation;
    importedHistory: boolean;
  }): Promise<void> {
    const { id: resolvedAgentId } = managed;
    try {
      const persist = () => this.persistSnapshot(managed, overrides);
      if (reservation) {
        await reservation.settle({
          registeringAgent: managed,
          validate: () => this.assertAgentRegistrationActive(managed),
          activate: persist,
        });
      } else {
        await persist();
      }
    } catch (error) {
      if (reservation) {
        // A fresh import has no durable owner yet. Closing normally would write it again.
        await this.runLifecycleMutation(resolvedAgentId, async () => {
          if (this.agents.get(resolvedAgentId) !== managed) return;
          await this.shutdownAgentRuntimeUnlocked(resolvedAgentId);
          await this.discardUnregisteredImport(resolvedAgentId, {
            importedHistory: importedHistory && !(await this.registry?.get(resolvedAgentId)),
          });
        }).catch((err) => {
          this.logger.warn(
            { err, agentId: resolvedAgentId },
            "Failed to clean up imported session",
          );
        });
      }
      throw error;
    }
  }

  private async applyInitialRegisterTimeline(
    managed: ActiveManagedAgent,
    session: AgentSession,
    timelineInit:
      | { kind: "created" }
      | { kind: "kept" }
      | {
          kind: "imported";
          subagents: ProviderSubagentStreamEvent[];
          sessionMetrics?: AgentMetric[];
        },
  ): Promise<void> {
    if (timelineInit.kind === "imported" && timelineInit.subagents.length > 0) {
      await this.applyProviderSubagentHistory(managed.id, timelineInit.subagents, {
        dispatch: false,
      });
    }
    if (session.initialTimeline?.length) {
      // Opening notices belong once on a newly created timeline; imported and kept histories
      // already carry them.
      if (timelineInit.kind === "created") {
        await this.timeline.append(
          { agentId: managed.id },
          projectImportedTimelineEntries(managed.provider, session.initialTimeline),
        );
      }
      this.refreshSessionPersistence(managed);
    }
  }

  private assertAcceptingAgentRegistrations(): void {
    if (!this.acceptingAgentRegistrations) {
      throw new AgentManagerShuttingDownError();
    }
  }

  private assertAgentRegistrationActive(agent: ActiveManagedAgent): void {
    if (!this.acceptingAgentRegistrations || this.agents.get(agent.id) !== agent) {
      throw new AgentManagerShuttingDownError();
    }
  }

  private async closeUnregisteredSession(session: AgentSession): Promise<boolean> {
    try {
      await session.close();
      return true;
    } catch (error) {
      this.logger.warn({ err: error }, "Failed to close unregistered agent session");
      return false;
    }
  }

  private async requireExternalMcpSupport(
    session: AgentSession,
    launchConfig: AgentSessionConfig,
    launchContext: AgentLaunchContext,
    options?: { closeOnFailure?: boolean },
  ): Promise<void> {
    if (
      Object.keys(stripInternalPaseoMcpServer(launchConfig).mcpServers ?? {}).length === 0 ||
      session.capabilities.supportsMcpServers === true
    ) {
      return;
    }
    if (options?.closeOnFailure !== false) {
      await this.closeUnregisteredSession(session);
    }
    throw this.unsupportedMcpError(launchConfig, launchContext);
  }

  private unsupportedMcpError(config: AgentSessionConfig, context: AgentLaunchContext): Error {
    const owners = [...new Set(Object.values(context.mcpServerOwners ?? {}))];
    const source = owners.length ? ` (plugin ${owners.join(", ")})` : "";
    return new Error(`Provider '${config.provider}' does not support MCP servers${source}`);
  }

  private assertVoiceSpeakSupportIfRequired(
    session: AgentSession,
    launchConfig: AgentSessionConfig,
    launchContext: AgentLaunchContext,
    options?: { requireVoiceSpeak?: boolean },
  ): void {
    if (!options?.requireVoiceSpeak) {
      return;
    }
    const hasNativeSpeak = launchContext.paseoTools?.tools.has("speak") === true;
    const hasMcpSpeak =
      Boolean(launchConfig.mcpServers?.[PASEO_MCP_SERVER_NAME]) &&
      supportsHttpMcpServers(session.capabilities);
    if (hasNativeSpeak || hasMcpSpeak) {
      return;
    }
    throw new Error(
      `Voice mode is unavailable for provider '${launchConfig.provider}': the session does not expose Paseo's 'speak' tool (requires native Paseo tool support or HTTP MCP server support).`,
    );
  }

  /** Initializes or preserves the agent timeline before registration. */
  private async initializeAgentTimelineForRegister(params: {
    agentId: string;
    session: AgentSession;
    now: Date;
    inMemory: boolean;
    options:
      | {
          providerImport?: ProviderImportRegistration;
          persistence?: AgentPersistenceHandle;
          importMissingHistory?: boolean;
          createdAt?: Date;
          updatedAt?: Date;
        }
      | undefined;
  }): Promise<
    | { kind: "created" }
    | { kind: "kept" }
    | { kind: "imported"; subagents: ProviderSubagentStreamEvent[]; sessionMetrics?: AgentMetric[] }
  > {
    const { agentId, session, now, inMemory, options } = params;
    const scope: TimelineScope = { agentId };
    if (options?.providerImport) {
      const result = await this.timeline.importHistory(scope, options.providerImport.history, {
        timestamp: (options.updatedAt ?? options.createdAt ?? now).toISOString(),
        inMemory,
      });
      return result.kind === "imported" ? { kind: "imported", subagents: [] } : { kind: "kept" };
    }
    if (await this.timeline.describe(scope)) return { kind: "kept" };
    if (!options?.importMissingHistory) {
      await this.timeline.create(scope, { timestamp: now.toISOString() }, { inMemory });
      return { kind: "created" };
    }
    const history = await this.readProviderHistory(session.streamHistory());
    const result = await this.timeline.importHistory(scope, history.entries, {
      timestamp: now.toISOString(),
      inMemory,
    });
    return result.kind === "imported"
      ? {
          kind: "imported",
          subagents: history.subagents,
          ...(history.sessionMetrics !== undefined
            ? { sessionMetrics: history.sessionMetrics }
            : {}),
        }
      : { kind: "kept" };
  }

  /**
   * Reads a provider history to its end before anything is written, so a stream that fails
   * halfway changes nothing.
   */
  private async readProviderHistory(
    stream: AsyncIterable<AgentStreamEvent>,
  ): Promise<ProviderHistory> {
    const history: ProviderHistory = { entries: [], subagents: [], replies: [] };
    // Finds the footer row a replayed turn's stats belong on, by the same rule live turns use.
    const projection = new TimelineProjection();
    for await (const rawEvent of stream) {
      const event = limitAgentStreamEventContent(rawEvent);
      if (event.type === "provider_subagent") {
        history.subagents.push(event);
      } else if (event.type === "timeline") {
        if (
          event.historyReply &&
          event.item.type === "assistant_message" &&
          event.item.messageId === event.historyReply.messageId
        ) {
          history.replies.push(event.historyReply);
        }
        for (const item of projectAgentMessages(event.item)) {
          history.entries.push(toTimelineEntry({ ...event, item }));
          projection.append({
            seq: history.entries.length,
            timestamp: event.timestamp ?? "",
            item,
          });
        }
      } else if (event.type === "turn_completed") {
        const metrics = sanitizeAgentMetrics(event.metrics);
        if (metrics.length > 0) {
          const footer = projection.stampTurnMetrics(metrics);
          if (footer) {
            history.entries[footer.seqEnd - 1] = {
              ...history.entries[footer.seqEnd - 1],
              turnMetrics: metrics,
            };
          }
        }
      } else if (event.type === "session_metrics_updated") {
        history.sessionMetrics = sanitizeAgentMetrics(event.metrics);
      }
    }
    return history;
  }

  private async applyProviderSubagentHistory(
    agentId: string,
    events: readonly ProviderSubagentStreamEvent[],
    options: { dispatch: boolean },
  ): Promise<void> {
    for (const update of await this.providerSubagents.applyHistory(agentId, events)) {
      if (options.dispatch) this.dispatch({ type: "provider_subagent", event: update });
    }
  }

  private buildManagedAgentForRegister(params: {
    resolvedAgentId: string;
    session: AgentSession;
    config: AgentSessionConfig;
    effectiveOptions: ProviderOptions;
    now: Date;
    background: boolean;
    options:
      | {
          createdAt?: Date;
          updatedAt?: Date;
          lastUserMessageAt?: Date | null;
          labels?: Record<string, string>;
          metadata?: AgentMetadata;
          lastUsage?: AgentUsage;
          storedRuntimeInfo?: AgentRuntimeInfo;
          sessionMetrics?: AgentMetric[];
          lastError?: string;
          lastSettledTurnId?: string | null;
          attention?: AttentionState;
          persistence?: AgentPersistenceHandle;
          workspaceId?: string;
          owner?: AgentOwner;
          launchEnv?: Record<string, string>;
        }
      | undefined;
  }): ActiveManagedAgent {
    const { resolvedAgentId, session, config, effectiveOptions, now, options = {} } = params;
    return {
      id: resolvedAgentId,
      provider: config.provider,
      cwd: config.cwd,
      workspaceId: options.workspaceId,
      owner: options.owner,
      launchEnv: options.launchEnv,
      session,
      capabilities: { ...session.capabilities },
      capabilitiesLoaded: false,
      config,
      // What the session opened with. Provider defaults edited later reach it when it next opens.
      effectiveOptions,
      runtimeInfo: this.historySessions.has(session) ? options.storedRuntimeInfo : undefined,
      lifecycle: "initializing",
      createdAt: options.createdAt ?? now,
      updatedAt: options.updatedAt ?? now,
      availableModes: [],
      availableModesLoaded: false,
      commands: undefined,
      currentModeId: null,
      pendingPermissions: new Map<string, AgentPermissionRequest>(),
      pendingPermissionTurnIds: new Map<string, string>(),
      bufferedPermissionResolutions: new Map(),
      inFlightPermissionResponses: new Set(),
      policyAnsweredPermissions: new Set(),
      pendingTurnClaim: null,
      activeForegroundTurnId: null,
      activeTurnId: null,
      activeTurnStartedAt: null,
      turnCallers: new Map<string, DaemonCaller>(),
      permissionCallers: new Map<string, DaemonCaller>(),
      foregroundTurnWaiters: new Set<ForegroundTurnWaiter>(),
      finalizedForegroundTurnIds: new Set<string>(),
      unsubscribeSession: null,
      persistence: normalizePersistenceForConfig(
        options.persistence ?? session.describePersistence(),
        config,
      ),
      lastUserMessageAt: options.lastUserMessageAt ?? null,
      lastUsage: options.lastUsage,
      sessionMetrics: options.sessionMetrics,
      lastError: options.lastError,
      lastSettledTurnId: options.lastSettledTurnId ?? null,
      attention: resolveInitialAttention(options.attention),
      internal: config.internal ?? false,
      background: params.background,
      ...agentEntityData(options),
    } as ActiveManagedAgent;
  }

  private async prepareAgentForClosure(
    agent: LiveManagedAgent,
    cancelReason: string,
  ): Promise<ManagedAgentClosed> {
    this.agentStreamCoalescer.flushAndDiscard(agent.id);
    // The flushed output belongs before the closed state.
    await this.timeline.settled({ agentId: agent.id });
    this.agents.delete(agent.id);
    this.timeline.forgetResidentSizes(agent.id);
    this.previousStatuses.delete(agent.id);
    if (agent.unsubscribeSession) {
      agent.unsubscribeSession();
      agent.unsubscribeSession = null;
    }
    this.runs.cancelWaiters(agent, (turnId) => ({
      type: "turn_canceled",
      provider: agent.provider,
      reason: cancelReason,
      turnId,
    }));
    this.runs.clearAgentRun(agent.id);
    return {
      ...agent,
      lifecycle: "closed",
      session: null,
      activeForegroundTurnId: null,
      activeTurnId: null,
      activeTurnStartedAt: null,
      turnCallers: new Map(),
      permissionCallers: new Map(),
      pendingPermissions: new Map(),
      pendingPermissionTurnIds: new Map(),
      bufferedPermissionResolutions: new Map(),
      inFlightPermissionResponses: new Set(),
      policyAnsweredPermissions: new Set(),
      pendingTurnClaim: null,
      foregroundTurnWaiters: new Set(),
      finalizedForegroundTurnIds: new Set(),
      unsubscribeSession: null,
    };
  }

  private async discardRetainedAgentState(agentId: string, registry?: AgentStorage): Promise<void> {
    const removed = registry
      ? await registry.remove(agentId, (deleteRecord) =>
          this.providerSubagents.deleteParent(agentId, deleteRecord),
        )
      : await this.providerSubagents.deleteParent(agentId);
    this.discardRuntimeState(agentId);
    for (const event of removed) this.publishProviderSubagent(event);
  }

  /** What a previous session of the agent left in this process; its saved history stays. */
  private discardRuntimeState(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (agent) {
      agent.turnCallers.clear();
      agent.permissionCallers.clear();
    }
    this.paseoToolPolicies.delete(agentId);
    this.detachPluginTools(agentId);
    this.mcpTokenRegistry.revoke(agentId);
    this.clearProviderBackgroundWork(agentId);
    this.runs.discardAgentHistory(agentId);
  }

  private emitClosedAgent(
    agent: ManagedAgentClosed,
    options?: { emitState?: boolean; caller?: DaemonCaller },
  ): void {
    if (options?.emitState !== false) {
      // The path that closed the agent stores it.
      this.emitState(agent, { persist: "changes" });
    }
    if (!agent.internal) {
      this.pluginLifecycle?.emit(
        "agent.close.after",
        {
          agent: describeHookAgent({ ...agent, title: agent.config.title }),
        },
        options?.caller,
      );
    }
  }
  private subscribeToSession(agent: ActiveManagedAgent): void {
    if (agent.unsubscribeSession) {
      return;
    }
    const agentId = agent.id;
    const unsubscribe = agent.session.subscribe(
      (event, delivery) => this.enqueueSessionEvent(agentId, event, delivery),
      { timelineOwner: true },
    );
    agent.unsubscribeSession = unsubscribe;
  }

  private enqueueSessionEvent(
    agentId: string,
    event: AgentStreamEvent,
    delivery?: TimelineDelivery,
  ): void {
    this.logger.trace(
      {
        agentId,
        provider: event.provider,
        sessionId: this.agents.get(agentId)?.persistence?.sessionId ?? undefined,
        turnId: getAgentStreamEventTurnId(event),
        event,
      },
      "agent.manager.enqueue",
    );
    const steerBarrier = this.steerEventBarriers.get(agentId);
    if (steerBarrier) {
      steerBarrier.events.push({ event, delivery });
      return;
    }
    const pendingRun = this.runs.getPendingRun(agentId);
    if (pendingRun?.start.status === "pending") {
      // Rewinds never start a turn. Permission requests can block the rewind, and
      // subagent updates belong to children of turns that already started.
      if (
        pendingRun.holdsRewind &&
        (event.type === "permission_requested" || event.type === "provider_subagent")
      ) {
        this.enqueueSessionQueueItem(agentId, { kind: "event", event, delivery });
        return;
      }
      pendingRun.stagedEvents.push({ event, delivery });
      return;
    }
    this.enqueueSessionQueueItem(agentId, { kind: "event", event, delivery });
  }

  private enqueueSessionQueueItem(agentId: string, item: SessionEventQueueItem): void {
    let queue = this.sessionEventQueues.get(agentId);
    if (!queue) {
      queue = [];
      this.sessionEventQueues.set(agentId, queue);
    }
    queue.push(item);
    if (this.sessionEventTails.has(agentId)) {
      return;
    }
    const pump = Promise.resolve().then(() => this.pumpSessionEventQueue(agentId));
    this.sessionEventTails.set(agentId, pump);
    this.trackBackgroundTask(pump);
  }

  private takeProviderSubagentTimelineBatch(
    queue: SessionEventQueueItem[],
    provider: AgentProvider,
    subagentId: string,
    first: { item: AgentTimelineItem; timestamp?: string },
  ): Array<{ item: AgentTimelineItem; timestamp?: string }> {
    const batch = [first];
    while (batch.length < MAX_PROVIDER_SUBAGENT_TIMELINE_BATCH && queue.length > 0) {
      const next = queue[0];
      if (
        next.kind !== "event" ||
        next.event.type !== "provider_subagent" ||
        next.event.provider !== provider ||
        next.event.event.type !== "timeline" ||
        next.event.event.id !== subagentId
      ) {
        break;
      }
      queue.shift();
      batch.push({ item: next.event.event.item, timestamp: next.event.event.timestamp });
    }
    return batch;
  }

  private async dispatchQueuedEvent(
    agentId: string,
    current: ActiveManagedAgent,
    { event, delivery }: SessionEvent,
    queue: SessionEventQueueItem[],
  ): Promise<void> {
    if (event.type === "provider_subagent" && event.event.type === "timeline") {
      const batch = this.takeProviderSubagentTimelineBatch(queue, event.provider, event.event.id, {
        item: event.event.item,
        timestamp: event.event.timestamp,
      });
      const updates = await this.providerSubagents.applyTimelineBatch(
        current.id,
        event.provider,
        event.event.id,
        batch,
      );
      for (const update of updates) {
        this.publishProviderSubagent(update);
      }
      return;
    }
    this.logger.trace(
      {
        agentId,
        provider: event.provider,
        sessionId: current.persistence?.sessionId ?? undefined,
        turnId: getAgentStreamEventTurnId(event),
        event,
      },
      "agent.manager.dequeue",
    );
    await this.dispatchSessionEvent(current, event, delivery);
  }

  private async pumpSessionEventQueue(agentId: string): Promise<void> {
    try {
      while (true) {
        const queue = this.sessionEventQueues.get(agentId);
        if (!queue || queue.length === 0) {
          this.sessionEventQueues.delete(agentId);
          return;
        }
        const head = queue.shift()!;
        if (head.kind === "barrier") {
          await head.wait.catch(() => undefined);
          continue;
        }
        const current = this.agents.get(agentId);
        if (!current || current.session == null) {
          continue;
        }
        try {
          await this.dispatchQueuedEvent(agentId, current, head, queue);
        } catch (err) {
          this.logger.error(
            { err, agentId, eventType: head.event.type },
            "Failed to process session event",
          );
        }
      }
    } finally {
      const remaining = this.sessionEventQueues.get(agentId);
      if (!remaining || remaining.length === 0) {
        this.sessionEventQueues.delete(agentId);
        this.sessionEventTails.delete(agentId);
      } else {
        const nextPump = Promise.resolve().then(() => this.pumpSessionEventQueue(agentId));
        this.sessionEventTails.set(agentId, nextPump);
        this.trackBackgroundTask(nextPump);
      }
    }
  }

  /**
   * Provider mutations may synchronously emit config events that are processed through the
   * asynchronous session queue. Apply those events before committing the mutation's explicit
   * manager state so call order remains authoritative.
   */
  private async drainSessionEvents(agentId: string): Promise<void> {
    while (true) {
      const tail = this.sessionEventTails.get(agentId);
      if (!tail) {
        return;
      }
      await tail;
      if (this.sessionEventTails.get(agentId) === tail) {
        return;
      }
    }
  }

  private async dispatchSessionEvent(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
    delivery?: TimelineDelivery,
  ): Promise<void> {
    if (event.type === "provider_subagent") {
      const write = this.providerSubagents.apply(agent.id, event.provider, event.event);
      const starting = event.event.type === "upsert" && event.event.status === "running";
      if (starting) this.pendingProviderStarts.add(write);
      let update;
      try {
        update = await write;
        if (update && starting) this.markProviderSubagentRunning(agent.id, event.event.id);
      } finally {
        if (starting) this.pendingProviderStarts.delete(write);
      }
      if (!update) return;
      this.publishProviderSubagent(update);
      return;
    }
    if (event.type === "usage_observed") {
      for (const listener of this.usageListeners) listener(agent.id, event);
      return;
    }
    if (event.type === "command_finished") {
      this.refreshWorkspaceAfterCommand(agent.id, event.command);
      return;
    }
    if (event.type === "background_work") {
      const items =
        event.items === null
          ? this.backgroundWork.clear(agent.id)
          : this.backgroundWork.apply(agent.id, event.items);
      this.publishBackgroundWork(agent.id, items);
      return;
    }
    // Resolve notice membership before selecting the foreground run's waiters.
    if (event.type === "timeline" && event.item.type === "notification") {
      event = attachManagedTurnIdentity(agent, event, false).event;
    }
    const turnId = getAgentStreamEventTurnId(event);
    const matchingWaiters = this.runs.getMatchingWaiters(agent, turnId);
    this.logger.trace(
      {
        agentId: agent.id,
        provider: event.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId,
        matchingWaiterCount: matchingWaiters.length,
        event,
      },
      "agent.manager.dispatch_session_event",
    );

    const shouldNotifyWaiters = await this.handleStreamEvent(agent, event, { delivery });

    if (!shouldNotifyWaiters) {
      return;
    }

    this.runs.notifyWaiters(matchingWaiters, event, {
      terminal: isTurnTerminalEvent(event),
    });
    this.logger.trace(
      {
        agentId: agent.id,
        provider: event.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId,
        notifiedWaiterCount: matchingWaiters.length,
        terminal: isTurnTerminalEvent(event),
        event,
      },
      "agent.manager.notify_waiters",
    );
  }

  private async resolveInitialPersistedTitle(
    agentId: string,
    config: AgentSessionConfig,
    fallbackTitle: string | null,
  ): Promise<string | null> {
    const existing = await this.registry?.get(agentId);
    if (existing) {
      return existing.title ?? null;
    }
    const explicitTitle =
      typeof config.title === "string" && config.title.trim().length > 0
        ? config.title.trim()
        : null;
    return explicitTitle ?? fallbackTitle;
  }

  /** Stores the agent, then publishes it without storing it a second time. */
  private async persistAndEmitState(
    agent: ManagedAgent,
    options?: SnapshotOverrides,
  ): Promise<void> {
    await this.persistSnapshot(agent, options);
    this.emitState(agent, { persist: "changes" });
  }

  private async persistSnapshot(agent: ManagedAgent, options?: SnapshotOverrides): Promise<void> {
    this.syncControls(agent);
    await this.writeSnapshot(agent, options);
  }

  /** Stores the agent as it is. `persistSnapshot` reads the session's controls first. */
  private async writeSnapshot(agent: ManagedAgent, options?: SnapshotOverrides): Promise<void> {
    if (!this.registry || agent.internal) {
      if (options?.pendingFields) {
        Object.assign(agent, options.pendingFields);
        this.touchUpdatedAt(agent);
      }
      return;
    }
    await this.registry.applySnapshot(agent, options);
  }

  private requireRegistry(): AgentStorage {
    if (!this.registry) {
      throw new Error("Agent storage unavailable");
    }
    return this.registry;
  }

  /**
   * Provider-side mode switches (ACP current_mode_update, in-session
   * commands, permission-driven transitions) must land in config.modeId too —
   * reloadAgentSession and the persisted record derive the resumed session's
   * mode from it, so leaving it stale silently downgrades the mode on resume.
   */
  private applyObservedMode(agent: ActiveManagedAgent, modeId: string | null): void {
    agent.currentModeId = modeId;
    if (modeId != null) {
      agent.config.modeId = modeId;
    }
  }

  private async refreshSessionState(
    agent: ActiveManagedAgent,
    options?: { emit?: boolean },
  ): Promise<void> {
    const isHistorySession = this.historySessions.has(agent.session);
    if (!isHistorySession) {
      agent.capabilities = { ...agent.session.capabilities };
      agent.capabilitiesLoaded = true;
    }

    try {
      const modes = await agent.session.getAvailableModes();
      agent.availableModes = modes;
      if (!isHistorySession) {
        agent.availableModesLoaded = true;
      }
    } catch {
      // Keep existing availableModes and loaded state on transient refresh errors.
    }

    try {
      this.applyObservedMode(agent, await agent.session.getCurrentMode());
    } catch {
      agent.currentModeId = null;
    }

    try {
      const pending = agent.session.getPendingPermissions();
      const pendingIds = new Set(pending.map((request) => request.id));
      agent.pendingPermissions = new Map(pending.map((request) => [request.id, request]));
      for (const requestId of agent.pendingPermissionTurnIds.keys()) {
        if (!pendingIds.has(requestId)) {
          agent.pendingPermissionTurnIds.delete(requestId);
        }
      }
    } catch {
      agent.pendingPermissions.clear();
      agent.pendingPermissionTurnIds.clear();
    }

    this.syncControls(agent);
    await this.refreshRuntimeInfo(agent, options);
  }

  private async refreshRuntimeInfo(
    agent: ActiveManagedAgent,
    options?: { emit?: boolean },
  ): Promise<void> {
    // A history reader has no new runtime settings to replace the saved snapshot.
    if (this.historySessions.has(agent.session) && agent.runtimeInfo) return;
    try {
      const newInfo = await agent.session.getRuntimeInfo();
      const changed =
        newInfo.model !== agent.runtimeInfo?.model ||
        newInfo.thinkingOptionId !== agent.runtimeInfo?.thinkingOptionId ||
        newInfo.sessionId !== agent.runtimeInfo?.sessionId ||
        newInfo.modeId !== agent.runtimeInfo?.modeId;
      agent.runtimeInfo = newInfo;
      if (!agent.persistence && newInfo.sessionId) {
        agent.persistence = normalizePersistenceForConfig(
          { provider: agent.provider, sessionId: newInfo.sessionId },
          agent.config,
        );
      }
      // Emit state if runtimeInfo changed so clients get the updated model
      if (changed && options?.emit !== false) {
        this.emitState(agent);
      }
    } catch {
      // Keep existing runtimeInfo if refresh fails.
    }
  }

  private notifyForegroundTurnWaiters(agentId: string, event: AgentStreamEvent): void {
    const turnId = getAgentStreamEventTurnId(event);
    if (turnId == null) {
      return;
    }

    const agent = this.agents.get(agentId);
    if (!agent) {
      return;
    }

    this.runs.notifyAgentWaiters(agent, event);
    this.logger.trace(
      {
        agentId,
        provider: event.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId,
        event,
      },
      "agent.manager.notify_waiters.coalesced",
    );
  }

  private async handleStreamEvent(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
    options?: HandleStreamEventOptions,
  ): Promise<boolean> {
    event = limitAgentStreamEventContent(event);
    const identified = attachManagedTurnIdentity(agent, event, options?.fromHistory === true);
    event = identified.event;
    const eventTurnId = identified.turnId;
    const isForegroundEvent = agent.activeForegroundTurnId === eventTurnId;
    this.traceHandleStreamEventStart(agent, event, eventTurnId, isForegroundEvent);
    if (
      eventTurnId &&
      isTurnTerminalEvent(event) &&
      this.runs.hasFinalizedTurn(agent, eventTurnId) &&
      this.runs.getTurnId(agent.id) !== eventTurnId
    ) {
      return false;
    }

    if (!options?.fromHistory) {
      if (streamEventRecordsActivity({ event, lifecycle: agent.lifecycle })) {
        this.touchUpdatedAt(agent);
      }
      if (this.agentStreamCoalescer.handle(agent.id, event)) {
        this.traceCoalescerBuffered(agent, event, eventTurnId);
        return false;
      }
      this.agentStreamCoalescer.flushFor(agent.id);
      // A flushed chunk is committed and published before this event, e.g. a terminal status.
      await this.timeline.settled({ agentId: agent.id });
    }

    const streamCaller = this.captureStreamEventCaller(
      agent,
      event,
      eventTurnId,
      options?.fromHistory === true,
    );
    let terminalDisposition: ActiveTurnTerminalDisposition = "untracked";
    if (isTurnTerminalEvent(event)) {
      terminalDisposition = this.applyActiveTurnTerminal(
        agent,
        eventTurnId,
        options?.fromHistory === true,
      );
    }

    const flags: StreamEventFlags = { shouldDispatchEvent: true, shouldNotifyWaiters: true };

    event = await this.recordStreamEvent({
      agent,
      event,
      options,
      isForegroundEvent,
      eventTurnId,
      terminalDisposition,
      flags,
    });

    this.finishStreamEvent({
      agent,
      event,
      options,
      isForegroundEvent,
      eventTurnId,
      terminalDisposition,
      flags,
      streamCaller,
    });

    this.traceHandleStreamEventEnd(agent, event, eventTurnId, flags);

    return flags.shouldNotifyWaiters;
  }

  private finishStreamEvent(
    params: StreamEventDispatch & {
      streamCaller: DaemonCaller | undefined;
    },
  ): void {
    const {
      agent,
      event,
      options,
      isForegroundEvent,
      eventTurnId,
      terminalDisposition,
      flags,
      streamCaller,
    } = params;
    let wakeQueuedFollowUp = false;
    if (isTurnTerminalEvent(event)) {
      wakeQueuedFollowUp = this.finalizeStreamTurn({
        agent,
        event,
        options,
        isForegroundEvent,
        eventTurnId,
        terminalDisposition,
      });
    }
    if (
      event.type === "turn_completed" &&
      !options?.fromHistory &&
      terminalDisposition !== "stale"
    ) {
      this.populateSessionCommandsOnce(agent);
    }
    if (!options?.fromHistory && flags.shouldDispatchEvent) {
      this.dispatchStream(agent.id, this.withNextTurnPending(agent, event), {
        timestamp: new Date().toISOString(),
        caller: flags.caller ?? streamCaller,
      });
    }
    if (wakeQueuedFollowUp) {
      this.queuedFollowUpHook?.onForegroundTurnFinalized(agent.id);
    }
  }

  private withNextTurnPending(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
  ): AgentStreamEvent {
    if (
      agent.pendingTurnClaim !== null &&
      (event.type === "turn_completed" || event.type === "turn_canceled")
    ) {
      return { ...event, nextTurnPending: true };
    }
    return event;
  }

  private finalizeStreamTurn(
    params: Omit<StreamEventDispatch, "flags" | "event"> & { event: TurnTerminalEvent },
  ): boolean {
    const { agent, event, options, isForegroundEvent, eventTurnId, terminalDisposition } = params;
    // Keep the idle transition next to its state emission. A runtime refresh during the
    // timeline write must not publish the finish before we can supply its turn ID.
    if (
      (event.type === "turn_completed" || event.type === "turn_canceled") &&
      terminalDisposition !== "stale" &&
      !isForegroundEvent &&
      !agent.activeForegroundTurnId &&
      agent.lifecycle !== "idle" &&
      agent.pendingTurnClaim !== "replacement"
    ) {
      (agent as ActiveManagedAgent).lifecycle = agent.historySaveError ? "error" : "idle";
    }

    if (options?.fromHistory) return false;
    const settledTurnId =
      terminalDisposition !== "stale" ? (eventTurnId ?? randomUUID()) : undefined;
    if (settledTurnId) {
      agent.lastSettledTurnId = settledTurnId;
    }
    this.runs.settleTerminalRun(agent.id, eventTurnId, settledTurnId);
    const outcome = { type: event.type, turnId: eventTurnId };
    if (isForegroundEvent) {
      return this.finalizeForegroundTurn(agent, outcome);
    }
    if (terminalDisposition !== "stale" && !agent.activeForegroundTurnId) {
      // Publish autonomous readiness only after the tracked run has settled.
      this.emitState(agent, { outcome });
    }
    return false;
  }

  private traceHandleStreamEventStart(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
    turnId: string | undefined,
    isForegroundEvent: boolean,
  ): void {
    this.logger.trace(
      {
        agentId: agent.id,
        provider: event.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
        isForegroundEvent,
        event,
      },
      "agent.manager.handle_stream_event.start",
    );
  }

  private traceCoalescerBuffered(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
    turnId: string | undefined,
  ): void {
    this.logger.trace(
      {
        agentId: agent.id,
        provider: event.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId,
        event,
      },
      "agent.manager.coalescer.buffer",
    );
  }

  private traceHandleStreamEventEnd(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
    turnId: string | undefined,
    flags: StreamEventFlags,
  ): void {
    this.logger.trace(
      {
        agentId: agent.id,
        provider: event.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
        shouldDispatchEvent: flags.shouldDispatchEvent,
        shouldNotifyWaiters: flags.shouldNotifyWaiters,
        event,
      },
      "agent.manager.handle_stream_event.end",
    );
  }

  private onStreamModeChanged(
    agent: ActiveManagedAgent,
    event: Extract<AgentStreamEvent, { type: "mode_changed" }>,
    flags: StreamEventFlags,
  ): void {
    this.applyObservedMode(agent, event.currentModeId);
    agent.availableModes = event.availableModes;
    if (!this.historySessions.has(agent.session)) {
      agent.availableModesLoaded = true;
    }
    if (agent.runtimeInfo) {
      agent.runtimeInfo = { ...agent.runtimeInfo, modeId: event.currentModeId };
    }
    this.refreshSessionPersistence(agent);
    flags.shouldDispatchEvent = false;
    this.emitState(agent);
  }

  private onStreamOptionsChanged(params: {
    agent: ActiveManagedAgent;
    patch: ProviderOptionsPatch;
    flags: StreamEventFlags;
  }): void {
    const { agent, patch, flags } = params;
    this.storeOptionsPatch({ agent, patch });
    this.updateEffectiveOptions({ agent, sent: {}, reported: patch });
    flags.shouldDispatchEvent = false;
    this.emitState(agent);
  }

  private onStreamThinkingOptionChanged(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "thinking_option_changed" }>;
    flags: StreamEventFlags;
  }): void {
    const { agent, event, flags } = params;
    agent.config.thinkingOptionId = event.thinkingOptionId ?? undefined;
    if (agent.runtimeInfo) {
      agent.runtimeInfo = {
        ...agent.runtimeInfo,
        thinkingOptionId: event.thinkingOptionId,
      };
    }
    flags.shouldDispatchEvent = false;
    this.emitState(agent);
  }

  /**
   * Applies the event by type, then stamps a completed turn's metrics, returning the event as
   * stamped. A live terminal event still ends the turn when its record fails to write.
   * In that case, the failure is logged.
   */
  private async recordStreamEvent(params: StreamEventDispatch): Promise<AgentStreamEvent> {
    const { agent, options, eventTurnId, terminalDisposition } = params;
    const event = withTurnMetrics(params);
    try {
      await this.dispatchStreamEventByType({ ...params, event });
      if (event.type === "turn_completed" && event.metrics && terminalDisposition !== "stale") {
        await this.timeline.stampTurnMetrics({ agentId: agent.id }, event.metrics, {
          turnId: event.turnId,
        });
      }
    } catch (error) {
      if (options?.fromHistory || !isTurnTerminalEvent(event)) throw error;
      this.logger.error(
        { err: error, agentId: agent.id, turnId: eventTurnId, eventType: event.type },
        "Failed to record how the turn ended",
      );
    }
    return event;
  }

  private dispatchStreamEventByType(params: StreamEventDispatch): Promise<void> | undefined {
    const { agent, event, options, isForegroundEvent, eventTurnId, terminalDisposition, flags } =
      params;
    switch (event.type) {
      case "thread_started":
        this.onStreamThreadStarted(agent);
        return undefined;
      case "usage_updated":
        agent.lastUsage = event.usage;
        this.emitState(agent);
        return undefined;
      case "session_metrics_updated":
        // Clients read these from the agent snapshot; the event itself is not on the wire.
        agent.sessionMetrics = sanitizeAgentMetrics(event.metrics);
        flags.shouldDispatchEvent = false;
        this.emitState(agent);
        return undefined;
      case "mode_changed":
        this.onStreamModeChanged(agent, event, flags);
        return undefined;
      case "model_changed":
        agent.runtimeInfo = event.runtimeInfo;
        agent.config.model = event.runtimeInfo.model ?? agent.config.model;
        if (!agent.persistence && event.runtimeInfo.sessionId) {
          agent.persistence = normalizePersistenceForConfig(
            { provider: agent.provider, sessionId: event.runtimeInfo.sessionId },
            agent.config,
          );
        }
        this.applyObservedMode(agent, event.runtimeInfo.modeId ?? agent.currentModeId);
        flags.shouldDispatchEvent = false;
        this.emitState(agent);
        return undefined;
      case "thinking_option_changed":
        this.onStreamThinkingOptionChanged({ agent, event, flags });
        return undefined;
      case "options_changed":
        this.onStreamOptionsChanged({ agent, patch: event.patch, flags });
        return undefined;
      case "timeline":
        return this.onStreamTimelineEvent({ agent, event, options, flags });
      case "turn_completed":
        this.onStreamTurnCompleted({
          agent,
          event,
          eventTurnId,
          terminalDisposition,
        });
        return undefined;
      case "turn_failed":
        return this.onStreamTurnFailed({
          agent,
          event,
          eventTurnId,
          isForegroundEvent,
          terminalDisposition,
          options,
        });
      case "turn_canceled":
        this.onStreamTurnCanceled({
          agent,
          event,
          eventTurnId,
          terminalDisposition,
          options,
        });
        return undefined;
      case "turn_started":
        this.onStreamTurnStarted({ agent, eventTurnId, isForegroundEvent, flags });
        return undefined;
      case "permission_requested":
        return this.onStreamPermissionRequested({ agent, event, eventTurnId, options, flags });
      case "permission_resolved":
        this.onStreamPermissionResolved({ agent, event, eventTurnId, options, flags });
        return undefined;
      default:
        return undefined;
    }
  }

  private onStreamThreadStarted(agent: ActiveManagedAgent): void {
    const previousSessionId = agent.persistence?.sessionId ?? null;
    this.refreshSessionPersistence(agent);
    if (agent.persistence?.sessionId !== previousSessionId) {
      this.emitState(agent);
    }
    void this.refreshRuntimeInfo(agent);
  }

  private refreshSessionPersistence(agent: ActiveManagedAgent): void {
    const handle = agent.session.describePersistence();
    if (handle) {
      agent.persistence = normalizePersistenceForConfig(handle, agent.config);
    }
  }

  private async onStreamTimelineEvent(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "timeline" }>;
    options: HandleStreamEventOptions | undefined;
    flags: StreamEventFlags;
  }): Promise<void> {
    const { agent, event, options, flags } = params;

    flags.shouldDispatchEvent = false;
    flags.shouldNotifyWaiters = false;
    for (const item of projectAgentMessages(event.item)) {
      if (
        item.type === "user_message" &&
        item.clientMessageId &&
        (await this.reconcileSubmittedPromptEcho(agent, item, event.turnId))
      )
        continue;

      if (options?.fromHistory) {
        await this.timeline.append({ agentId: agent.id }, [toTimelineEntry({ ...event, item })]);
        continue;
      }

      await this.recordAndDispatchTimelineItem(agent.id, item, event.provider, event.turnId, {
        delivery: options?.delivery,
        onRecorded: () => {
          flags.shouldNotifyWaiters = true;
        },
      });
    }
  }

  /**
   * Decides what a completed turn shows and records it on the turn's footer row, so
   * the live event and a later timeline fetch agree.
   */
  private onStreamTurnCompleted(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "turn_completed" }>;
    eventTurnId: string | undefined;
    terminalDisposition: ActiveTurnTerminalDisposition;
  }): void {
    const { agent, event, eventTurnId, terminalDisposition } = params;
    this.logger.trace(
      {
        agentId: agent.id,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId: eventTurnId,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
      },
      "agent.manager.turn.completed",
    );
    if (terminalDisposition === "stale") return;
    if (event.usage) {
      agent.lastUsage = { ...agent.lastUsage, ...event.usage };
    }
    // If no usage on turn_completed, keep lastUsage as-is so context window
    // data accumulated during streaming isn't lost when the provider omits
    // it from the completion event.
    agent.lastError = agent.historySaveError;
    void this.refreshRuntimeInfo(agent);
  }

  private async onStreamTurnFailed(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "turn_failed" }>;
    eventTurnId: string | undefined;
    isForegroundEvent: boolean;
    terminalDisposition: ActiveTurnTerminalDisposition;
    options: { fromHistory?: boolean } | undefined;
  }): Promise<void> {
    const { agent, event, eventTurnId, isForegroundEvent, terminalDisposition, options } = params;
    this.logger.warn(
      {
        agentId: agent.id,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId: eventTurnId,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
        eventTurnId,
        error: event.error,
        code: event.code,
        diagnostic: event.diagnostic,
      },
      "handleStreamEvent: turn_failed",
    );
    if (terminalDisposition === "stale") return;
    if (!isForegroundEvent && !agent.activeForegroundTurnId) {
      agent.lifecycle = "error";
    }
    agent.lastError = event.error;
    this.resolvePendingPermissionsForAgent(
      agent,
      event.provider,
      options,
      "Turn failed",
      eventTurnId,
    );
    await this.appendSystemErrorTimelineMessage(
      agent,
      event.provider,
      this.formatTurnFailedMessage(event),
      options,
    );
  }

  private onStreamTurnCanceled(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "turn_canceled" }>;
    eventTurnId: string | undefined;
    terminalDisposition: ActiveTurnTerminalDisposition;
    options:
      | {
          fromHistory?: boolean;
        }
      | undefined;
  }): void {
    const { agent, event, eventTurnId, terminalDisposition, options } = params;
    this.logger.trace(
      {
        agentId: agent.id,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId: eventTurnId,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
        eventTurnId,
      },
      "agent.manager.turn.canceled",
    );
    if (terminalDisposition === "stale") return;
    agent.lastError = agent.historySaveError;
    this.resolvePendingPermissionsForAgent(
      agent,
      event.provider,
      options,
      "Interrupted",
      eventTurnId,
    );
  }

  private onStreamTurnStarted(params: {
    agent: ActiveManagedAgent;
    eventTurnId: string | undefined;
    isForegroundEvent: boolean;
    flags: StreamEventFlags;
  }): void {
    const { agent, eventTurnId, isForegroundEvent, flags } = params;
    this.logger.trace(
      {
        agentId: agent.id,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId: eventTurnId,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
      },
      "agent.manager.turn.started",
    );
    if (isForegroundEvent) {
      flags.shouldDispatchEvent = false;
      flags.shouldNotifyWaiters = false;
      return;
    }
    if (agent.activeForegroundTurnId) {
      flags.shouldDispatchEvent = false;
      flags.shouldNotifyWaiters = false;
      return;
    }
    this.runs.trackAutonomousRun(agent.id, eventTurnId ?? null);
    if (eventTurnId) {
      this.openActiveTurn(agent, eventTurnId, new Date());
    }
    agent.lastError = undefined;
    // Nobody read the agent, so an unread finish stays unread. Clearing it would make every
    // turn the agent starts on its own, such as a reaction to background output, notify again.
    if (agent.attention.requiresAttention && agent.attention.attentionReason === "error") {
      agent.attention = { requiresAttention: false };
    }
    agent.lifecycle = "running";
    this.emitState(agent);
  }

  private async onStreamPermissionRequested(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "permission_requested" }>;
    eventTurnId: string | undefined;
    options: HandleStreamEventOptions | undefined;
    flags: StreamEventFlags;
  }): Promise<void> {
    const { agent, event, eventTurnId, options, flags } = params;
    if (!options?.fromHistory && (await this.answerWithToolPolicy(agent, event.request))) {
      flags.shouldDispatchEvent = false;
      flags.shouldNotifyWaiters = false;
      return;
    }
    if (!options?.fromHistory && (await this.answerWithPermissionHook(agent, event.request))) {
      flags.shouldDispatchEvent = false;
      flags.shouldNotifyWaiters = false;
      return;
    }

    const hadPendingPermissions = agent.pendingPermissions.size > 0;
    this.setPendingPermission(agent, event.request, eventTurnId);
    this.refreshSessionPersistence(agent);
    if (!hadPendingPermissions && raisesAttention(agent)) {
      this.broadcastAgentAttention(agent, "permission");
    }
    this.emitState(agent);
  }

  private async applyAutomaticPermissionResponse(
    agent: ActiveManagedAgent,
    request: AgentPermissionRequest,
    response: AgentPermissionResponse,
    sourceLabel: string,
    details: Record<string, unknown>,
  ): Promise<boolean> {
    agent.policyAnsweredPermissions.add(request.id);
    try {
      // Not `respondToPermission`: it republishes the provider's pending requests, which would show
      // clients the other requests still queued behind this one.
      const result = await agent.session.respondToPermission(request.id, response);
      this.logger.info(details, `Answered permission request from ${sourceLabel}`);
      if (request.kind === "plan" || request.kind === "mode") {
        this.applyObservedMode(agent, await agent.session.getCurrentMode());
        this.emitState(agent);
      }
      if (result?.followUpPrompt) {
        void startAgentRun(this, agent.id, result.followUpPrompt, this.logger, {
          replaceRunning: true,
        }).catch((error) => this.logger.warn({ ...details, err: error }, "Follow-up failed"));
      }
      return true;
    } catch (error) {
      agent.policyAnsweredPermissions.delete(request.id);
      this.logger.warn(
        { ...details, err: error },
        `Failed to answer permission request from ${sourceLabel}`,
      );
      // A closed agent has nobody left to ask.
      return this.agents.get(agent.id) !== agent;
    }
  }

  private async answerWithPermissionHook(
    agent: ActiveManagedAgent,
    request: AgentPermissionRequest,
  ): Promise<boolean> {
    if (agent.internal || !this.pluginLifecycle?.evaluatePermissionBefore) {
      return false;
    }
    const caller = agent.permissionCallers.get(request.id) ?? SYSTEM_PLUGIN_CALLER;
    const combined = await this.pluginLifecycle.evaluatePermissionBefore(
      {
        agent: describeHookAgent({ ...agent, title: agent.config.title }),
        request,
      },
      caller,
    );
    if (combined.type === "passthrough") {
      return false;
    }
    const response: AgentPermissionResponse =
      combined.type === "allow"
        ? { behavior: "allow" }
        : {
            behavior: "deny",
            ...(combined.message !== undefined ? { message: combined.message } : {}),
          };
    return this.applyAutomaticPermissionResponse(
      agent,
      request,
      response,
      "agent.permission.before hook",
      { agentId: agent.id, requestId: request.id, behavior: response.behavior },
    );
  }

  /**
   * Answers a request the agent's tool policy covers, before it becomes pending. Returns false when
   * a person has to decide, including when the provider rejects the policy's answer.
   */
  private async answerWithToolPolicy(
    agent: ActiveManagedAgent,
    request: AgentPermissionRequest,
  ): Promise<boolean> {
    const response = answerFromToolPolicy(agent.config.toolPolicy, request);
    if (!response) return false;
    const details = {
      agentId: agent.id,
      provider: agent.provider,
      requestId: request.id,
      kind: request.kind,
      name: request.name,
      mcp: request.mcp,
      behavior: response.behavior,
    };
    return this.applyAutomaticPermissionResponse(agent, request, response, "tool policy", details);
  }

  /**
   * A request raised while the session opened never arrives as an event. Takes the ones the tool
   * policy covers off the pending list, to be delivered once the manager is listening: answering
   * earlier would let the turn ask again with nobody there to hear it.
   */
  private holdToolPolicyRequests(agent: ActiveManagedAgent): AgentPermissionRequest[] {
    if (this.historySessions.has(agent.session)) return [];
    const held = Array.from(agent.pendingPermissions.values()).filter(
      (request) => answerFromToolPolicy(agent.config.toolPolicy, request) !== null,
    );
    for (const request of held) {
      this.removePendingPermission(agent, request.id);
    }
    return held;
  }

  private async withInheritedToolPolicy(
    config: AgentSessionConfig,
    labels: Record<string, string> | undefined,
  ): Promise<AgentSessionConfig> {
    const parentId = getParentAgentIdFromLabels(labels);
    if (!parentId) return config;
    const parent = this.agents.get(parentId) ?? (await this.registry?.get(parentId));
    const toolPolicy = inheritToolPolicy(
      config.toolPolicy,
      parent?.config?.toolPolicy ?? undefined,
    );
    return toolPolicy ? { ...config, toolPolicy } : config;
  }

  private onStreamPermissionResolved(params: {
    agent: ActiveManagedAgent;
    event: Extract<AgentStreamEvent, { type: "permission_resolved" }>;
    eventTurnId: string | undefined;
    options: { fromHistory?: boolean } | undefined;
    flags: StreamEventFlags;
  }): void {
    const { agent, event, eventTurnId, options, flags } = params;
    this.removePendingPermission(agent, event.requestId);
    this.refreshSessionPersistence(agent);
    if (agent.policyAnsweredPermissions.delete(event.requestId)) {
      agent.permissionCallers.delete(event.requestId);
      flags.shouldDispatchEvent = false;
      flags.shouldNotifyWaiters = false;
      return;
    }
    if (!options?.fromHistory && agent.inFlightPermissionResponses.has(event.requestId)) {
      agent.bufferedPermissionResolutions.set(event.requestId, event);
      flags.shouldDispatchEvent = false;
      return;
    }
    if (!options?.fromHistory) {
      flags.caller = this.consumePermissionCaller(
        agent,
        event.requestId,
        this.getTurnCaller(agent, eventTurnId),
      );
    }
    this.emitState(agent);
  }

  private captureStreamEventCaller(
    agent: ActiveManagedAgent,
    event: AgentStreamEvent,
    eventTurnId: string | undefined,
    fromHistory: boolean,
  ): DaemonCaller | undefined {
    if (fromHistory) return undefined;
    if (event.type === "permission_requested") {
      const turnCaller = this.getTurnCaller(agent, eventTurnId) ?? SYSTEM_PLUGIN_CALLER;
      agent.permissionCallers.set(event.request.id, turnCaller);
      return turnCaller;
    }
    if (event.type === "turn_started" || isTurnTerminalEvent(event)) {
      return this.getTurnCaller(agent, eventTurnId) ?? SYSTEM_PLUGIN_CALLER;
    }
    return undefined;
  }

  private setPendingPermission(
    agent: ActiveManagedAgent,
    request: AgentPermissionRequest,
    turnId: string | undefined,
  ): void {
    agent.pendingPermissions.set(request.id, request);
    if (turnId) {
      agent.pendingPermissionTurnIds.set(request.id, turnId);
    } else {
      agent.pendingPermissionTurnIds.delete(request.id);
    }
  }

  private removePendingPermission(agent: ActiveManagedAgent, requestId: string): void {
    agent.pendingPermissions.delete(requestId);
    agent.pendingPermissionTurnIds.delete(requestId);
  }

  private resolvePendingPermissionsForAgent(
    agent: ActiveManagedAgent,
    provider: AgentProvider,
    options: { fromHistory?: boolean } | undefined,
    message: string,
    turnId?: string,
  ): boolean {
    let providerPendingIds: Set<string> | null = null;
    if (turnId !== undefined && !options?.fromHistory) {
      try {
        providerPendingIds = new Set(
          agent.session.getPendingPermissions().map((request) => request.id),
        );
      } catch {
        providerPendingIds = null;
      }
    }
    let resolvedAny = false;
    for (const [requestId] of agent.pendingPermissions) {
      const ownedByTurn =
        turnId === undefined || agent.pendingPermissionTurnIds.get(requestId) === turnId;
      // Providers that omit turnId on permission_requested (e.g. Codex) may clear approvals
      // silently on turn failure/cancel without emitting permission_resolved.
      const droppedByProvider =
        providerPendingIds !== null &&
        !providerPendingIds.has(requestId) &&
        !agent.inFlightPermissionResponses.has(requestId);
      if (!ownedByTurn && !droppedByProvider) {
        continue;
      }
      resolvedAny = true;
      this.removePendingPermission(agent, requestId);
      const caller = this.consumePermissionCaller(agent, requestId);
      if (!options?.fromHistory) {
        this.dispatchStream(
          agent.id,
          {
            type: "permission_resolved",
            provider,
            requestId,
            resolution: { behavior: "deny", message },
          },
          { caller },
        );
      }
    }
    return resolvedAny;
  }

  private async recordAndDispatchTimelineItem(
    agentId: string,
    item: AgentTimelineItem,
    provider: AgentProvider,
    turnId?: string,
    options?: {
      providerMessageId?: string;
      providerPromptText?: string;
      rejected?: boolean;
      notifyWaiters?: boolean;
      onRecorded?: () => void;
      delivery?: TimelineDelivery;
    },
  ): Promise<void> {
    const event: AgentStreamEvent = {
      type: "timeline",
      item,
      provider,
      ...(turnId !== undefined ? { turnId } : {}),
    };
    if (item.type === "notification" || item.type === "error") {
      this.logger.info(
        {
          agentId,
          provider,
          ...(turnId !== undefined ? { turnId } : {}),
          itemType: item.type,
          ...(item.type === "notification" ? { noticeLevel: item.level } : {}),
          message: item.message,
        },
        "agent.timeline.notice",
      );
    }
    const result = await this.timeline.ingest(
      { agentId },
      {
        item,
        provider,
        ...(turnId !== undefined ? { turnId } : {}),
        ...(options?.providerMessageId ? { providerMessageId: options.providerMessageId } : {}),
        ...(options?.providerPromptText !== undefined
          ? { providerPromptText: options.providerPromptText }
          : {}),
        ...(options?.rejected ? { rejected: true } : {}),
      },
      {
        delivery: options?.delivery,
        publish: (commit) => {
          options?.onRecorded?.();
          this.publishTimelineEvent(agentId, event, commit);
          if (options?.notifyWaiters) this.notifyForegroundTurnWaiters(agentId, event);
          if (item.type === "user_message") {
            const agent = this.agents.get(agentId);
            if (agent) {
              agent.lastUserMessageAt = new Date();
              this.emitState(agent);
            }
          }
          if (
            item.type === "tool_call" &&
            item.status === "completed" &&
            item.detail?.type === "shell"
          ) {
            this.refreshWorkspaceAfterCommand(agentId, item.detail.command);
          }
        },
      },
    );
    this.reportUnpublished(agentId, result);
  }

  private refreshWorkspaceAfterCommand(agentId: string, command: string): void {
    if (!commandMayHaveChangedExternalState(command)) return;
    const agent = this.agents.get(agentId);
    if (agent) this.onWorkspaceStateMayHaveChanged?.({ cwd: agent.cwd });
  }

  private publishTimelineEvent(agentId: string, event: AgentStreamEvent, commit: TimelineCommit) {
    this.dispatchStream(agentId, event, {
      seq: commit.row.seq,
      seqStart: commit.seqStart,
      epoch: commit.epoch,
      retirementCount: commit.retirementCount,
      timestamp: commit.row.timestamp,
    });
  }

  /** Only the live session marks a child running; any report that ends or removes it unmarks it. */
  private publishProviderSubagent(event: ProviderSubagentStoreEvent): void {
    if (event.type === "remove") {
      this.unmarkProviderSubagentRunning(event.parentAgentId, event.subagentId);
    } else if (event.type === "upsert" && event.subagent.status !== "running") {
      this.unmarkProviderSubagentRunning(event.subagent.parentAgentId, event.subagent.id);
    }
    this.dispatch({ type: "provider_subagent", event });
  }

  private markProviderSubagentRunning(parentAgentId: string, subagentId: string): void {
    const running = this.runningProviderSubagents.get(parentAgentId) ?? new Set<string>();
    this.runningProviderSubagents.set(parentAgentId, running.add(subagentId));
  }

  private unmarkProviderSubagentRunning(parentAgentId: string, subagentId: string): void {
    const running = this.runningProviderSubagents.get(parentAgentId);
    if (!running?.delete(subagentId) || running.size > 0) return;
    this.runningProviderSubagents.delete(parentAgentId);
  }

  /** Children spawned by retired tool calls leave with them, before clients learn of the retirement. */
  private publishRetirement(agentId: string, commit: TimelineRetirementCommit): void {
    for (const subagentId of commit.retiredChildIds) {
      this.publishProviderSubagent({ type: "remove", parentAgentId: agentId, subagentId });
    }
    this.dispatch({
      type: "timeline_retirement",
      agentId,
      epoch: commit.epoch,
      seq: commit.retirement.seq,
      retireFromSeq: commit.retirement.retireFromSeq,
      retirementCount: commit.retirementCount,
    });
  }

  /** A commit whose publication threw stays committed; the failure is logged, not retried. */
  private reportUnpublished(
    agentId: string,
    result: TimelineIngestResult | TimelineAppendResult,
  ): void {
    if (result.kind === "unpublished") {
      this.logger.error(
        { err: result.error, agentId },
        "Failed to publish committed timeline item",
      );
    }
  }

  /** For writes that must not be awaited at the call site; `flush()` still drains them. */
  private trackTimelineWrite(agentId: string, write: Promise<unknown>): void {
    this.trackBackgroundTask(
      write.then(
        () => undefined,
        (err: unknown) => {
          this.logger.error({ err, agentId }, "Failed to record timeline item");
          this.reportHistorySaveFailure(agentId, err);
        },
      ),
    );
  }

  /**
   * Surfaces an unsaved history item as an agent error. A running turn ends in the error
   * lifecycle (see `historySaveError`); an idle agent enters it now.
   */
  private reportHistorySaveFailure(agentId: string, err: unknown): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    const reason = err instanceof Error ? err.message : String(err);
    agent.historySaveError = `${HISTORY_SAVE_ERROR_PREFIX}: ${reason}`;
    agent.lastError = agent.historySaveError;
    if (agent.lifecycle === "idle") {
      (agent as ActiveManagedAgent).lifecycle = "error";
      agent.lastSettledTurnId = randomUUID();
    }
    this.emitState(agent);
  }

  private async recordSubmittedPrompt(
    agent: ActiveManagedAgent,
    prompt: AgentPromptInput,
    clientMessageId: string,
    outcome: "accepted" | "rejected",
    options?: {
      messageId?: string;
      providerMessageId?: string;
      providerPromptText?: string;
      turnId?: string;
      uploadedImages?: readonly UploadedImage[];
      uploadedImagesByMessageId?: ReadonlyMap<string, readonly UploadedImage[]>;
      authorsByMessageId?: ReadonlyMap<string, UserMessageAuthor>;
    },
  ): Promise<void> {
    const images = options?.uploadedImages ? [...options.uploadedImages] : [];
    const perMessageImages = options?.uploadedImagesByMessageId;
    const items = projectAgentMessages({
      type: "user_message",
      text: submittedPromptText(prompt),
      clientMessageId,
      ...(images.length > 0 && !perMessageImages ? { images } : {}),
    });
    const resolvedProviderPromptText = resolveProjectedProviderPromptText(
      options?.providerPromptText ?? renderProviderPromptText(prompt),
    );
    const writes: Promise<void>[] = [];
    for (const item of items) {
      // Human attempts stay in history on rejection; delivery notifications require acceptance.
      if (outcome === "rejected" && item.type !== "user_message") continue;
      const submittedItem = formatSubmittedTimelineItem({
        item,
        clientMessageId,
        messageId: options?.messageId,
        perMessageImages,
        authorsByMessageId: options?.authorsByMessageId,
      });
      const rowClientMessageId =
        submittedItem.type === "user_message"
          ? (submittedItem.clientMessageId ?? submittedItem.messageId)
          : undefined;
      const rowProviderPromptText =
        (rowClientMessageId
          ? resolvedProviderPromptText.byMessageId.get(rowClientMessageId)
          : undefined) ?? resolvedProviderPromptText.fallback;
      writes.push(
        this.recordSubmittedPromptItem(agent, submittedItem, {
          ...options,
          ...(submittedItem.type === "user_message"
            ? { providerPromptText: rowProviderPromptText }
            : {}),
          ...(outcome === "rejected" ? { rejected: true } : {}),
        }),
      );
    }
    await Promise.all(writes);
  }

  /** A prompt already recorded under its `clientMessageId` is not recorded again. */
  private recordSubmittedPromptItem(
    agent: ActiveManagedAgent,
    item: AgentTimelineItem,
    options?: {
      providerMessageId?: string;
      providerPromptText?: string;
      rejected?: boolean;
      turnId?: string;
    },
  ): Promise<void> {
    return this.recordAndDispatchTimelineItem(agent.id, item, agent.provider, options?.turnId, {
      ...(options?.providerMessageId ? { providerMessageId: options.providerMessageId } : {}),
      ...(options?.providerPromptText !== undefined
        ? { providerPromptText: options.providerPromptText }
        : {}),
      ...(options?.rejected ? { rejected: true } : {}),
      onRecorded: () => {
        this.touchUpdatedAt(agent);
      },
    });
  }

  /** Returns whether the echo belongs to a prompt Paseo submitted, which it records only once. */
  private async reconcileSubmittedPromptEcho(
    agent: ActiveManagedAgent,
    item: Extract<AgentTimelineItem, { type: "user_message" }>,
    turnId?: string,
    providerMessageId = item.messageId,
  ): Promise<boolean> {
    const { clientMessageId } = item;
    if (!clientMessageId) return false;
    const scope: TimelineScope = { agentId: agent.id };
    const existing = await this.timeline.findSubmittedPrompt(scope, clientMessageId);
    if (!existing) {
      const pending = this.pendingSubmittedPrompts.get(
        this.pendingSubmittedPromptKey(agent.id, clientMessageId),
      );
      const author = this.findPendingAuthor(agent.id, clientMessageId);
      await this.recordSubmittedPromptItem(
        agent,
        {
          ...item,
          text: pending ? pending.displayText : item.text,
          messageId: clientMessageId,
          ...(author ? { author } : {}),
        },
        {
          ...(providerMessageId ? { providerMessageId } : {}),
          providerPromptText: item.text,
          ...(turnId ? { turnId } : {}),
        },
      );
      return true;
    }
    if (existing.item.type !== "user_message") return false;
    if (providerMessageId) {
      await this.timeline.attachProviderMessageId(scope, clientMessageId, providerMessageId, {
        providerPromptText: item.text,
      });
    }
    return true;
  }

  private async appendSystemErrorTimelineMessage(
    agent: ActiveManagedAgent,
    provider: AgentProvider,
    message: string,
    options?: { fromHistory?: boolean },
  ): Promise<void> {
    if (options?.fromHistory) {
      return;
    }

    const normalized = message.trim();
    if (!normalized) {
      return;
    }

    const text = `${SYSTEM_ERROR_PREFIX} ${normalized}`;
    const lastItem = await this.timeline.lastItem({ agentId: agent.id });
    if (lastItem?.type === "assistant_message" && lastItem.text === text) {
      return;
    }

    const item: AgentTimelineItem = { type: "assistant_message", text };
    await this.recordAndDispatchTimelineItem(agent.id, item, provider);
  }

  private formatTurnFailedMessage(
    event: Extract<AgentStreamEvent, { type: "turn_failed" }>,
  ): string {
    const base = event.error.trim();
    const parts = [base.length > 0 ? base : "Provider run failed"];
    const code = event.code?.trim();
    if (code) {
      parts.push(`code: ${code}`);
    }
    const diagnostic = event.diagnostic?.trim();
    if (diagnostic && diagnostic !== base) {
      parts.push(diagnostic);
    }
    return parts.join("\n\n");
  }

  private emitState(
    agent: ManagedAgent,
    options?: { persist?: EmitStatePersist; outcome?: TurnOutcome },
  ): void {
    // Keep attention as an edge-triggered unread signal, not a level signal.
    const raisedAttention = this.checkAndSetAttention(agent, options?.outcome);
    const controlsChanged = this.syncControls(agent);
    const shouldPersist =
      options?.persist === undefined ||
      (options.persist === "changes" && (raisedAttention || controlsChanged));
    if (shouldPersist) {
      this.enqueueBackgroundPersist(agent);
    }

    this.logger.trace(
      {
        agentId: agent.id,
        provider: agent.provider,
        sessionId: agent.persistence?.sessionId ?? undefined,
        turnId: agent.activeForegroundTurnId ?? undefined,
        lifecycle: agent.lifecycle,
        activeForegroundTurnId: agent.activeForegroundTurnId,
        pendingPermissions: agent.pendingPermissions.size,
        persist: shouldPersist,
      },
      "agent.manager.emit_state",
    );

    this.dispatch({
      type: "agent_state",
      agent: { ...agent },
    });
  }

  /** Copies the session's controls onto the agent. Returns whether they differ from before. */
  private syncControls(agent: ManagedAgent): boolean {
    // Sessions build the list on each read: read it once and compare by value.
    const controls = "session" in agent ? agent.session?.controls : undefined;
    if (!controls) {
      return false;
    }
    const changed = !isDeepStrictEqual(agent.controls, controls);
    agent.controls = controls;
    return changed;
  }

  /** Returns whether it raised attention on the agent. */
  private checkAndSetAttention(agent: ManagedAgent, outcome?: TurnOutcome): boolean {
    const previousStatus = this.previousStatuses.get(agent.id);
    const currentStatus = agent.lifecycle;

    // Track the new status
    this.previousStatuses.set(agent.id, currentStatus);

    if (!raisesAttention(agent)) {
      return false;
    }

    if (previousStatus !== "error" && currentStatus === "error") {
      return this.raiseErrorAttention(agent);
    }

    const finished =
      previousStatus === "running" && currentStatus === "idle" && outcome?.type !== "turn_canceled";
    if (agent.attention.requiresAttention) {
      // The unread finish stays the same; the notifier knows whether the user was told about it.
      if (finished && agent.attention.attentionReason === "finished") {
        this.broadcastAgentAttention(agent, "finished", outcome?.turnId);
      }
      return false;
    }

    if (!finished) {
      return false;
    }
    agent.attention = {
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: new Date(),
    };
    this.broadcastAgentAttention(agent, "finished", outcome?.turnId);
    return true;
  }

  // The failed state is only shown while error attention is unread, so every new failure raises
  // it, including one that keeps the lifecycle at "error". An error outranks an unread finish,
  // which would otherwise make the failure look green.
  private raiseErrorAttention(agent: ManagedAgent): boolean {
    if (!raisesAttention(agent)) {
      return false;
    }
    if (agent.attention.requiresAttention && agent.attention.attentionReason !== "finished") {
      return false;
    }
    agent.attention = {
      requiresAttention: true,
      attentionReason: "error",
      attentionTimestamp: new Date(),
    };
    this.broadcastAgentAttention(agent, "error");
    return true;
  }

  private enqueueBackgroundPersist(agent: ManagedAgent): void {
    const task = this.writeSnapshot(agent).catch((err) => {
      this.logger.error({ err, agentId: agent.id }, "Failed to persist agent snapshot");
    });
    this.trackBackgroundTask(task);
  }

  private trackBackgroundTask(task: Promise<void>): void {
    this.backgroundTasks.add(task);
    void task.finally(() => {
      this.backgroundTasks.delete(task);
    });
  }

  private trackAgentRegistrationOperation<T>(result: Promise<T>): Promise<T> {
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.agentRegistrationTasks.add(settled);
    void settled.then(() => {
      this.agentRegistrationTasks.delete(settled);
      return undefined;
    });
    return result;
  }

  /**
   * Flush any background persistence work (best-effort).
   */
  async flush(): Promise<void> {
    await this.flushTasks({ includeAgentRegistrations: false });
  }

  /**
   * Flush persistence and agent registrations that crossed the synchronous
   * shutdown barrier. Those registrations own provider sessions until they
   * either install them or close them.
   */
  async flushForShutdown(): Promise<void> {
    await this.flushTasks({ includeAgentRegistrations: true });
  }

  private async flushTasks(options: { includeAgentRegistrations: boolean }): Promise<void> {
    this.agentStreamCoalescer.flushAll();
    // Drain tasks, including tasks spawned while awaiting.
    while (
      this.backgroundTasks.size > 0 ||
      (options.includeAgentRegistrations && this.agentRegistrationTasks.size > 0)
    ) {
      const pending = options.includeAgentRegistrations
        ? [...this.backgroundTasks, ...this.agentRegistrationTasks]
        : [...this.backgroundTasks];
      await Promise.allSettled(pending);
    }
  }

  private broadcastAgentAttention(
    agent: ManagedAgent,
    reason: "finished" | "error" | "permission",
    finishedTurnId?: string,
  ): void {
    if (isDelegatedAgent(agent)) {
      return;
    }

    // A handoff and the final reply can share one unread timestamp. Save the
    // notification for the reply, without changing unread state or worker delivery.
    // Independent background tasks and PR watches stay outside #13128 suppression.
    if (reason === "finished" && (this.awaitedAgents?.awaitedCount(agent.id) ?? 0) > 0) {
      return;
    }

    this.onAgentAttention?.({
      agentId: agent.id,
      provider: agent.provider,
      reason,
      ...(finishedTurnId === undefined ? {} : { finishedTurnId }),
      attentionTimestamp: agent.attention.requiresAttention
        ? agent.attention.attentionTimestamp
        : null,
    });
  }

  private dispatchStream(
    agentId: string,
    event: AgentStreamEvent,
    metadata?: {
      seq?: number;
      seqStart?: number;
      epoch?: string;
      retirementCount?: number;
      timestamp?: string;
      caller?: DaemonCaller;
    },
  ): void {
    if (event.type === "timeline") {
      event = {
        ...event,
        item: limitAgentTimelineItemContent(event.item),
      };
    }
    const agent = this.agents.get(agentId);
    const { caller, ...eventMetadata } = metadata ?? {};
    this.logger.trace(
      {
        agentId,
        provider: event.provider,
        sessionId: agent?.persistence?.sessionId ?? undefined,
        turnId: getAgentStreamEventTurnId(event),
        metadata: eventMetadata,
        event,
      },
      "agent.manager.dispatch_stream",
    );
    this.dispatch({ type: "agent_stream", agentId, event, ...eventMetadata });
    if (this.pluginLifecycle && agent && !agent.internal && event.type !== "timeline") {
      publishAgentStream(
        this.pluginLifecycle,
        describeHookAgent({ ...agent, title: agent.config.title }),
        event,
        caller,
      );
    }
  }

  private eventTargetAgentId(event: AgentManagerEvent): string | null {
    switch (event.type) {
      case "agent_stream":
      case "agent_removed":
      case "out_of_band_completed":
      case "background_work":
      case "waiting_on":
      case "timeline_retirement":
        return event.agentId;
      case "agent_state":
        return event.agent.id;
      case "stored_agent_updated":
        return event.record.id;
      case "provider_subagent":
        return event.event.type === "upsert"
          ? event.event.subagent.parentAgentId
          : event.event.parentAgentId;
    }
  }

  private dispatch(event: AgentManagerEvent): void {
    const targetAgentId = this.eventTargetAgentId(event);
    for (const subscriber of this.subscribers) {
      if (subscriber.agentId && targetAgentId !== null && subscriber.agentId !== targetAgentId) {
        continue;
      }
      // Global subscribers (no agentId) skip internal agents unless they opted in.
      if (
        !subscriber.agentId &&
        !subscriber.includeInternal &&
        this.eventBelongsToInternalAgent(event)
      ) {
        continue;
      }
      subscriber.callback(event);
    }
  }

  private eventBelongsToInternalAgent(event: AgentManagerEvent): boolean {
    if (event.type === "agent_state") return event.agent.internal === true;
    if (event.type === "stored_agent_updated") return event.record.internal === true;
    if (event.type === "agent_removed") return event.internal;
    if (event.type === "agent_stream" || event.type === "out_of_band_completed")
      return this.agents.get(event.agentId)?.internal === true;
    if (event.type === "background_work" || event.type === "waiting_on")
      return this.agents.get(event.agentId)?.internal === true;
    if (event.type !== "provider_subagent") return false;
    const parentAgentId =
      event.event.type === "upsert"
        ? event.event.subagent.parentAgentId
        : event.event.parentAgentId;
    return this.agents.get(parentAgentId)?.internal === true;
  }

  private async normalizeConfig(
    config: AgentSessionConfig,
    options: NormalizeConfigOptions = {},
  ): Promise<AgentSessionConfig> {
    const normalized: AgentSessionConfig = { ...this.withConvertedOptions(config) };

    // Always resolve cwd to absolute path for consistent history file lookup
    if (normalized.cwd) {
      normalized.cwd = resolve(normalized.cwd);
      // Only a session that will run in the directory needs it to still be there. Reading
      // an archived agent's history runs nothing, and must survive the worktree it ran in
      // being removed when its workspace was archived.
      if (options.purpose !== "history") {
        await assertUsableWorkingDirectory(normalized.cwd);
      }
    }

    const resolveDefaultModel = options.resolveDefaultModel ?? true;
    const model = await this.resolveModel(normalized, { resolveDefaultModel });
    if (model || typeof normalized.model === "string") {
      normalized.model = model;
    }

    this.validateToolPolicyServers(normalized);
    return normalized;
  }

  private validateToolPolicyServers(config: AgentSessionConfig): void {
    // The daemon adds its own server at launch, so a request never carries it.
    const serverNames = new Set([PASEO_MCP_SERVER_NAME, ...Object.keys(config.mcpServers ?? {})]);
    for (const grant of preapprovedMcpTools(config.toolPolicy)) {
      if (!serverNames.has(grant.server)) {
        throw new Error(
          `toolPolicy preapproval '${grant.server}.${grant.tool}' requires MCP server '${grant.server}' in the same agent request`,
        );
      }
    }
  }

  /** The model a config runs on, reading the provider's catalog at most once. */
  private async resolveModel(
    config: AgentSessionConfig,
    { resolveDefaultModel }: { resolveDefaultModel: boolean },
  ): Promise<string | undefined> {
    const requested = config.model?.trim() || undefined;
    if (requested && requested !== "default") return requested;
    if (!requested && !resolveDefaultModel) return undefined;

    const models = await this.listProviderModels(config);
    // "default" means "no choice" unless the provider lists a model by that ID, such as a router.
    if (requested && models.some((model) => model.id === requested)) return requested;
    if (!resolveDefaultModel) return undefined;
    return (models.find((model) => model.isDefault) ?? models[0])?.id;
  }

  private async listProviderModels(config: AgentSessionConfig): Promise<AgentModelDefinition[]> {
    const client = this.clients.get(config.provider);
    if (!client) {
      return [];
    }
    try {
      const catalog = await client.fetchCatalog({
        scope: "workspace",
        cwd: config.cwd,
        force: false,
      });
      return catalog.models;
    } catch {
      // Provider may not support model listing.
      return [];
    }
  }

  /** The adapter a provider id runs on: a custom provider is named by the one it extends. */
  private adapterOf(provider: AgentProvider): AgentProvider {
    return resolveAdapter({
      provider,
      extendsOf: (id) => this.providerDefinitions.get(id)?.derivedFromProviderId,
    });
  }

  /**
   * Options older data carries are converted for the adapter the provider runs on, before
   * defaults merge and before anything is stored; nothing past the manager sees the old keys.
   */
  private convertLegacyOptions<T extends ProviderOptions | undefined>(
    provider: AgentProvider,
    options: T,
  ): T {
    return convertLegacyOptions({ provider: this.adapterOf(provider), options }) as T;
  }

  private withConvertedOptions(config: AgentSessionConfig): AgentSessionConfig {
    const providerOptions = this.convertLegacyOptions(config.provider, config.providerOptions);
    return this.convertLegacySessionConfig(
      providerOptions === config.providerOptions ? config : { ...config, providerOptions },
    );
  }

  convertLegacySessionConfig<T extends Parameters<typeof convertLegacyClaudeUltracode>[0]>(
    config: T,
  ): T {
    return convertLegacyClaudeUltracode(config, this.adapterOf(config.provider));
  }

  private async prepareSessionConfig(
    config: AgentSessionConfig,
    options: NormalizeConfigOptions = {},
  ): Promise<PreparedSessionConfig> {
    const storedConfig = await this.normalizeConfig(stripInternalPaseoMcpServer(config), {
      env: options.env,
      purpose: options.purpose,
      resolveDefaultModel: options.resolveDefaultModel,
    });
    const paseoToolPolicy = this.paseoToolsEnabled
      ? this.resolvePaseoToolPolicy(storedConfig.provider)
      : { enabled: false };
    return { storedConfig, paseoToolPolicy };
  }

  private isGeneralPaseoToolsEnabled(
    paseoToolPolicy: ProviderPaseoToolsPolicy | undefined,
  ): boolean {
    return this.paseoToolsEnabled && isPaseoToolPolicyEnabled(paseoToolPolicy);
  }

  private resolveSessionToolSupport(options: {
    clientCapabilities: AgentCapabilityFlags;
    paseoToolPolicy: ProviderPaseoToolsPolicy | undefined;
    voiceActive: boolean;
    purpose: PluginSessionOpenRequest["purpose"];
    internal?: boolean;
    hasCustomPaseoMcpServer?: boolean;
  }): SessionToolSupport {
    const {
      clientCapabilities,
      paseoToolPolicy,
      voiceActive,
      purpose,
      internal,
      hasCustomPaseoMcpServer,
    } = options;
    const isInteractive = purpose === "interactive";
    const isInternal = internal === true;
    const generalEnabled = this.isGeneralPaseoToolsEnabled(paseoToolPolicy);
    const supportsNativeTools = clientCapabilities.supportsNativePaseoTools === true;
    const deliversViaNative = supportsNativeTools && this.paseoToolCatalogFactory !== null;
    const deliversViaHttpMcp =
      supportsHttpMcpServers(clientCapabilities) && this.mcpBaseUrl !== null;
    const wantsPaseoTools =
      !isInternal && hasCustomPaseoMcpServer !== true && (generalEnabled || voiceActive);
    let delivery: PaseoToolsDelivery = "none";
    if (wantsPaseoTools) {
      if (deliversViaNative) {
        delivery = "native";
      } else if (this.mcpBaseUrl !== null) {
        delivery = "http";
      }
    }
    const tools =
      isInteractive && !isInternal && generalEnabled && (deliversViaNative || deliversViaHttpMcp);
    const receivesCatalog = tools && delivery !== "none";
    const catalog = { toolsConfig: this.resolvePaseoToolsConfig(), policy: paseoToolPolicy };
    return {
      isInteractive,
      isInternal,
      generalEnabled,
      voiceActive,
      delivery,
      promptTools: {
        orchestration: receivesCatalog && offersAnyAgentToolInGroup("orchestration", catalog),
        // The browser sentence promises a new tab, so it takes that tool in particular.
        browser:
          receivesCatalog && offersBuiltinTool("browser_new_tab", { scope: "agent", ...catalog }),
      },
      capabilities: {
        tools,
        disabledTools: Object.freeze([...(paseoToolPolicy?.disabledTools ?? [])]),
        appendSystemPrompt:
          isInteractive && clientCapabilities.supportsAppendSystemPrompt !== false,
        mcpServers: isInteractive && clientCapabilities.supportsMcpServers === true,
      },
    };
  }

  /**
   * The daemon's share of a launch's system prompt. Only an interactive agent a user works with
   * gets one: history opens run no turns, and internal agents answer the daemon itself.
   */
  private daemonSystemPromptFor(toolSupport: SessionToolSupport): string | undefined {
    if (!toolSupport.isInteractive || toolSupport.isInternal) return undefined;
    return composeDaemonSystemPrompt({
      defaultPrompt: this.defaultSystemPromptEnabled
        ? buildDefaultPaseoSystemPrompt(toolSupport.promptTools)
        : undefined,
      userAppendSystemPrompt: this.appendSystemPrompt,
    });
  }

  private async buildLaunchContext(
    agentId: string,
    client: AgentClient,
    storedConfig: AgentSessionConfig,
    paseoToolPolicy: ProviderPaseoToolsPolicy | undefined,
    env?: Record<string, string>,
    opening?: {
      reason: PluginSessionOpenRequest["reason"];
      purpose: PluginSessionOpenRequest["purpose"];
      workspaceId?: string | null;
      title?: string | null;
      background?: boolean;
      labels?: Record<string, string>;
      metadata?: AgentMetadata;
      approveProjectResources?: boolean;
      internal?: boolean;
      caller?: DaemonCaller;
    },
  ): Promise<{ launchContext: AgentLaunchContext; toolSupport: SessionToolSupport }> {
    const { cwd } = storedConfig;
    let appendSystemPrompt: string[] | undefined;
    let mcpServers: AgentSessionConfig["mcpServers"];
    let mcpServerOwners: Record<string, string> | undefined;
    let wrap: AgentLaunchContext["wrap"];
    const purpose = opening?.purpose ?? "interactive";
    const effectiveOptions = this.launchOptionsFor({
      client,
      own: storedConfig.providerOptions,
    });
    const clientCapabilities = this.resolveClientCapabilities(client, effectiveOptions);
    const toolSupport = this.resolveSessionToolSupport({
      clientCapabilities,
      paseoToolPolicy,
      voiceActive: this.hasActiveVoiceTools(agentId),
      purpose,
      internal: opening?.internal,
      hasCustomPaseoMcpServer: Boolean(storedConfig.mcpServers?.[PASEO_MCP_SERVER_NAME]),
    });
    if (this.pluginSessions) {
      const request: SessionOpenWireRequest = {
        agentId,
        provider: client.provider,
        cwd,
        workspaceId: opening?.workspaceId ?? null,
        reason: opening?.reason ?? "resume",
        purpose,
        env: { ...env },
        title: opening?.title ?? null,
        background: opening?.background === true,
        ...agentEntityData(opening),
        capabilities: toolSupport.capabilities,
        tools: [],
        mcpServers: {},
      };
      const transformed = await this.pluginSessions.openSession(request, opening?.caller);
      env = transformed.env;
      wrap = transformed.wrap;
      if (toolSupport.isInteractive) {
        appendSystemPrompt = transformed.appendSystemPrompt;
        mcpServers = transformed.mcpServers;
        mcpServerOwners = transformed.mcpServerOwners;
      }
      // launchAgent discards this open when the wrap is refused, so a running session keeps its tools.
      if (wrap) await requireLaunchWrap(client);
    }
    const launchContext: AgentLaunchContext = {
      agentId,
      wrap,
      ...pluginPromptContext(appendSystemPrompt),
      mcpServers,
      mcpServerOwners,
      env: {
        ...env,
        ...agentIdentityEnv({ agentId, cwd, opening }),
      },
    };
    await this.attachLaunchPaseoTools({
      context: launchContext,
      agentId,
      paseoToolPolicy,
      toolSupport,
    });
    await this.attachProjectResourceApproval(launchContext, cwd, opening);
    return { launchContext, toolSupport };
  }

  private async attachProjectResourceApproval(
    context: AgentLaunchContext,
    cwd: string,
    opening?: {
      purpose: PluginSessionOpenRequest["purpose"];
      workspaceId?: string | null;
      approveProjectResources?: boolean;
      internal?: boolean;
    },
  ): Promise<void> {
    if (
      opening?.purpose === "interactive" &&
      opening.approveProjectResources === true &&
      opening.internal !== true &&
      opening.workspaceId &&
      (await this.resolveWorkspaceProjectResourceApproval?.(opening.workspaceId, cwd))
    ) {
      context.approveProjectResources = true;
    }
  }

  private async attachLaunchPaseoTools(options: {
    context: AgentLaunchContext;
    agentId: string;
    paseoToolPolicy: ProviderPaseoToolsPolicy | undefined;
    toolSupport: SessionToolSupport;
  }): Promise<void> {
    const { context, agentId, paseoToolPolicy, toolSupport } = options;
    const { voiceActive, generalEnabled, delivery } = toolSupport;
    const useNativeTools = delivery === "native";
    if (
      this.paseoToolCatalogFactory &&
      (useNativeTools || this.getPluginTools(agentId).length > 0)
    ) {
      // Building the catalog checks the plugin tools against Paseo's own names.
      const catalog = await this.paseoToolCatalogFactory({
        callerAgentId: agentId,
        paseoToolPolicy,
        ...(useNativeTools && voiceActive && !generalEnabled ? { voiceOnly: true } : {}),
      });
      if (useNativeTools) context.paseoTools = catalog;
    }
  }

  private resolveProviderLaunchConfig(
    storedConfig: AgentSessionConfig,
    launchContext: AgentLaunchContext,
    toolSupport: SessionToolSupport,
  ): AgentSessionConfig {
    const savedServerNames = new Set(
      Object.keys(stripInternalPaseoMcpServer(storedConfig).mcpServers ?? {}),
    );
    for (const name of Object.keys(launchContext.mcpServers ?? {})) {
      const owner = launchContext.mcpServerOwners?.[name];
      if (name === PASEO_MCP_SERVER_NAME || savedServerNames.has(name)) {
        const existingOwner = savedServerNames.has(name)
          ? "agent saved configuration"
          : "Paseo internal MCP server";
        throw new Error(`MCP server '${name}' from plugin ${owner} collides with ${existingOwner}`);
      }
    }
    // Both prompt additions are set on every launch, so a resume handle can't carry old ones in.
    const launchConfig = {
      ...storedConfig,
      daemonAppendSystemPrompt: this.daemonSystemPromptFor(toolSupport),
      pluginAppendSystemPrompt: launchContext.appendSystemPrompt,
    };
    const merged =
      Object.keys(launchContext.mcpServers ?? {}).length > 0
        ? {
            ...launchConfig,
            mcpServers: { ...launchConfig.mcpServers, ...launchContext.mcpServers },
          }
        : launchConfig;
    if (toolSupport.delivery === "http" && this.mcpBaseUrl && launchContext.agentId) {
      const mcpAuthToken = this.mcpTokenRegistry.issue(launchContext.agentId);
      return withRuntimePaseoMcpServer({
        config: merged,
        agentId: launchContext.agentId,
        mcpBaseUrl: this.mcpBaseUrl,
        mcpAuthToken,
      });
    }
    return stripInternalPaseoMcpServer(merged);
  }

  private async requireAvailableClient(options: { provider: AgentProvider }): Promise<AgentClient> {
    const client = this.clients.get(options.provider);
    if (!client) {
      const configuredProviders = this.getConfiguredProviderIds();
      throw new Error(
        `Unknown provider '${options.provider}'. Configured providers: ${formatProviderList(
          configuredProviders,
        )}.`,
      );
    }

    let availability = await this.getProviderAvailability(options.provider);
    if (!availability.available) {
      availability = await this.getProviderAvailability(options.provider, { forceRefresh: true });
    }
    if (availability.available) {
      return client;
    }
    // A provider's own reason says what to fix, so nothing is added around it.
    if (availability.error) {
      throw new Error(availability.error);
    }

    const availableProviders = (await this.listProviderAvailability())
      .filter((entry) => entry.available)
      .map((entry) => entry.provider);
    const providerList = formatProviderList(availableProviders);
    throw new Error(
      `Provider '${options.provider}' is not available. Available providers: ${providerList}. Use one of those providers, or install/configure '${options.provider}'.`,
    );
  }

  private requireEnabledProvider(provider: AgentProvider): void {
    if (this.providerEnabled.get(provider) === false) {
      throw new Error(`Provider '${provider}' is disabled`);
    }
  }

  private getConfiguredProviderIds(): AgentProvider[] {
    return Array.from(new Set([...this.providerEnabled.keys(), ...this.clients.keys()]));
  }

  private requireClient(provider: AgentProvider): AgentClient {
    const client = this.clients.get(provider);
    if (!client) {
      throw new Error(`No client registered for provider '${provider}'`);
    }
    return client;
  }

  private resolveNativeArchiveTargets(
    record: Pick<StoredAgentRecord, "provider" | "persistence" | "previousSessions">,
  ): NativeArchiveTarget[] {
    const targets: NativeArchiveTarget[] = [];
    const add = (
      provider: AgentProvider,
      handle: AgentPersistenceHandle,
      role: NativeArchiveTarget["role"],
    ) => {
      const nativeSessionId = handle.nativeHandle ?? handle.sessionId;
      const storeKey = this.getNativeSessionStoreKey(provider);
      targets.push({
        provider,
        handle,
        nativeSessionId,
        storeKey,
        lockKey: storeKey ? JSON.stringify([storeKey, nativeSessionId]) : undefined,
        wasEnabled: this.clients.has(provider),
        role,
      });
    };
    if (record.persistence) add(record.provider, record.persistence, "current");
    for (const previous of record.previousSessions ?? []) {
      add(previous.provider, previous, "previous");
    }
    return targets;
  }

  private isNativeArchiveTargetUnchanged(target: NativeArchiveTarget): boolean {
    return (
      this.getNativeSessionStoreKey(target.provider) === target.storeKey &&
      this.clients.has(target.provider) === target.wasEnabled
    );
  }

  private withNativeArchiveLocks<T>(
    targets: readonly NativeArchiveTarget[],
    operation: () => Promise<T>,
  ): Promise<T> {
    // Different agents can own one native thread. Keep the archive owner check and RPC
    // mutually exclusive with restoring that thread and publishing its active owner.
    // Provider switches can leave the same threads in opposite orders or repeat one;
    // acquire distinct keys in ascending order so overlapping calls cannot deadlock.
    const keys = new Set<string>();
    for (const target of targets) {
      if (target.lockKey) keys.add(target.lockKey);
    }
    let run = operation;
    for (const key of [...keys].toSorted().toReversed()) {
      const inner = run;
      run = () => this.runQueuedMutation(this.nativeArchiveTails, key, inner);
    }
    return run();
  }

  /** Archives every native session the chat used, including those from before provider switches. */
  private async archiveNativeSessions(
    record: Pick<StoredAgentRecord, "provider" | "persistence" | "previousSessions">,
  ): Promise<void> {
    const targets = this.resolveNativeArchiveTargets(record);
    await this.withNativeArchiveLocks(targets, async () => {
      for (const target of targets) {
        await this.syncNativeSessionArchiveTarget(target, "archive");
      }
    });
  }

  /**
   * Restores every native session the chat used and runs `commit` inside the same native-thread
   * locks so a concurrent archive cannot observe a stale archived owner.
   */
  private async restoreNativeSessions<T>(
    record: Pick<StoredAgentRecord, "provider" | "persistence" | "previousSessions">,
    commit: () => Promise<T>,
    beforeRestore?: () => Promise<void>,
  ): Promise<T> {
    const targets = this.resolveNativeArchiveTargets(record);
    const allTargetsUnchanged = () =>
      targets.every((target) => this.isNativeArchiveTargetUnchanged(target));
    return this.withNativeArchiveLocks(targets, async () => {
      if (!allTargetsUnchanged()) {
        throw new Error("Native session store changed during restore. Retry the operation.");
      }
      await beforeRestore?.();
      for (const target of targets) {
        if (!allTargetsUnchanged()) {
          throw new Error("Native session store changed during restore. Retry the operation.");
        }
        await this.syncNativeSessionArchiveTarget(target, "restore");
      }
      if (!allTargetsUnchanged()) {
        throw new Error("Native session store changed during restore. Retry the operation.");
      }
      return commit();
    });
  }

  private async syncNativeSessionArchiveTarget(
    target: NativeArchiveTarget,
    state: "archive" | "restore",
  ): Promise<void> {
    if (!this.isNativeArchiveTargetUnchanged(target)) return;
    const client = this.clients.get(target.provider);
    const sync =
      state === "archive" ? client?.archiveNativeSession : client?.unarchiveNativeSession;
    if (!sync) return;
    if (state === "restore") {
      if (target.role === "current") {
        await sync.call(client, target.handle);
        return;
      }
      // The current session decides whether the chat restores. An old session whose
      // native files are gone must not keep the whole chat archived.
      try {
        await sync.call(client, target.handle);
      } catch (error) {
        this.logger.warn(
          { error, provider: target.provider, sessionId: target.handle.sessionId },
          "Failed to restore previous native session (best-effort)",
        );
      }
      return;
    }
    try {
      // Both archive paths have already marked this owner archived. Older imports
      // may still reference the same native thread through another profile.
      if (target.storeKey && this.registry) {
        const owners = await this.registry.listByProviderSession(
          this.getSessionStoreProviders(target.provider),
          target.nativeSessionId,
          { includePreviousSessions: true },
        );
        if (owners.some((owner) => !owner.archivedAt)) return;
      }
      if (this.isNativeArchiveTargetUnchanged(target)) {
        await sync.call(client, target.handle);
      }
    } catch (error) {
      this.logger.warn(
        { error, provider: target.provider, sessionId: target.handle.sessionId },
        target.role === "previous"
          ? "Failed to archive previous native session (best-effort)"
          : "Failed to archive native session (best-effort)",
      );
    }
  }

  private requireAgent(id: string): LiveManagedAgent {
    const normalizedId = validateAgentId(id, "requireAgent");
    const agent = this.agents.get(normalizedId);
    if (!agent) {
      throw new Error(`Unknown agent '${normalizedId}'`);
    }
    return agent;
  }

  /** A loaded agent, or one whose history the timeline holds without a runtime. */
  private async requireHistory(id: string): Promise<void> {
    const normalizedId = validateAgentId(id, "requireHistory");
    if (this.agents.has(normalizedId)) return;
    await this.describeTimeline(normalizedId);
  }

  private requireSessionAgent(id: string): ActiveManagedAgent {
    const agent = this.requireAgent(id);
    if (agent.session === null) {
      throw new Error(`Agent '${agent.id}' has no managed session`);
    }
    return agent;
  }

  /**
   * Provider children are read with their parent's history, so a parent that is not loaded is
   * read from what is stored. A loaded parent must be public.
   */
  private requirePublicParent(id: string): void {
    if (this.agents.has(id)) this.requirePublicAgent(id);
  }

  private requirePublicAgent(id: string): LiveManagedAgent {
    const agent = this.requireAgent(id);
    if (agent.internal) {
      throw new Error(`Unknown agent '${agent.id}'`);
    }
    return agent;
  }
}

function matchesImportableSessionQuery(
  session: ImportableProviderSession,
  query: string | undefined,
): boolean {
  if (!query || matchesSessionQuery(session, query)) return true;
  return [session.firstPromptPreview, session.lastPromptPreview].some((value) =>
    value?.toLowerCase().includes(query),
  );
}

const IMPORTABLE_SESSION_TOP_K_HEAP_THRESHOLD = 1024;

function isWorseImportableSessionCandidate(
  timeA: number,
  indexA: number,
  timeB: number,
  indexB: number,
): boolean {
  return timeA === timeB ? indexA > indexB : timeA < timeB;
}

function siftDownImportableSessionMinHeap(
  sessions: ManagedImportableProviderSession[],
  times: Float64Array,
  indices: Int32Array,
  startIndex: number,
  size: number,
): void {
  const session = sessions[startIndex]!;
  const time = times[startIndex]!;
  const index = indices[startIndex]!;
  let pos = startIndex;
  const half = size >>> 1;

  while (pos < half) {
    let worstChild = (pos << 1) + 1;
    const rightChild = worstChild + 1;
    if (
      rightChild < size &&
      isWorseImportableSessionCandidate(
        times[rightChild]!,
        indices[rightChild]!,
        times[worstChild]!,
        indices[worstChild]!,
      )
    ) {
      worstChild = rightChild;
    }

    if (!isWorseImportableSessionCandidate(times[worstChild]!, indices[worstChild]!, time, index)) {
      break;
    }

    sessions[pos] = sessions[worstChild]!;
    times[pos] = times[worstChild]!;
    indices[pos] = indices[worstChild]!;
    pos = worstChild;
  }

  sessions[pos] = session;
  times[pos] = time;
  indices[pos] = index;
}

function buildImportableSessionMinHeap(
  sessions: ManagedImportableProviderSession[],
  times: Float64Array,
  indices: Int32Array,
  size: number,
): void {
  for (let i = (size >>> 1) - 1; i >= 0; i -= 1) {
    siftDownImportableSessionMinHeap(sessions, times, indices, i, size);
  }
}

function extractImportableSessionHeapDescending(
  sessions: ManagedImportableProviderSession[],
  times: Float64Array,
  indices: Int32Array,
  size: number,
): ManagedImportableProviderSession[] {
  const result: ManagedImportableProviderSession[] = [];
  result.length = size;
  let remaining = size;
  for (let outIndex = size - 1; outIndex >= 0; outIndex -= 1) {
    result[outIndex] = sessions[0]!;
    remaining -= 1;
    if (remaining > 0) {
      sessions[0] = sessions[remaining]!;
      times[0] = times[remaining]!;
      indices[0] = indices[remaining]!;
      siftDownImportableSessionMinHeap(sessions, times, indices, 0, remaining);
    }
  }
  return result;
}

function comparePreExtractedImportableSessions(
  a: { time: number; index: number },
  b: { time: number; index: number },
): number {
  return b.time - a.time || a.index - b.index;
}

function sortImportableSessionsWithInvalidDates(
  providerResults: readonly (readonly ManagedImportableProviderSession[])[],
  maxItems: number,
): ManagedImportableProviderSession[] {
  // Keep the previous stable sort for invalid timestamps, whose comparisons return NaN.
  return providerResults
    .flatMap((list) => list)
    .sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime())
    .slice(0, maxItems);
}

function selectSingleBestImportableProviderSession(
  providerResults: readonly (readonly ManagedImportableProviderSession[])[],
): ManagedImportableProviderSession[] {
  let bestSession: ManagedImportableProviderSession | undefined;
  let bestTime = Number.NaN;
  for (let p = 0; p < providerResults.length; p += 1) {
    const list = providerResults[p]!;
    for (let i = 0; i < list.length; i += 1) {
      const session = list[i]!;
      const time = session.lastActivityAt.getTime();
      if (Number.isNaN(time)) {
        return sortImportableSessionsWithInvalidDates(providerResults, 1);
      }
      if (bestSession === undefined || time > bestTime) {
        bestSession = session;
        bestTime = time;
      }
    }
  }
  return bestSession === undefined ? [] : [bestSession];
}

function selectTopKImportableProviderSessionsWithHeap(
  providerResults: readonly (readonly ManagedImportableProviderSession[])[],
  maxItems: number,
): ManagedImportableProviderSession[] {
  const heapSessions: ManagedImportableProviderSession[] = [];
  heapSessions.length = maxItems;
  const heapTimes = new Float64Array(maxItems);
  const heapIndices = new Int32Array(maxItems);
  let seen = 0;
  let worstTime = Number.NaN;

  for (let p = 0; p < providerResults.length; p += 1) {
    const list = providerResults[p]!;
    for (let i = 0; i < list.length; i += 1) {
      const session = list[i]!;
      const time = session.lastActivityAt.getTime();
      if (Number.isNaN(time)) {
        return sortImportableSessionsWithInvalidDates(providerResults, maxItems);
      }
      if (seen < maxItems) {
        heapSessions[seen] = session;
        heapTimes[seen] = time;
        heapIndices[seen] = seen;
        seen += 1;
        if (seen === maxItems) {
          buildImportableSessionMinHeap(heapSessions, heapTimes, heapIndices, maxItems);
          worstTime = heapTimes[0]!;
        }
        continue;
      }
      if (time > worstTime) {
        heapSessions[0] = session;
        heapTimes[0] = time;
        heapIndices[0] = seen;
        siftDownImportableSessionMinHeap(heapSessions, heapTimes, heapIndices, 0, maxItems);
        worstTime = heapTimes[0]!;
      }
      seen += 1;
    }
  }

  return extractImportableSessionHeapDescending(heapSessions, heapTimes, heapIndices, maxItems);
}

function sortAllImportableProviderSessions(
  providerResults: readonly (readonly ManagedImportableProviderSession[])[],
  totalCount: number,
  maxItems: number,
): ManagedImportableProviderSession[] {
  const collected: Array<{
    session: ManagedImportableProviderSession;
    time: number;
    index: number;
  }> = [];
  collected.length = totalCount;
  let index = 0;
  for (let p = 0; p < providerResults.length; p += 1) {
    const list = providerResults[p]!;
    for (let i = 0; i < list.length; i += 1) {
      const session = list[i]!;
      const time = session.lastActivityAt.getTime();
      if (Number.isNaN(time)) {
        return sortImportableSessionsWithInvalidDates(providerResults, maxItems);
      }
      collected[index] = {
        session,
        time,
        index,
      };
      index += 1;
    }
  }
  collected.sort(comparePreExtractedImportableSessions);

  const result: ManagedImportableProviderSession[] = [];
  result.length = maxItems;
  for (let i = 0; i < maxItems; i += 1) {
    result[i] = collected[i]!.session;
  }
  return result;
}

/**
 * Merges importable sessions across provider result arrays and returns the top `limit`
 * ordered by descending `lastActivityAt` with stable input-order tie-breaking.
 * Lists with invalid dates retain the original sort behavior.
 *
 * Uses O(K) bounded min-heap selection when `1 < limit < totalCount` and `limit <= 1024`,
 * avoiding `flatMap` array materialization and O(N log N) full sorting.
 */
export function mergeTopImportableProviderSessions(
  providerResults: readonly (readonly ManagedImportableProviderSession[])[],
  limit: number,
): ManagedImportableProviderSession[] {
  if (Number.isNaN(limit) || limit <= 0) {
    return [];
  }

  let totalCount = 0;
  for (let p = 0; p < providerResults.length; p += 1) {
    totalCount += providerResults[p]!.length;
  }
  if (totalCount === 0) {
    return [];
  }

  let maxItems: number;
  if (!Number.isFinite(limit) || limit >= totalCount) {
    maxItems = totalCount;
  } else {
    maxItems = Math.trunc(limit);
    if (maxItems <= 0) {
      return [];
    }
  }

  if (maxItems === 1) {
    return selectSingleBestImportableProviderSession(providerResults);
  }

  if (maxItems < totalCount && maxItems <= IMPORTABLE_SESSION_TOP_K_HEAP_THRESHOLD) {
    return selectTopKImportableProviderSessionsWithHeap(providerResults, maxItems);
  }

  return sortAllImportableProviderSessions(providerResults, totalCount, maxItems);
}

export function commandMayHaveChangedExternalState(command: string): boolean {
  const normalized = command.toLowerCase();
  // Commands that operate on remote state and do NOT trigger local file
  // watchers. Local git mutations (commit, checkout, merge, rebase, reset,
  // pull) are already caught by watchers on .git/HEAD and refs/heads/.
  return (
    // Forge PR/MR operations across supported CLIs (GitHub `gh pr`, GitLab `glab mr`, Gitea `tea pr`, Forgejo `fj pr`)
    /\b(?:gh\s+pr\s+(?:merge|close|create|edit|comment|review)|glab\s+mr\s+(?:merge|close|create|update|note|approve)|(?:tea|fj)\s+pr\s+(?:merge|close|create|edit|comment|review))\b/.test(
      normalized,
    ) ||
    // Pushes to remote — local refs unchanged, but remote state (PR checks,
    // mergeable status) may shift immediately after.
    /\bgit\s+push\b/.test(normalized) ||
    // Fetches update refs/remotes/ which our watchers do not watch, so
    // ahead/behind counts can drift stale until the next refresh.
    /\bgit\s+fetch\b/.test(normalized)
  );
}

type PaseoToolsDelivery = "native" | "http" | "none";

interface SessionToolSupport {
  isInteractive: boolean;
  isInternal: boolean;
  generalEnabled: boolean;
  voiceActive: boolean;
  delivery: PaseoToolsDelivery;
  /** Which tool sentences the default system prompt may include for this agent. */
  promptTools: { orchestration: boolean; browser: boolean };
  capabilities: PluginSessionOpenCapabilities;
}

function supportsHttpMcpServers(capabilities: AgentCapabilityFlags): boolean {
  return capabilities.supportsMcpServers === true && capabilities.supportsHttpMcpServers !== false;
}

function isInternalResume(
  storedConfig: AgentSessionConfig,
  record: { internal?: boolean } | null,
  options: { internal?: boolean } | undefined,
): boolean {
  return storedConfig.internal === true || record?.internal === true || options?.internal === true;
}

function pluginPromptContext(
  appendSystemPrompt: string[] | undefined,
): Pick<AgentLaunchContext, "appendSystemPrompt"> {
  return appendSystemPrompt?.length ? { appendSystemPrompt } : {};
}

async function requireLaunchWrap(client: AgentClient): Promise<void> {
  if (client.supportsLaunchWrap !== true) throw new LaunchWrapUnsupportedError(client.provider);
  await client.requireLaunchWrap?.();
}

/**
 * A completed turn with its metrics sanitized and the model added; a replayed turn may have run
 * on another model than the agent has now, so it gets none.
 */
function withTurnMetrics(params: {
  agent: ActiveManagedAgent;
  event: AgentStreamEvent;
  options: HandleStreamEventOptions | undefined;
}): AgentStreamEvent {
  if (params.event.type !== "turn_completed") return params.event;
  const { agent } = params;
  const { metrics: reported, ...event } = params.event;
  const model = params.options?.fromHistory
    ? null
    : (agent.runtimeInfo?.model ?? agent.config.model);
  const metrics = withModelMetric(sanitizeAgentMetrics(reported), model);
  return metrics.length === 0 ? event : { ...event, metrics };
}

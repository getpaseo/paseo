import type { TimelineDelivery } from "./timeline-delivery.js";
export type { TimelineDelivery } from "./timeline-delivery.js";
import {
  AGENT_MODE_PERMISSION_TIERS,
  normalizeAgentModelDefinition,
  type AgentCapabilityFlags as ProtocolAgentCapabilityFlags,
  type AgentMetadata,
  type AgentMetric,
  type AgentMode as ProtocolAgentMode,
  type AgentModelDefinition,
  type AgentModePermissionTier,
  type AgentOptionControl,
  type AgentOptionSelectControl,
  type AgentOptionToggleControl,
  type AgentPermissionAction,
  type AgentPermissionRequest,
  type AgentPermissionRequestKind,
  type AgentPermissionResponse,
  type AgentPermissionUpdate,
  type AgentPersistenceHandle,
  type AgentPromptContentBlock,
  type AgentPromptInput,
  type AgentProvider,
  type AgentProviderNotice,
  type AgentRunOptions as ProtocolAgentRunOptions,
  type AgentRunResult,
  type AgentRuntimeInfo,
  type AgentSelectOption,
  type AgentSessionConfig as ProtocolAgentSessionConfig,
  type AgentTaskItem,
  type AgentTimelineItem,
  type AgentUsage,
  type McpServerConfig,
  type McpToolIdentity,
  type ProviderOptions,
  type ProviderSnapshotEntry as ProtocolProviderSnapshotEntry,
  type ProviderSwitchContextSummary,
  type ProviderSwitchTimelineItem,
  type ToolCallDetail,
  type ToolCallIconName,
  type ToolCallTimelineItem,
} from "@getpaseo/protocol/agent-types";
import type { ProviderInstallationInspection } from "@getpaseo/protocol/messages";
import type {
  ProviderCatalogRefreshMode,
  ProviderInspection,
  ProviderUpdateCheck,
  ProviderUpdateReport,
  ProviderUpdateResult,
} from "@getpaseo/plugin/server/provider";
import type { PaseoToolCatalog } from "./tools/types.js";

export { AGENT_MODE_PERMISSION_TIERS, normalizeAgentModelDefinition };
export type {
  AgentMetadata,
  AgentMetric,
  AgentModelDefinition,
  AgentModePermissionTier,
  AgentOptionControl,
  AgentOptionSelectControl,
  AgentOptionToggleControl,
  AgentPermissionAction,
  AgentPermissionRequest,
  AgentPermissionRequestKind,
  AgentPermissionResponse,
  AgentPermissionUpdate,
  AgentPersistenceHandle,
  AgentPromptContentBlock,
  AgentPromptInput,
  AgentProvider,
  AgentProviderNotice,
  AgentRunResult,
  AgentRuntimeInfo,
  AgentSelectOption,
  AgentTaskItem,
  AgentTimelineItem,
  AgentUsage,
  McpServerConfig,
  McpToolIdentity,
  ProviderSwitchContextSummary,
  ProviderSwitchTimelineItem,
  ToolCallDetail,
  ToolCallIconName,
  ToolCallTimelineItem,
};

export interface ProviderInstanceIdentity {
  id: string;
  label: string;
  extends: string | null;
}

export interface AgentMode extends ProtocolAgentMode {
  permissionTier?: AgentModePermissionTier;
}

export function filterSelectableAgentModels(
  models: AgentModelDefinition[] | undefined,
): AgentModelDefinition[] {
  return models?.filter((model) => model.isSelectable !== false) ?? [];
}

export interface ProviderSnapshotEntry extends ProtocolProviderSnapshotEntry {
  modes?: AgentMode[];
}

export interface AgentCreateConfigParent {
  provider: AgentProvider;
  modeId: string | null;
  isUnattended: boolean;
}

export interface ResolveAgentCreateConfigInput {
  provider: AgentProvider;
  requestedMode: string | undefined;
  providerOptions: ProviderOptions | undefined;
  parent: AgentCreateConfigParent | null;
  unattended: boolean;
  availableModes: AgentMode[] | undefined;
}

export interface ResolveAgentCreateConfigResult {
  modeId: string | undefined;
  providerOptions: ProviderOptions | undefined;
}

export interface AgentCreateConfigUnattendedInput {
  modeId: string | null;
  config: AgentSessionConfig;
  controls?: AgentOptionControl[];
  availableModes: AgentMode[];
}

export interface AgentCapabilityFlags extends ProtocolAgentCapabilityFlags {
  /** When false, HTTP MCP servers (such as Paseo's loopback endpoint) are not supported even if stdio MCP works. */
  supportsHttpMcpServers?: boolean;
  supportsNativePaseoTools?: boolean;
  /** When false, launch-only `pluginAppendSystemPrompt` instructions are ignored by this provider. */
  supportsAppendSystemPrompt?: boolean;
}

/** Internal admission constraints for a turn started from a plan review. */
export interface PlanReviewTurn {
  mode: "plan" | "implement";
  permissionRequestId: string;
  signal: AbortSignal;
}

export interface AgentRunOptions extends ProtocolAgentRunOptions {
  planReview?: PlanReviewTurn;
  clientMessageId?: string;
}

export interface AgentSteerOptions extends AgentRunOptions {
  /** Deny permissions that block this steer. An accepted steer must honor this contract. */
  clearPendingPermissions?: boolean;
}

// providerMessageId names the steered message in the provider's own history, when the provider
// mints one. Rewinding to the message needs it.
export type SteerResult =
  | { status: "accepted"; providerMessageId?: string }
  | { status: "unavailable" };

export interface SteerActiveTurnOptions extends AgentSteerOptions {
  /** Supersede only this proposal while delivering a review steer. */
  planPermissionRequestId?: string;
  expectedTurnId: string;
}

/** Only streamHistory supplies this evidence. It never belongs to a stored timeline row. */
export interface HistoryReply {
  messageId: string;
  status: "completed" | "unsuccessful" | "non_final";
}

export type AgentStreamEvent =
  | { type: "thread_started"; sessionId: string; provider: AgentProvider }
  | { type: "turn_started"; provider: AgentProvider; turnId?: string }
  | {
      type: "turn_completed";
      provider: AgentProvider;
      usage?: AgentUsage;
      turnId?: string;
      /** Shown on the completed turn's footer. */
      metrics?: AgentMetric[];
      /** True when a claimed replacement or ready queued follow-up is starting next. */
      nextTurnPending?: boolean;
    }
  | { type: "usage_updated"; provider: AgentProvider; usage: AgentUsage; turnId?: string }
  /** Full replacement of the metrics shown for the session. An empty list clears them. */
  | { type: "session_metrics_updated"; provider: AgentProvider; metrics: AgentMetric[] }
  | {
      type: "mode_changed";
      provider: AgentProvider;
      currentModeId: string | null;
      availableModes: AgentMode[];
    }
  | { type: "model_changed"; provider: AgentProvider; runtimeInfo: AgentRuntimeInfo }
  | {
      type: "thinking_option_changed";
      provider: AgentProvider;
      thinkingOptionId: string | null;
    }
  /**
   * The provider changed options on its own: after `createSession`/`resumeSession` or
   * `applyOptions` it ended up different from what it was given, or later it changed a setting
   * itself. The daemon stores the patch and forwards it; it does not undo it. `null` removes the
   * agent's own value. Only for changes that happen on the provider's own initiative: the result
   * of opening goes in `openOptionsPatch` and the result of `applyOptions` is its return value.
   */
  | { type: "options_changed"; provider: AgentProvider; patch: Record<string, unknown> }
  | {
      type: "turn_failed";
      provider: AgentProvider;
      error: string;
      code?: string;
      diagnostic?: string;
      turnId?: string;
    }
  | {
      type: "turn_canceled";
      provider: AgentProvider;
      reason: string;
      turnId?: string;
      nextTurnPending?: boolean;
    }
  | {
      type: "timeline";
      item: AgentTimelineItem;
      historyReply?: HistoryReply;
      provider: AgentProvider;
      turnId?: string;
      timestamp?: string;
      turnMetrics?: AgentMetric[];
    }
  | {
      type: "permission_requested";
      provider: AgentProvider;
      request: AgentPermissionRequest;
      turnId?: string;
    }
  | {
      type: "permission_resolved";
      provider: AgentProvider;
      requestId: string;
      resolution: AgentPermissionResponse;
      turnId?: string;
    }
  | {
      type: "attention_required";
      provider: AgentProvider;
      reason: "finished" | "error" | "permission";
      timestamp: string;
    }
  | {
      type: "provider_subagent";
      provider: AgentProvider;
      event: import("./provider-subagents/store.js").ProviderSubagentInputEvent;
    }
  | {
      /** Full replacement of the agent's live background work (shells, monitors…). */
      type: "background_work";
      provider: AgentProvider;
      items: import("./background-work/index.js").AgentBackgroundWorkInput[] | null;
    }
  | {
      /**
       * A shell command finished without a tool call of its own in the timeline. The daemon uses
       * it to refresh workspace state, as it does for a completed shell tool call.
       */
      type: "command_finished";
      provider: AgentProvider;
      command: string;
    }
  | {
      /**
       * Account usage the provider saw while working. The daemon merges it into the cached report
       * of the account the agent runs under; it never reaches the timeline.
       */
      type: "usage_observed";
      provider: AgentProvider;
      /** The usage source whose report the windows belong to. */
      sourceId: string;
      windows: import("@getpaseo/plugin/server/usage").UsageWindow[];
      balances?: import("@getpaseo/plugin/server/usage").UsageBalance[];
      planLabel?: string;
    };

export function getAgentStreamEventTurnId(event: AgentStreamEvent): string | undefined {
  return "turnId" in event ? event.turnId : undefined;
}

export type TurnTerminalEvent = Extract<
  AgentStreamEvent,
  { type: "turn_completed" | "turn_canceled" | "turn_failed" }
>;

export function isTurnTerminalEvent(event: AgentStreamEvent): event is TurnTerminalEvent {
  return (
    event.type === "turn_completed" ||
    event.type === "turn_canceled" ||
    event.type === "turn_failed"
  );
}

/** A requested turn was canceled before the provider accepted it. */
export class AgentTurnStartCanceledError extends Error {
  constructor(message = "Turn was canceled before starting") {
    super(message);
    this.name = "AgentTurnStartCanceledError";
  }
}

export type AgentSlashCommandKind = "command" | "skill";

/**
 * Represents a slash command available in an agent session.
 * Commands are executed by sending them as prompts with / prefix.
 */
export interface AgentSlashCommand {
  name: string;
  description: string;
  argumentHint: string;
  kind?: AgentSlashCommandKind;
}

export interface ListImportableSessionsOptions {
  /** Aborts provider work when the caller stops waiting for a listing. */
  signal?: AbortSignal;
  providerOptions?: ProviderOptions;
  limit?: number;
  /** Optional case-insensitive descriptor search text. */
  query?: string;
  /**
   * Maximum number of cheap persisted-session candidates to inspect before
   * applying the result limit. Providers must cap this at 500.
   */
  scanLimit?: number;
  /**
   * Optional cwd hint. Providers that can cheaply pre-filter importable
   * sessions by working directory should do so before doing expensive work.
   */
  cwd?: string;
}

export interface ImportableProviderSession {
  providerHandleId: string;
  cwd: string;
  title: string | null;
  firstPromptPreview: string | null;
  lastPromptPreview: string | null;
  lastActivityAt: Date;
}

export interface ImportProviderSessionInput {
  providerHandleId: string;
  cwd: string;
}

export interface ImportProviderSessionContext {
  config: AgentSessionConfig;
  storedConfig: AgentSessionConfig;
  launchContext?: AgentLaunchContext;
}

export interface ImportedTimelineEntry {
  item: AgentTimelineItem;
  timestamp?: string;
  /** Set on the last entry of a turn the provider reported stats for. */
  turnMetrics?: AgentMetric[];
}

export interface ImportedProviderSession {
  session: AgentSession;
  config: AgentSessionConfig;
  persistence: AgentPersistenceHandle;
  timeline: ImportedTimelineEntry[];
  sessionMetrics?: AgentMetric[];
  providerSubagentEvents?: Extract<AgentStreamEvent, { type: "provider_subagent" }>[];
}

/**
 * What a conversation rewind removed from the provider session. `at_target`: the target prompt and
 * everything after it. `after`: the provider kept history through the prompt `retainedMessageId`
 * only (null: it kept nothing), which can cut earlier than the target.
 */
export type ConversationRewindCut =
  | { kind: "at_target" }
  | { kind: "after"; retainedMessageId: string | null };

/**
 * How a conversation rewind the provider finished ended: a cut, or `unreported` when the provider
 * finished without saying what it removed. Paseo then judges it from the prompts a resumed
 * session's `streamHistory` replays.
 */
export type ConversationRewindResult = ConversationRewindCut | { kind: "unreported" };

/** The provider conversation is known to be unchanged; the rewind can be abandoned. */
export class RewindNotAppliedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RewindNotAppliedError";
  }

  /** Marks a failure that happened before the provider conversation could change. */
  static from(error: unknown): RewindNotAppliedError {
    if (error instanceof RewindNotAppliedError) return error;
    return new RewindNotAppliedError(error instanceof Error ? error.message : String(error), {
      cause: error,
    });
  }
}

/**
 * The provider applied the rewind with a known cut, then failed while refreshing its local
 * session state. Paseo commits the confirmed cut and lets Reload reopen the session.
 */
export class RewindAppliedError extends Error {
  constructor(
    readonly cut: ConversationRewindCut,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "RewindAppliedError";
  }

  static from(cut: ConversationRewindCut, error: unknown): RewindAppliedError {
    if (error instanceof RewindAppliedError) return error;
    return new RewindAppliedError(cut, error instanceof Error ? error.message : String(error), {
      cause: error,
    });
  }
}

// COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01. The daemon folds the protocol
// field into `providerOptions` at its edge; drop this `Omit` when the field goes.
export interface AgentSessionConfig extends Omit<ProtocolAgentSessionConfig, "featureValues"> {
  /**
   * Daemon-level instructions appended at runtime. This is deliberately not
   * persisted into agent config so daemon setting changes apply cleanly.
   */
  daemonAppendSystemPrompt?: string;
  /** Plugin instructions for this launch; never persisted. */
  pluginAppendSystemPrompt?: string[];
}

export interface AgentLaunchContext {
  /** Launch-only instructions contributed by plugins. */
  appendSystemPrompt?: string[];
  /** Launch-only plugin MCP servers and their owners; never persisted. */
  mcpServers?: Record<string, McpServerConfig>;
  mcpServerOwners?: Record<string, string>;
  agentId?: string;
  env?: Record<string, string>;
  /** Spawn the harness as `[...wrap, command, ...args]`. Selected by a plugin hook; never persisted. */
  wrap?: readonly [string, ...string[]];
  /**
   * Runtime-only permission for project-controlled Pi resources. This must be
   * derived from the owning workspace, never persisted in AgentSessionConfig.
   */
  approveProjectResources?: boolean;
  /**
   * Runtime-only internal Paseo tools. This must never be persisted into
   * AgentSessionConfig; providers may adapt it to their native tool surface.
   */
  paseoTools?: PaseoToolCatalog;
}

export interface AgentCreateSessionOptions {
  /**
   * Whether the provider should leave a durable native session behind.
   * Defaults to true. Providers that cannot honor false should no-op.
   */
  persistSession?: boolean;
  /**
   * Model ids added by provider configuration (`models` / `additionalModels`).
   * Providers that validate against runtime-advertised models must accept these.
   */
  configuredModelIds?: readonly string[];
}

/** What a resumed session is for: driving the agent, or reading what it already did. */
export type AgentResumePurpose = "interactive" | "history";

/** Runtime-only intent for a persisted-session resume. Never persist this option. */
export interface AgentResumeSessionOptions {
  /** Defaults to interactive. History loading may be read-only for archived native sessions. */
  purpose?: AgentResumePurpose;
  /**
   * When true, `overrides` is the complete desired config (omitted fields mean cleared back to
   * provider defaults) rather than a partial patch over persistence metadata.
   */
  authoritativeConfig?: boolean;
  /** See AgentCreateSessionOptions.configuredModelIds. */
  configuredModelIds?: readonly string[];
}

/**
 * Resolves the effective session config for a resume. When `authoritativeConfig` is true,
 * `overrides` is required and treated as the complete desired config (only `cwd` may fall back
 * to persistence metadata); otherwise `overrides` is a partial patch over `metadata`.
 */
export function resolveResumeSessionConfig(input: {
  provider: AgentProvider;
  metadata: Partial<AgentSessionConfig>;
  overrides?: Partial<AgentSessionConfig>;
  authoritativeConfig?: boolean;
  fallbackCwd?: string;
}): AgentSessionConfig {
  const cwd = input.overrides?.cwd ?? input.metadata.cwd ?? input.fallbackCwd;
  if (!cwd) {
    throw new Error(`${input.provider} resume requires the original working directory`);
  }
  if (input.authoritativeConfig) {
    if (!input.overrides) {
      throw new Error(
        `authoritativeConfig resume for provider '${input.provider}' requires a complete config`,
      );
    }
    return {
      ...input.overrides,
      provider: input.provider,
      cwd,
    };
  }
  return {
    ...input.metadata,
    ...input.overrides,
    provider: input.provider,
    cwd,
  };
}

/**
 * Returned by respondToPermission when the permission resolution requires
 * a follow-up turn (e.g. Codex plan approval → implementation).
 */
export interface AgentPermissionResult {
  followUpPrompt?: AgentPromptInput;
}

export interface AgentPermissionResolutionOptions {
  /** Release a blocking native plan prompt while retaining the proposal for a separate turn. */
  deferPlanApproval?: true;
  /** Withdraw a plain plan approval before the provider commits it. */
  planApprovalSignal?: AbortSignal;
}

export interface AgentUsageSession {
  launch?: import("@getpaseo/plugin/server/provider").ProviderLaunch;
  provider: string;
  model?: string;
  env: Record<string, string>;
  sessionKey: string;
}

/** An enabled provider that runs under the host's own env, supplied to host usage discovery. */
export interface HostUsageProvider {
  id: string;
  label: string;
  /** Base provider ID (the provider it extends, or its own ID). */
  provider: string;
}

/** One configuration's enabled providers, as host usage discovery needs them. */
export interface UsageProviders {
  /** Providers configured with their own env, command or instance settings. */
  environments: ProviderUsageEnvironment[];
  /** Providers that launch with nothing of their own, so they run on the host's logins. */
  hostProviders: HostUsageProvider[];
}

/** An enabled provider configured with its own env, supplied to host usage discovery. */
export interface ProviderUsageEnvironment {
  /** The configured provider's own ID. */
  id: string;
  /** The provider's own folder, when it has one. */
  managedDirPath?: string;
  /** Base provider ID (the provider a custom provider extends, or its own ID). */
  provider: string;
  /** Provider display label, used to name logins discovered through it. */
  label: string;
  /** Effective launch environment for the provider (sanitized at the usage registry boundary). */
  env: Record<string, string>;
  /** Keys explicitly configured in the provider's own `env` override, when known. */
  configuredEnvKeys?: readonly string[];
  /** Resolved command/args for the provider, used daemon-side to suppress wrapper disk fallback. */
  launch?: Pick<import("@getpaseo/plugin/server/provider").ProviderLaunch, "command" | "args">;
}

export interface AgentSession {
  /** Persist the session's current handle immediately after an interactive resume. */
  readonly persistenceUpdatedOnResume?: boolean;
  usageSession?(): AgentUsageSession | null;
  readonly provider: AgentProvider;
  readonly id: string | null;
  readonly capabilities: AgentCapabilityFlags;
  /** Composer controls over top-level option keys. Values come from the agent's effective options. */
  readonly controls?: AgentOptionControl[];
  /**
   * How the session ended up different from the options it was opened with, as a patch (`null`
   * removes a key). Set by the time `createSession`/`resumeSession` resolves; the daemon stores it
   * before the agent is published.
   */
  readonly openOptionsPatch?: Record<string, unknown>;
  /** New provider-owned rows to commit on registration. streamHistory must also
   * replay them at their original timestamps; restored sessions omit old rows. */
  readonly initialTimeline?: ImportedTimelineEntry[];
  run(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<AgentRunResult>;
  /** Returns an ID unique across the agent lifetime, including resumed sessions and daemon restarts. */
  startTurn(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<{ turnId: string }>;
  steerActiveTurn?(prompt: AgentPromptInput, options: SteerActiveTurnOptions): Promise<SteerResult>;
  subscribe(
    callback: (event: AgentStreamEvent, delivery?: TimelineDelivery) => void,
    /** Only the timeline owner can decide and acknowledge delivery. */
    options?: { timelineOwner: true },
  ): () => void;
  streamHistory(): AsyncGenerator<AgentStreamEvent>;
  getRuntimeInfo(): Promise<AgentRuntimeInfo>;
  getAvailableModes(): Promise<AgentMode[]>;
  getCurrentMode(): Promise<string | null>;
  setMode(modeId: string): Promise<void | AgentProviderNotice>;
  getPendingPermissions(): AgentPermissionRequest[];
  /** A provider-held plan approval whose native request was released and survives turn termination. */
  getDeferredPlanApprovalId?(): string | undefined;
  respondToPermission(
    requestId: string,
    response: AgentPermissionResponse,
    options?: AgentPermissionResolutionOptions,
  ): Promise<AgentPermissionResult | void>;
  /**
   * Null until a new provider process could resume this session. Reload, idle runtime collection
   * and daemon restart resume whatever handle was stored. With no handle, AgentManager stores
   * `getRuntimeInfo().sessionId` as one, so that ID follows the same rule.
   */
  describePersistence(): AgentPersistenceHandle | null;
  /**
   * Resolve once every foreground turn that predates this call can no longer run or become active.
   * Calling while already idle is a successful no-op. Reject only when foreground ownership is
   * still uncertain.
   */
  interrupt(): Promise<void>;
  /** Forcibly terminate an unresponsive runtime when a graceful interrupt does not settle. */
  forceInterrupt?(): Promise<void>;
  /** Stop one currently owned background item and wait for provider confirmation. */
  stopBackgroundWork?(id: string): Promise<void>;
  /** True only when releasing this runtime loses no background work or pending replies.
   * An optional additional veto: missing methods use daemon baseline eligibility;
   * implemented checks that reject or return false keep the runtime resident. */
  canStopRuntime?(): Promise<boolean>;
  /**
   * True while work this session started will start another turn by itself, such as a
   * background task that reports back when it ends. Recurring triggers do not count.
   */
  hasPendingWakeup?(): boolean;
  /** Release live runtime resources without archiving or deleting the durable native session. */
  close(): Promise<void>;
  listCommands?(): Promise<AgentSlashCommand[]>;
  /** A returned model is the effective selection committed by this mutation.
   * Returning void means the requested selection was accepted. No status read is required. */
  setModel?(modelId: string | null): Promise<void | { model: string | null }>;
  setThinkingOption?(thinkingOptionId: string | null): Promise<void | AgentProviderNotice>;
  /**
   * Apply an options patch. `options` holds only the keys the patch touches, resolved against
   * the `config.json` defaults; `null` means nothing is set for the key, so return it to the
   * session's own default if that can be done. Leave every other setting alone. Throw to reject a
   * value, or a key the running session cannot apply (one the provider reads only when it
   * opens): the daemon stores the patch only when this resolves, so a stored option always
   * describes what runs, and the call is all-or-nothing.
   * Emit nothing from here. Return the options the session ended up with when they differ from
   * the request (a patch, `null` removes a key), for example a value it kept because it could not
   * be reverted; the daemon stores it together with the patch. When a throw leaves the session's
   * state moved anyway, report the moved values once as `options_changed` after the call has
   * ended, so the stored options still match what runs.
   */
  applyOptions?(options: ProviderOptions): Promise<Record<string, unknown> | void>;
  /**
   * Rewinds the provider conversation to before the prompt `messageId`. Resolves with what the
   * provider actually removed; `void` means exactly the target and everything after it. Rejects
   * with `RewindNotAppliedError` only when the conversation is known to be unchanged; any other
   * rejection leaves the outcome unknown, and Paseo judges it later from the prompts `streamHistory`
   * replays once the session is resumed.
   */
  revertConversation?(input: { messageId: string }): Promise<ConversationRewindResult | void>;
  revertFiles?(input: { messageId: string }): Promise<void>;
  /** `revertConversation` plus file changes, with the same outcome contract. */
  revertBoth?(input: { messageId: string }): Promise<ConversationRewindResult | void>;
  /**
   * Out-of-band prompt handler. When non-null, the manager runs the returned
   * handler instead of allocating a turn. The handler emits stream events
   * directly via the provided `emit` callback, which routes through the
   * manager's persistence + broadcast pipeline. The active foreground turn
   * (if any) is left untouched, so this is how mid-turn side-effect commands
   * (e.g. /goal pause) reach the provider without canceling the running turn.
   */
  tryHandleOutOfBand?(prompt: AgentPromptInput): {
    /** True when run waits for completion, including any provider-side work. */
    settlesOnReturn?: boolean;
    run(ctx: { emit: (event: AgentStreamEvent) => void }): Promise<void>;
  } | null;
}

export type FetchCatalogOptions = { providerOptions?: ProviderOptions } & (
  | {
      scope: "global";
      force: boolean;
    }
  | {
      scope: "workspace";
      cwd: string;
      force: boolean;
    }
);

export interface ProviderRefreshContext {
  readonly signal: AbortSignal;
  /** Track an upstream operation so timeout errors identify the work still pending. */
  runActivity<T>(name: string, operation: () => Promise<T>): Promise<T>;
}

export interface ProviderCatalog {
  models: AgentModelDefinition[];
  modes: AgentMode[];
  defaultModeId?: string | null;
  /** Part of discovery failed, so the catalogue omits models the provider could not confirm. */
  incomplete?: boolean;
  /**
   * For a provider whose sessions read the catalogue back. A probe supplied with a
   * ProviderRefreshContext changes nothing itself; the snapshot manager calls this once it
   * accepts the result, so a superseded or rejected probe never reaches sessions or controls.
   */
  onPublished?: () => void;
}

export interface ResolveAgentDefaultModeInput {
  config: AgentSessionConfig;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

export interface AgentDraftControls {
  controls: AgentOptionControl[];
  options: ProviderOptions;
}

export interface AgentClientInstallationContext {
  /** Aborted when Paseo stops waiting for the result. */
  signal: AbortSignal;
}

export interface AgentClientInstallation {
  installUrl?: string;
  updateUrl?: string;
  inspect?(context: AgentClientInstallationContext): Promise<ProviderInspection>;
  /** See `ProviderInstallation.checkForUpdates` in the plugin contract. */
  checkForUpdates?(context: AgentClientUpdateCheckContext): Promise<ProviderUpdateCheck>;
  /** Runs the provider's updater. See `ProviderInstallation.update` in the plugin contract. */
  update?(context: AgentClientUpdateContext): Promise<ProviderUpdateResult>;
}

export interface AgentClientUpdateCheckContext extends AgentClientInstallationContext {
  /** The version `inspect` reported, as written. Absent when it reported none or there is no `inspect`. */
  installedVersion?: string;
}

export interface AgentClientUpdateContext extends AgentClientInstallationContext {
  report(event: ProviderUpdateReport): void;
}

/** What the daemon gives a provider's diagnostic report. */
export interface AgentClientDiagnosticContext {
  /**
   * The installation as the provider's Installation row shows it, under the same deadline and
   * cache. Undefined when the provider does not report its installation.
   */
  inspectInstallation(): Promise<ProviderInstallationInspection | undefined>;
}

export type AgentClientAvailability =
  | { status: "available" }
  | { status: "unavailable" }
  | { status: "error"; message: string };

/**
 * A client's availability by the one rule everything shares: its detailed check when it has one,
 * otherwise its boolean answer, where false means the binary is missing.
 */
export async function checkClientAvailability(
  client: Pick<AgentClient, "checkAvailability" | "isAvailable">,
  signal?: AbortSignal,
  options?: FetchCatalogOptions,
): Promise<AgentClientAvailability> {
  if (client.checkAvailability) return client.checkAvailability(signal, options);
  return { status: (await client.isAvailable(signal, options)) ? "available" : "unavailable" };
}

/** A provider instance that has a directory of its own. */
export interface NativeSessionStoreInstance {
  directories: import("@getpaseo/plugin/server/provider").ProviderInstanceContext["directories"];
  /** What the user set in the instance's own `env`. */
  env: Readonly<Record<string, string>>;
}

export interface AgentClient {
  /**
   * Internal identity of a native session store shared across provider profiles. Pass `instance`
   * for one with its own directory: its launch is not resolved yet, so the settings do not show it.
   */
  nativeSessionStoreKey?(instance?: NativeSessionStoreInstance): string;

  resolveUsageLaunch?(): Promise<
    import("@getpaseo/plugin/server/provider").ProviderLaunch | undefined
  >;
  readonly provider: AgentProvider;
  readonly capabilities: AgentCapabilityFlags;
  /** How ProviderSnapshotManager schedules and caches catalog discovery for this client. */
  readonly catalogRefresh?: ProviderCatalogRefreshMode;
  /** Sessions honor `AgentLaunchContext.wrap`. The provider registry sets it from the provider contract. */
  supportsLaunchWrap?: boolean;
  /** Throw unless the live provider runtime can apply a wrap. Plugin providers connect to learn it. */
  requireLaunchWrap?(): Promise<void>;
  /**
   * Create the agent with `config.providerOptions` (defaults already merged in). Emit nothing
   * about options while creating. If the agent ended up different from the options, say so in the
   * session's `openOptionsPatch`.
   */
  createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
    options?: AgentCreateSessionOptions,
  ): Promise<AgentSession>;
  /** Same contract as `createSession`: open with the options, report any difference in `openOptionsPatch`. */
  resumeSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    launchContext?: AgentLaunchContext,
    options?: AgentResumeSessionOptions,
  ): Promise<AgentSession>;
  /** Equal keys share availability and catalogue discovery within this configured client.
   * Include the execution environment and effective configuration; omit to use target identity.
   * force must not affect identity. Resolve before every cache lookup. */
  getCatalogCacheKey?(options: FetchCatalogOptions): Promise<string | undefined>;
  /**
   * Opaque token for the local files the catalogue was discovered from, such as the CLI binary.
   * A change refreshes a cached catalogue on the next read. Runs on every such read, so it may
   * stat files but must not start a process.
   */
  getCatalogBinaryFingerprint?(options: FetchCatalogOptions): Promise<string | undefined>;
  /**
   * Discover models and modes together. Implementations may use one upstream
   * process, separate upstream calls, static modes, or private helpers; callers
   * outside the provider do not get separate runtime model/mode probes.
   * The registry is responsible for merging configured model overrides.
   * ProviderSnapshotManager supplies a shared context. Providers must pass its
   * signal downstream and finish resource cleanup before rejecting on abort.
   */
  fetchCatalog(
    options: FetchCatalogOptions,
    context?: ProviderRefreshContext,
  ): Promise<ProviderCatalog>;
  /**
   * The models provider configuration declares, one per ID, handed over when the client is built,
   * so runtime controls can follow what those entries say.
   */
  declareConfiguredModels?(models: readonly AgentModelDefinition[]): void;
  /** Fill in provider defaults for a configured model that `catalogModels` does not list. */
  resolveConfiguredModel?(
    model: AgentModelDefinition,
    catalogModels: readonly AgentModelDefinition[],
  ): AgentModelDefinition;
  resolveDefaultModeId?(input: ResolveAgentDefaultModeInput): Promise<string | undefined>;
  resolveCreateConfig?(input: ResolveAgentCreateConfigInput): ResolveAgentCreateConfigResult;
  isCreateConfigUnattended?(input: AgentCreateConfigUnattendedInput): boolean;
  listCommands?(config: AgentSessionConfig): Promise<AgentSlashCommand[]>;
  /**
   * The controls of a draft, with the options a session opened from `config` would run with:
   * `config.providerOptions` (defaults already merged in) plus what the provider resolves
   * natively for the ones nobody set.
   */
  listControls?(config: AgentSessionConfig): Promise<AgentDraftControls>;
  /** Effective options: provider defaults from `config.json` deep-merged with the agent's own. */
  effectiveOptions?(own: ProviderOptions | undefined): ProviderOptions;
  /**
   * Capabilities for a session opened with these provider options (defaults already merged in).
   * Providers whose session capabilities depend on `providerOptions` implement this; others use `capabilities`.
   */
  resolveCapabilities?(providerOptions: ProviderOptions | undefined): AgentCapabilityFlags;
  listImportableSessions?(
    options?: ListImportableSessionsOptions,
  ): Promise<ImportableProviderSession[]>;
  importSession?(
    input: ImportProviderSessionInput,
    context: ImportProviderSessionContext,
  ): Promise<ImportedProviderSession>;
  /**
   * Check availability in the catalogue target when supplied (CLI binary is installed).
   * Returns true if available, false otherwise.
   */
  isAvailable(signal?: AbortSignal, options?: FetchCatalogOptions): Promise<boolean>;
  /**
   * Detailed availability check distinguishing a missing binary (`"unavailable"`) from an
   * installed binary that fails readiness checks (`"error"` with an actionable message).
   */
  checkAvailability?(
    signal?: AbortSignal,
    options?: FetchCatalogOptions,
  ): Promise<AgentClientAvailability>;
  getDiagnostic?(context: AgentClientDiagnosticContext): Promise<{ diagnostic: string }>;
  /**
   * Installation links and the installed version. The same contract as plugin providers'
   * `ProviderRegistration.installation`; built-ins resolve their own launch inside `inspect`.
   * Never consulted by availability, discovery, or session creation.
   */
  readonly installation?: AgentClientInstallation;
  /**
   * Archive a durable native session (best-effort). Runtime release belongs to AgentSession.close().
   * Called when Paseo archives an agent so the provider's own UI reflects the same state.
   */
  archiveNativeSession?(handle: AgentPersistenceHandle): Promise<void>;
  /**
   * Unarchive a durable native session in the provider.
   * Called before Paseo clears its archived flag so provider resume can succeed.
   */
  unarchiveNativeSession?(handle: AgentPersistenceHandle): Promise<void>;
  /**
   * Release any provider-owned resources held by this client (background
   * processes, sockets, cached subprocesses, etc.). Called when the daemon
   * shuts down. Must be idempotent.
   */
  shutdown?(): Promise<void>;
  /**
   * This client was replaced by one built from newer configuration. Release what it holds once no
   * session runs on it. Unlike `shutdown`, it never ends a session or anything other clients share.
   */
  retire?(): void;
}

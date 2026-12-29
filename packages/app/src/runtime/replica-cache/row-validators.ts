import type { PluginTimelineData } from "@getpaseo/plugin";
import type { AccessAccountSummary } from "@getpaseo/protocol/access";
import {
  AGENT_LIFECYCLE_STATUSES,
  type AgentLifecycleStatus,
} from "@getpaseo/protocol/agent-lifecycle";
import {
  TOOL_CALL_ICON_NAMES,
  type AgentMetric,
  type AgentMode,
  type AgentOptionControl,
  type AgentRuntimeInfo,
  type JsonValue,
  type ToolCallDetail,
  type ToolCallIconName,
  type ToolCallTimelineItem,
  type UserMessageAuthor,
} from "@getpaseo/protocol/agent-types";
import type {
  AgentBackgroundWorkSummary,
  ForgeWeb,
  WorkspaceScriptPayload,
} from "@getpaseo/protocol/messages";
import type { WorkspaceScriptTunnel } from "@getpaseo/protocol/tunnels";
import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";
import type { TodoEntry } from "@/types/stream";

// A saved chat is trusted only when this version wrote it. Builds before #15002 could save a chat
// with rows missing, repeated or stuck in an old state, under a range the daemon answers as
// current, so it would never be corrected. Their copies have no version. A rejected chat is read
// from the daemon when it is next opened; no other row kind is touched.
export const TIMELINE_VERSION = 1 as const;
// A checkpoint is trusted only when this version wrote it. Earlier writers could store one for a
// directory the cache no longer held: unversioned ones after an overlapping refresh, version 1
// after an eviction, version 2 after another tab evicted the host. Version 3 was written before
// the app received workspaces with no project: the daemon left them out of those responses but
// still advanced the cursor past them, so catching up from it would never send them. Version 4 was
// written before asleep agents persisted modes, controls, options, and runtimeInfo (and before the
// daemon persisted asleep modes and capabilities). Rejecting them revalidates directory contents
// once without evicting cached rows or timelines.
export const DIRECTORY_CHECKPOINT_VERSION = 5 as const;

export interface StoredTimelinePosition {
  epoch: string;
  seq: number;
  // COMPAT(timelineRewindOperations): absent on caches written before rows were anchored, added in
  // v0.18.0, remove after 2027-05-25. Such a cache is not restored; the chat loads its tail instead.
  anchorSeq?: number;
}

export type StoredTaskActivity =
  | { type: "created"; count: number }
  | { type: "added" | "started" | "completed"; task: string };

interface StoredTimelineItemBase {
  id: string;
  timelineCursor?: StoredTimelinePosition;
  turnMetrics?: AgentMetric[];
  // COMPAT(active-turn-membership): absent on caches written before turn membership.
  turnId?: string;
  timestamp: string;
}

export type StoredTimelineItem =
  | (StoredTimelineItemBase & {
      kind: "user_message";
      clientMessageId?: string;
      messageId?: string;
      text: string;
      author?: UserMessageAuthor;
    })
  | (StoredTimelineItemBase & {
      kind: "assistant_message";
      messageId?: string;
      text: string;
    })
  | (StoredTimelineItemBase & {
      kind: "thought";
      text: string;
      status: "loading" | "ready";
    })
  | (StoredTimelineItemBase & {
      kind: "todo_list";
      provider: string;
      items: TodoEntry[];
      activity: StoredTaskActivity;
    })
  | (StoredTimelineItemBase & {
      kind: "notification";
      sourceType: "error" | "notification";
      level: "info" | "warning" | "error";
      message: string;
    })
  | (StoredTimelineItemBase & {
      kind: "compaction";
      status: "loading" | "completed";
      trigger?: "auto" | "manual";
      preTokens?: number;
    })
  | (StoredTimelineItemBase & {
      kind: "provider_switch";
      fromProvider: string;
      toProvider: string;
      fromModel?: string | null;
      toModel?: string | null;
      fromSessionId?: string | null;
      toSessionId?: string | null;
      context: {
        includedItems: number;
        truncated: boolean;
        charCount: number;
        budgetChars: number;
        omittedReasons?: string[];
      };
    })
  | (StoredTimelineItemBase & {
      kind: "tool_call";
      provider: string;
      item: ToolCallTimelineItem;
    })
  | (StoredTimelineItemBase & {
      kind: "plugin";
      pluginId: string;
      pluginItemId: string;
      itemKind: string;
      version: number;
      data: PluginTimelineData;
    });

export interface StoredTimelineRange {
  epoch: string;
  startSeq: number;
  endSeq: number;
  activeSegmentStartSeq?: number;
}

export interface StoredUnsettledTurn {
  turnId: string | null;
  startedAt: string | null;
}

export interface StoredTimeline {
  version: typeof TIMELINE_VERSION;
  agentId: string;
  items: StoredTimelineItem[];
  range: StoredTimelineRange | null;
  hasOlder: boolean;
  unsettledTurn?: StoredUnsettledTurn;
}

export interface StoredAgentCapabilities {
  supportsStreaming: boolean;
  supportsSessionPersistence: boolean;
  supportsSessionListing?: boolean;
  supportsDynamicModes: boolean;
  supportsMcpServers: boolean;
  supportsReasoningStream: boolean;
  supportsToolInvocations: boolean;
  supportsRewindConversation?: boolean;
  supportsRewindFiles?: boolean;
  supportsRewindBoth?: boolean;
  // COMPAT(supportsActiveTurnSteering): written by v0.21.1 caches, remove after 2027-06-16.
  supportsActiveTurnSteering?: boolean;
  [key: string]: boolean | undefined;
}

export interface StoredAgentSnapshot {
  id: string;
  provider: string;
  cwd: string;
  workspaceId?: string;
  model: string | null;
  options?: Record<string, unknown>;
  controls?: AgentOptionControl[];
  thinkingOptionId?: string | null;
  createdAt: string;
  updatedAt: string;
  lastUserMessageAt: string | null;
  status: AgentLifecycleStatus;
  backgroundWork?: AgentBackgroundWorkSummary;
  waitingOn?: number;
  activeTurn?: { turnId: string; startedAt: string | null } | null;
  capabilities: StoredAgentCapabilities;
  currentModeId: string | null;
  availableModes: AgentMode[];
  pendingPermissions: never[];
  persistence: null;
  runtimeInfo?: AgentRuntimeInfo;
  lastError?: string;
  title: string | null;
  labels: Record<string, string>;
  metadata: Record<string, JsonValue>;
  background?: boolean;
  requiresAttention?: boolean;
  attentionReason?: "finished" | "error" | "permission" | null;
  attentionTimestamp?: string | null;
  archivedAt?: string | null;
}

export type StoredAgentTurn =
  | { phase: "idle" }
  | { phase: "open"; turnId: string | null; startedAt: string | null };

export interface StoredAgent {
  snapshot: StoredAgentSnapshot;
  turn?: StoredAgentTurn;
  projectPlacement?: Agent["projectPlacement"];
  lastActivityAt: string;
}

export interface StoredWorkspace {
  parentWorkspaceId?: string;
  createdAt: string | null;
  lastUserMessageAt: string | null;
  id: string;
  projectId: string | null;
  projectDisplayName: string | null;
  projectCustomName: string | null;
  projectCustomIconRevision: string | null;
  projectRootPath: string | null;
  workspaceDirectory: string;
  worktreeSlug?: string;
  projectKind: "git" | "non_git" | "directory" | null;
  workspaceKind: "directory" | "local_checkout" | "checkout" | "worktree";
  background: boolean;
  name: string;
  title: string | null;
  branch?: string | null;
  pinnedAt: string | null;
  labels?: string[];
  metadata: Record<string, JsonValue>;
  status: "needs_input" | "failed" | "running" | "waiting" | "attention" | "done";
  statusEnteredAt: string | null;
  waitingOn: number | null;
  heartbeatCount: number | null;
  activityAt: null;
  archivingAt: string | null;
  diffStat: { additions: number; deletions: number } | null;
  scripts: WorkspaceScriptPayload[];
  gitRuntime?: WorkspaceDescriptor["gitRuntime"];
  githubRuntime?: WorkspaceDescriptor["githubRuntime"];
  forge?: string;
  forgeWeb?: ForgeWeb;
}

export interface StoredProject {
  projectId: string;
  projectKey?: string;
  projectDisplayName: string;
  projectCustomName: string | null;
  projectCustomIconRevision: string | null;
  projectIconRevision?: string;
  projectRootPath: string;
  projectKind: "git" | "non_git" | "directory";
}

export interface StoredDirectoryCursor {
  generation: string;
  afterSeq: number;
}

export interface StoredDirectoryCheckpoint {
  projects?: StoredDirectoryCursor;
  workspaces?: StoredDirectoryCursor;
  agents?: StoredDirectoryCursor;
}

const hasOwn = Object.prototype.hasOwnProperty;

const ISO_DATETIME_RE =
  /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z$/;

const AGENT_STATUSES: ReadonlySet<string> = new Set(AGENT_LIFECYCLE_STATUSES);
const TOOL_CALL_ICONS: ReadonlySet<string> = new Set(TOOL_CALL_ICON_NAMES);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isString(value: unknown): value is string {
  return typeof value === "string";
}

export function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

export function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

export function isOptionalNullableString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === "string";
}

export function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

export function isOptionalBoolean(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === "boolean";
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function isOptionalNonNegativeInt(value: unknown): value is number | undefined {
  return value === undefined || isNonNegativeInt(value);
}

export function isNullableNumber(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

export function isOptionalNullableNumber(value: unknown): value is number | null | undefined {
  return value === undefined || value === null || isFiniteNumber(value);
}

export function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== "string") return false;
  }
  return true;
}

export function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isRecord(value)) return false;
  for (const key in value) {
    if (hasOwn.call(value, key) && typeof value[key] !== "string") return false;
  }
  return true;
}

export function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key in value) {
    if (hasOwn.call(value, key) && !allowed.has(key)) return false;
  }
  return true;
}

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = ISO_DATETIME_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month === 2) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return day <= (isLeap ? 29 : 28);
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) {
    return day <= 30;
  }
  return true;
}

function isNullableIsoDate(value: unknown): value is string | null {
  return value === null || isIsoDate(value);
}

function isOptionalNullableIsoDate(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || isIsoDate(value);
}

function isOptionalFiniteNumber(value: unknown): value is number | undefined {
  return value === undefined || isFiniteNumber(value);
}

function isProjectKind(value: unknown): value is "git" | "non_git" | "directory" {
  return value === "git" || value === "non_git" || value === "directory";
}

function isWorkspaceKind(
  value: unknown,
): value is "directory" | "local_checkout" | "checkout" | "worktree" {
  return (
    value === "directory" ||
    value === "local_checkout" ||
    value === "checkout" ||
    value === "worktree"
  );
}

function isWorkspaceStatus(
  value: unknown,
): value is "needs_input" | "failed" | "running" | "waiting" | "attention" | "done" {
  return (
    value === "needs_input" ||
    value === "failed" ||
    value === "running" ||
    value === "waiting" ||
    value === "attention" ||
    value === "done"
  );
}

function isTunnelState(value: unknown): value is WorkspaceScriptTunnel["state"] {
  return (
    value === "connecting" ||
    value === "ready" ||
    value === "reconnecting" ||
    value === "error" ||
    value === "closed"
  );
}

function isTunnelStability(value: unknown): value is "ephemeral" | "stable" {
  return value === "ephemeral" || value === "stable";
}

function isPluginTimelineData(value: unknown): value is PluginTimelineData {
  if (value === null) return true;
  const t = typeof value;
  if (t === "boolean" || t === "string") return true;
  if (t === "number") return Number.isFinite(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (!isPluginTimelineData(value[i])) return false;
    }
    return true;
  }
  if (isRecord(value)) {
    for (const key in value) {
      if (hasOwn.call(value, key) && !isPluginTimelineData(value[key])) return false;
    }
    return true;
  }
  return false;
}

function isAgentMode(value: unknown): value is AgentMode {
  return (
    isRecord(value) &&
    isString(value.id) &&
    isString(value.label) &&
    isOptionalString(value.description) &&
    isOptionalString(value.icon) &&
    isOptionalString(value.colorTier) &&
    isOptionalBoolean(value.isUnattended)
  );
}

function isAgentOptionChoice(value: unknown): boolean {
  return (
    isRecord(value) &&
    isString(value.value) &&
    isString(value.label) &&
    isOptionalString(value.description)
  );
}

function isAgentOptionControl(value: unknown): value is AgentOptionControl {
  if (!isRecord(value)) return false;
  if (!isString(value.key) || !isString(value.label)) return false;
  if (
    !isOptionalString(value.description) ||
    !isOptionalString(value.tooltip) ||
    !isOptionalString(value.icon)
  ) {
    return false;
  }
  if (value.type === "toggle") return isOptionalBoolean(value.defaultValue);
  if (value.type !== "select") return false;
  if (
    value.desktopTrigger !== undefined &&
    value.desktopTrigger !== "icon" &&
    value.desktopTrigger !== "label"
  ) {
    return false;
  }
  if (!isOptionalString(value.defaultValue) || !Array.isArray(value.choices)) return false;
  for (let i = 0; i < value.choices.length; i += 1) {
    if (!isAgentOptionChoice(value.choices[i])) return false;
  }
  return true;
}

function isAgentMetric(value: unknown): value is AgentMetric {
  if (!isRecord(value)) return false;
  if (!isString(value.label) || !isString(value.value)) return false;
  return (
    value.tone === undefined ||
    value.tone === "default" ||
    value.tone === "ok" ||
    value.tone === "warning" ||
    value.tone === "danger"
  );
}

function isAgentRuntimeInfo(value: unknown): value is AgentRuntimeInfo {
  return (
    isRecord(value) &&
    isString(value.provider) &&
    isNullableString(value.sessionId) &&
    isOptionalNullableString(value.model) &&
    isOptionalNullableString(value.thinkingOptionId) &&
    isOptionalNullableString(value.modeId) &&
    (value.extra === undefined || isRecord(value.extra))
  );
}

function isAgentBackgroundWorkSummary(value: unknown): value is AgentBackgroundWorkSummary {
  return (
    isRecord(value) &&
    isNonNegativeInt(value.count) &&
    isOptionalNonNegativeInt(value.runningCount) &&
    isOptionalNonNegativeInt(value.heartbeatCount)
  );
}

function isUserMessageAuthor(value: unknown): value is UserMessageAuthor {
  return (
    isRecord(value) &&
    isString(value.accountId) &&
    isString(value.label) &&
    isOptionalNullableString(value.avatarRevision)
  );
}

function isWorkspaceScriptTunnel(value: unknown): value is WorkspaceScriptTunnel {
  return (
    isRecord(value) &&
    isString(value.exposureId) &&
    isString(value.providerId) &&
    isTunnelState(value.state) &&
    isNullableString(value.url) &&
    (value.stability === null || isTunnelStability(value.stability)) &&
    isNullableString(value.detail) &&
    isNullableString(value.error)
  );
}

function isWorkspaceScriptLifecycleAndHealth(value: Record<string, unknown>): boolean {
  const validLifecycle = value.lifecycle === "running" || value.lifecycle === "stopped";
  const validHealth =
    value.health === null || value.health === "healthy" || value.health === "unhealthy";
  return validLifecycle && validHealth;
}

function isWorkspaceScriptEndpoints(value: Record<string, unknown>): boolean {
  const validPort = value.port === null || isPositiveInt(value.port);
  return (
    isString(value.scriptName) &&
    isString(value.hostname) &&
    validPort &&
    isOptionalNullableString(value.localProxyUrl) &&
    isOptionalNullableString(value.publicProxyUrl)
  );
}

function parseWorkspaceScript(value: unknown): WorkspaceScriptPayload | undefined {
  if (!isRecord(value) || !isWorkspaceScriptEndpoints(value)) return undefined;
  const type = value.type === undefined ? "service" : value.type;
  if (type !== "script" && type !== "service") return undefined;
  const proxyUrl = value.proxyUrl === undefined ? null : value.proxyUrl;
  const exitCode = value.exitCode === undefined ? null : value.exitCode;
  const terminalId = value.terminalId === undefined ? null : value.terminalId;
  if (
    !isNullableString(proxyUrl) ||
    !isNullableNumber(exitCode) ||
    !isNullableString(terminalId) ||
    !isWorkspaceScriptLifecycleAndHealth(value)
  ) {
    return undefined;
  }
  if (
    value.tunnel !== undefined &&
    value.tunnel !== null &&
    !isWorkspaceScriptTunnel(value.tunnel)
  ) {
    return undefined;
  }
  const hasAllDefaults =
    value.type !== undefined &&
    value.proxyUrl !== undefined &&
    value.exitCode !== undefined &&
    value.terminalId !== undefined;
  if (hasAllDefaults) return value as WorkspaceScriptPayload;
  return {
    ...value,
    scriptName: value.scriptName as string,
    type,
    hostname: value.hostname as string,
    port: value.port as number | null,
    proxyUrl,
    lifecycle: value.lifecycle as WorkspaceScriptPayload["lifecycle"],
    health: value.health as WorkspaceScriptPayload["health"],
    exitCode,
    terminalId,
  } as WorkspaceScriptPayload;
}

const WORKSPACE_GIT_RUNTIME_KEYS = new Set([
  "currentBranch",
  "remoteUrl",
  "isPaseoOwnedWorktree",
  "isDirty",
  "aheadBehind",
  "aheadOfOrigin",
  "behindOfOrigin",
]);
const AHEAD_BEHIND_KEYS = new Set(["ahead", "behind"]);

function isAheadBehind(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  return (
    isRecord(value) &&
    hasOnlyKeys(value, AHEAD_BEHIND_KEYS) &&
    isFiniteNumber(value.ahead) &&
    isFiniteNumber(value.behind)
  );
}

function isWorkspaceGitRuntime(value: unknown): value is WorkspaceDescriptor["gitRuntime"] {
  if (value === undefined || value === null) return true;
  return (
    isRecord(value) &&
    hasOnlyKeys(value, WORKSPACE_GIT_RUNTIME_KEYS) &&
    isOptionalNullableString(value.currentBranch) &&
    isOptionalNullableString(value.remoteUrl) &&
    isOptionalBoolean(value.isPaseoOwnedWorktree) &&
    (value.isDirty === undefined || value.isDirty === null || isBoolean(value.isDirty)) &&
    isAheadBehind(value.aheadBehind) &&
    isOptionalNullableNumber(value.aheadOfOrigin) &&
    isOptionalNullableNumber(value.behindOfOrigin)
  );
}

function isCheckStatus(
  value: unknown,
): value is "success" | "failure" | "pending" | "skipped" | "cancelled" {
  return (
    value === "success" ||
    value === "failure" ||
    value === "pending" ||
    value === "skipped" ||
    value === "cancelled"
  );
}

function isGitHubCheck(value: unknown): boolean {
  return (
    isRecord(value) &&
    isString(value.name) &&
    isCheckStatus(value.status) &&
    isNullableString(value.url) &&
    isOptionalString(value.workflow) &&
    isOptionalString(value.duration) &&
    (value.traits === undefined || isStringArray(value.traits))
  );
}

function isGitHubChecksList(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (!isGitHubCheck(value[i])) return false;
  }
  return true;
}

function isGitHubPrMeta(pr: Record<string, unknown>): boolean {
  const validChecksStatus =
    pr.checksStatus === undefined ||
    pr.checksStatus === "none" ||
    pr.checksStatus === "pending" ||
    pr.checksStatus === "success" ||
    pr.checksStatus === "failure";
  const validReviewDecision =
    pr.reviewDecision === undefined ||
    pr.reviewDecision === null ||
    pr.reviewDecision === "approved" ||
    pr.reviewDecision === "changes_requested" ||
    pr.reviewDecision === "pending";
  return (
    validChecksStatus &&
    validReviewDecision &&
    isOptionalString(pr.repoOwner) &&
    isOptionalString(pr.repoName)
  );
}

function parseGitHubPullRequest(pr: unknown): { ok: true; value: unknown } | { ok: false } {
  if (pr === undefined || pr === null) return { ok: true, value: pr };
  if (!isRecord(pr)) return { ok: false };
  const hasCore =
    isOptionalFiniteNumber(pr.number) &&
    isString(pr.url) &&
    isString(pr.title) &&
    isString(pr.state) &&
    isString(pr.baseRefName) &&
    isString(pr.headRefName) &&
    isBoolean(pr.isMerged) &&
    isOptionalBoolean(pr.isDraft);
  if (!hasCore || !isGitHubChecksList(pr.checks) || !isGitHubPrMeta(pr)) return { ok: false };
  const validMergeable =
    pr.mergeable === undefined ||
    pr.mergeable === "MERGEABLE" ||
    pr.mergeable === "CONFLICTING" ||
    pr.mergeable === "UNKNOWN";
  return { ok: true, value: validMergeable ? pr : { ...pr, mergeable: "UNKNOWN" } };
}

function parseWorkspaceGitHubRuntime(
  value: unknown,
): { ok: true; value: WorkspaceDescriptor["githubRuntime"] } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value };
  if (
    !isRecord(value) ||
    !isOptionalBoolean(value.featuresEnabled) ||
    !isOptionalNullableString(value.refreshedAt)
  ) {
    return { ok: false };
  }
  if (value.error !== undefined && value.error !== null) {
    if (!isRecord(value.error) || !isString(value.error.message)) return { ok: false };
  }
  const pr = parseGitHubPullRequest(value.pullRequest);
  if (!pr.ok) return { ok: false };
  if (pr.value !== value.pullRequest) {
    return {
      ok: true,
      value: { ...value, pullRequest: pr.value } as WorkspaceDescriptor["githubRuntime"],
    };
  }
  return { ok: true, value: value as WorkspaceDescriptor["githubRuntime"] };
}

function isForgeWeb(value: unknown): value is ForgeWeb {
  return isRecord(value) && isString(value.host) && isOptionalString(value.referenceRepository);
}

const AGENT_CAPABILITIES_KEYS = new Set([
  "supportsStreaming",
  "supportsSessionPersistence",
  "supportsSessionListing",
  "supportsDynamicModes",
  "supportsMcpServers",
  "supportsReasoningStream",
  "supportsToolInvocations",
  "supportsRewindConversation",
  "supportsRewindFiles",
  "supportsRewindBoth",
  "supportsActiveTurnSteering",
]);

function isAgentCapabilities(value: unknown): value is StoredAgentCapabilities {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, AGENT_CAPABILITIES_KEYS) &&
    isBoolean(value.supportsStreaming) &&
    isBoolean(value.supportsSessionPersistence) &&
    isOptionalBoolean(value.supportsSessionListing) &&
    isBoolean(value.supportsDynamicModes) &&
    isBoolean(value.supportsMcpServers) &&
    isBoolean(value.supportsReasoningStream) &&
    isBoolean(value.supportsToolInvocations) &&
    isOptionalBoolean(value.supportsRewindConversation) &&
    isOptionalBoolean(value.supportsRewindFiles) &&
    isOptionalBoolean(value.supportsRewindBoth) &&
    isOptionalBoolean(value.supportsActiveTurnSteering)
  );
}

const PROJECT_CHECKOUT_KEYS = new Set([
  "cwd",
  "isGit",
  "currentBranch",
  "remoteUrl",
  "worktreeRoot",
  "isPaseoOwnedWorktree",
  "mainRepoRoot",
]);

function isProjectCheckout(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, PROJECT_CHECKOUT_KEYS) || !isString(value.cwd)) {
    return false;
  }
  if (value.isGit === false) {
    return (
      value.currentBranch === null &&
      value.remoteUrl === null &&
      value.worktreeRoot === null &&
      value.isPaseoOwnedWorktree === false &&
      value.mainRepoRoot === null
    );
  }
  if (value.isGit !== true) return false;
  if (
    !isNullableString(value.currentBranch) ||
    !isNullableString(value.remoteUrl) ||
    !isString(value.worktreeRoot)
  ) {
    return false;
  }
  if (value.isPaseoOwnedWorktree === false) return isNullableString(value.mainRepoRoot);
  return value.isPaseoOwnedWorktree === true && isString(value.mainRepoRoot);
}

const PROJECT_PLACEMENT_KEYS = new Set(["projectKey", "projectName", "workspaceName", "checkout"]);

function isProjectPlacement(value: unknown): value is Agent["projectPlacement"] {
  if (value === undefined || value === null) return true;
  return (
    isRecord(value) &&
    hasOnlyKeys(value, PROJECT_PLACEMENT_KEYS) &&
    isString(value.projectKey) &&
    isString(value.projectName) &&
    isOptionalNullableString(value.workspaceName) &&
    isProjectCheckout(value.checkout)
  );
}

const ACTIVE_TURN_KEYS = new Set(["turnId", "startedAt"]);

function isActiveTurn(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ACTIVE_TURN_KEYS) &&
    isString(value.turnId) &&
    isNullableIsoDate(value.startedAt)
  );
}

const AGENT_TURN_IDLE_KEYS = new Set(["phase"]);
const AGENT_TURN_OPEN_KEYS = new Set(["phase", "turnId", "startedAt"]);

function isAgentTurn(value: unknown): value is StoredAgentTurn {
  if (!isRecord(value)) return false;
  if (value.phase === "idle") return hasOnlyKeys(value, AGENT_TURN_IDLE_KEYS);
  if (value.phase === "open") {
    return (
      hasOnlyKeys(value, AGENT_TURN_OPEN_KEYS) &&
      isNullableString(value.turnId) &&
      isNullableIsoDate(value.startedAt)
    );
  }
  return false;
}

const AGENT_SNAPSHOT_KEYS = new Set([
  "id",
  "provider",
  "cwd",
  "workspaceId",
  "model",
  "options",
  "controls",
  "thinkingOptionId",
  "createdAt",
  "updatedAt",
  "lastUserMessageAt",
  "status",
  "backgroundWork",
  "waitingOn",
  "activeTurn",
  "capabilities",
  "currentModeId",
  "availableModes",
  "pendingPermissions",
  "persistence",
  "runtimeInfo",
  "lastError",
  "title",
  "labels",
  "metadata",
  "background",
  "requiresAttention",
  "attentionReason",
  "attentionTimestamp",
  "archivedAt",
]);

const STORED_AGENT_KEYS = new Set(["snapshot", "turn", "projectPlacement", "lastActivityAt"]);

function isAgentControls(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (!isAgentOptionControl(value[i])) return false;
  }
  return true;
}

function isAgentModesList(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (!isAgentMode(value[i])) return false;
  }
  return true;
}

function isAgentSnapshotIdentity(s: Record<string, unknown>): boolean {
  return (
    isString(s.id) &&
    isString(s.provider) &&
    isString(s.cwd) &&
    isOptionalString(s.workspaceId) &&
    isNullableString(s.model) &&
    (s.options === undefined || isRecord(s.options)) &&
    isAgentControls(s.controls) &&
    isOptionalNullableString(s.thinkingOptionId)
  );
}

function isAgentSnapshotLifecycle(s: Record<string, unknown>): boolean {
  return (
    isIsoDate(s.createdAt) &&
    isIsoDate(s.updatedAt) &&
    isNullableIsoDate(s.lastUserMessageAt) &&
    isString(s.status) &&
    AGENT_STATUSES.has(s.status) &&
    (s.backgroundWork === undefined || isAgentBackgroundWorkSummary(s.backgroundWork)) &&
    isOptionalNonNegativeInt(s.waitingOn) &&
    isActiveTurn(s.activeTurn)
  );
}

function isAttentionReason(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === "finished" ||
    value === "error" ||
    value === "permission"
  );
}

function isAgentSnapshotMetadata(s: Record<string, unknown>): boolean {
  return (
    isAgentCapabilities(s.capabilities) &&
    isNullableString(s.currentModeId) &&
    isAgentModesList(s.availableModes) &&
    Array.isArray(s.pendingPermissions) &&
    s.pendingPermissions.length === 0 &&
    s.persistence === null &&
    (s.runtimeInfo === undefined || isAgentRuntimeInfo(s.runtimeInfo)) &&
    isOptionalString(s.lastError) &&
    isNullableString(s.title) &&
    isStringRecord(s.labels) &&
    isRecord(s.metadata) &&
    isOptionalBoolean(s.background) &&
    isOptionalBoolean(s.requiresAttention) &&
    isAttentionReason(s.attentionReason) &&
    isOptionalNullableIsoDate(s.attentionTimestamp) &&
    isOptionalNullableIsoDate(s.archivedAt)
  );
}

export function parseStoredAgent(raw: unknown): StoredAgent | null {
  if (!isRecord(raw) || !hasOnlyKeys(raw, STORED_AGENT_KEYS)) return null;
  if (!isIsoDate(raw.lastActivityAt)) return null;
  if (raw.turn !== undefined && !isAgentTurn(raw.turn)) return null;
  if (!isProjectPlacement(raw.projectPlacement)) return null;
  const s = raw.snapshot;
  if (!isRecord(s) || !hasOnlyKeys(s, AGENT_SNAPSHOT_KEYS)) return null;
  if (!isAgentSnapshotIdentity(s) || !isAgentSnapshotLifecycle(s) || !isAgentSnapshotMetadata(s)) {
    return null;
  }
  return raw as unknown as StoredAgent;
}

const DIFF_STAT_KEYS = new Set(["additions", "deletions"]);

const STORED_WORKSPACE_KEYS = new Set([
  "parentWorkspaceId",
  "createdAt",
  "lastUserMessageAt",
  "id",
  "projectId",
  "projectDisplayName",
  "projectCustomName",
  "projectCustomIconRevision",
  "projectRootPath",
  "workspaceDirectory",
  "worktreeSlug",
  "projectKind",
  "workspaceKind",
  "background",
  "name",
  "title",
  "branch",
  "pinnedAt",
  "labels",
  "metadata",
  "status",
  "statusEnteredAt",
  "waitingOn",
  "heartbeatCount",
  "activityAt",
  "archivingAt",
  "diffStat",
  "scripts",
  "gitRuntime",
  "githubRuntime",
  "forge",
  "forgeWeb",
]);

function isDiffStat(value: unknown): boolean {
  if (value === null) return true;
  return (
    isRecord(value) &&
    hasOnlyKeys(value, DIFF_STAT_KEYS) &&
    isFiniteNumber(value.additions) &&
    isFiniteNumber(value.deletions)
  );
}

function isWorkspaceProjectFields(raw: Record<string, unknown>): boolean {
  return (
    isOptionalString(raw.parentWorkspaceId) &&
    isNullableIsoDate(raw.createdAt) &&
    isNullableIsoDate(raw.lastUserMessageAt) &&
    isString(raw.id) &&
    isNullableString(raw.projectId) &&
    isNullableString(raw.projectDisplayName) &&
    isNullableString(raw.projectCustomName) &&
    isNullableString(raw.projectCustomIconRevision) &&
    isNullableString(raw.projectRootPath) &&
    isString(raw.workspaceDirectory) &&
    isOptionalString(raw.worktreeSlug) &&
    (raw.projectKind === null || isProjectKind(raw.projectKind)) &&
    isWorkspaceKind(raw.workspaceKind)
  );
}

function isWorkspaceStateFields(raw: Record<string, unknown>): boolean {
  return (
    isBoolean(raw.background) &&
    isString(raw.name) &&
    isNullableString(raw.title) &&
    isOptionalNullableString(raw.branch) &&
    isNullableString(raw.pinnedAt) &&
    (raw.labels === undefined || isStringArray(raw.labels)) &&
    isRecord(raw.metadata) &&
    isWorkspaceStatus(raw.status) &&
    isNullableIsoDate(raw.statusEnteredAt) &&
    (raw.waitingOn === null || isNonNegativeInt(raw.waitingOn)) &&
    (raw.heartbeatCount === null || isNonNegativeInt(raw.heartbeatCount)) &&
    raw.activityAt === null &&
    isNullableString(raw.archivingAt) &&
    isDiffStat(raw.diffStat)
  );
}

function parseWorkspaceScriptsList(
  rawScripts: unknown,
): { ok: true; scripts: WorkspaceScriptPayload[]; changed: boolean } | { ok: false } {
  if (!Array.isArray(rawScripts)) return { ok: false };
  let changed = false;
  let scripts: WorkspaceScriptPayload[] | undefined;
  for (let i = 0; i < rawScripts.length; i += 1) {
    const parsed = parseWorkspaceScript(rawScripts[i]);
    if (!parsed) return { ok: false };
    if (parsed !== rawScripts[i]) {
      if (!scripts) scripts = rawScripts.slice(0, i) as WorkspaceScriptPayload[];
      changed = true;
    }
    if (changed) scripts!.push(parsed);
  }
  return {
    ok: true,
    scripts: changed ? scripts! : (rawScripts as WorkspaceScriptPayload[]),
    changed,
  };
}

export function parseStoredWorkspace(raw: unknown): StoredWorkspace | null {
  if (!isRecord(raw) || !hasOnlyKeys(raw, STORED_WORKSPACE_KEYS)) return null;
  if (!isWorkspaceProjectFields(raw) || !isWorkspaceStateFields(raw)) return null;
  if (!isWorkspaceGitRuntime(raw.gitRuntime)) return null;
  if (!isOptionalString(raw.forge)) return null;
  if (raw.forgeWeb !== undefined && !isForgeWeb(raw.forgeWeb)) return null;

  const scriptsResult = parseWorkspaceScriptsList(raw.scripts);
  if (!scriptsResult.ok) return null;
  const gh = parseWorkspaceGitHubRuntime(raw.githubRuntime);
  if (!gh.ok) return null;

  if (scriptsResult.changed || gh.value !== raw.githubRuntime) {
    return {
      ...(raw as unknown as StoredWorkspace),
      ...(scriptsResult.changed ? { scripts: scriptsResult.scripts } : {}),
      ...(gh.value !== raw.githubRuntime ? { githubRuntime: gh.value } : {}),
    };
  }
  return raw as unknown as StoredWorkspace;
}

const STORED_PROJECT_KEYS = new Set([
  "projectId",
  "projectKey",
  "projectDisplayName",
  "projectCustomName",
  "projectCustomIconRevision",
  "projectIconRevision",
  "projectRootPath",
  "projectKind",
]);

export function parseStoredProject(raw: unknown): StoredProject | null {
  if (!isRecord(raw) || !hasOnlyKeys(raw, STORED_PROJECT_KEYS)) return null;
  if (
    !isString(raw.projectId) ||
    !isOptionalString(raw.projectKey) ||
    !isString(raw.projectDisplayName) ||
    !isNullableString(raw.projectCustomName) ||
    !isNullableString(raw.projectCustomIconRevision) ||
    !isOptionalString(raw.projectIconRevision) ||
    !isString(raw.projectRootPath) ||
    !isProjectKind(raw.projectKind)
  ) {
    return null;
  }
  return raw as unknown as StoredProject;
}

const TIMELINE_POSITION_KEYS = new Set(["epoch", "seq", "anchorSeq"]);

function isTimelinePosition(value: unknown): value is StoredTimelinePosition {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, TIMELINE_POSITION_KEYS) &&
    isString(value.epoch) &&
    isNonNegativeInt(value.seq) &&
    isOptionalNonNegativeInt(value.anchorSeq)
  );
}

const TODO_ENTRY_KEYS = new Set(["text", "completed", "id", "status", "activeForm"]);

function isTodoEntry(value: unknown): value is TodoEntry {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, TODO_ENTRY_KEYS) &&
    isString(value.text) &&
    isBoolean(value.completed) &&
    isOptionalString(value.id) &&
    (value.status === undefined ||
      value.status === "pending" ||
      value.status === "in_progress" ||
      value.status === "completed") &&
    isOptionalString(value.activeForm)
  );
}

const TASK_CREATED_KEYS = new Set(["type", "count"]);
const TASK_ENTRY_KEYS = new Set(["type", "task"]);

function isTaskActivity(value: unknown): value is StoredTaskActivity {
  if (!isRecord(value)) return false;
  if (value.type === "created") {
    return hasOnlyKeys(value, TASK_CREATED_KEYS) && isNonNegativeInt(value.count);
  }
  if (value.type === "added" || value.type === "started" || value.type === "completed") {
    return hasOnlyKeys(value, TASK_ENTRY_KEYS) && isString(value.task);
  }
  return false;
}

function isAgentMessage(
  value: unknown,
): value is NonNullable<ToolCallTimelineItem["agentMessage"]> {
  if (!isRecord(value)) return false;
  const validEvent =
    value.event === "message" ||
    value.event === "finished" ||
    value.event === "errored" ||
    value.event === "permission-required" ||
    value.event === "closed";
  if (!validEvent || !isString(value.text) || !isRecord(value.sender)) return false;
  const sender = value.sender;
  return (
    isNonEmptyTrimmedString(sender.id) &&
    (sender.serverId === undefined || isNonEmptyTrimmedString(sender.serverId)) &&
    (sender.title === undefined || isNonEmptyTrimmedString(sender.title))
  );
}

interface WorktreeSetupCommand {
  index: number;
  command: string;
  cwd: string;
  log: string;
  status: "running" | "completed" | "failed";
  exitCode: number | null;
  durationMs?: number;
}

function stripWorktreeSetupCommand(cmd: unknown): WorktreeSetupCommand | null {
  if (
    !isRecord(cmd) ||
    !isPositiveInt(cmd.index) ||
    !isString(cmd.command) ||
    !isString(cmd.cwd) ||
    !isOptionalString(cmd.log) ||
    (cmd.status !== "running" && cmd.status !== "completed" && cmd.status !== "failed") ||
    !isNullableNumber(cmd.exitCode) ||
    (cmd.durationMs !== undefined && !isNonNegativeNumber(cmd.durationMs))
  ) {
    return null;
  }
  return {
    index: cmd.index,
    command: cmd.command,
    cwd: cmd.cwd,
    log: cmd.log ?? "",
    status: cmd.status,
    exitCode: cmd.exitCode,
    ...(cmd.durationMs !== undefined ? { durationMs: cmd.durationMs } : {}),
  };
}

function stripWorktreeSetupDetail(raw: Record<string, unknown>): ToolCallDetail | null {
  if (
    !isString(raw.worktreePath) ||
    !isString(raw.branchName) ||
    !isString(raw.log) ||
    !Array.isArray(raw.commands) ||
    !isOptionalBoolean(raw.truncated)
  ) {
    return null;
  }
  const commands: WorktreeSetupCommand[] = [];
  for (let i = 0; i < raw.commands.length; i += 1) {
    const command = stripWorktreeSetupCommand(raw.commands[i]);
    if (!command) return null;
    commands.push(command);
  }
  return {
    type: "worktree_setup",
    worktreePath: raw.worktreePath,
    branchName: raw.branchName,
    log: raw.log,
    commands,
    ...(raw.truncated !== undefined ? { truncated: raw.truncated } : {}),
  };
}

function stripShellDetail(raw: Record<string, unknown>): ToolCallDetail | null {
  if (
    !isString(raw.command) ||
    !isOptionalString(raw.cwd) ||
    !isOptionalString(raw.output) ||
    !isOptionalNullableNumber(raw.exitCode)
  ) {
    return null;
  }
  return {
    type: "shell",
    command: raw.command,
    ...(raw.cwd !== undefined ? { cwd: raw.cwd } : {}),
    ...(raw.output !== undefined ? { output: raw.output } : {}),
    ...(raw.exitCode !== undefined ? { exitCode: raw.exitCode } : {}),
  };
}

function stripReadDetail(raw: Record<string, unknown>): ToolCallDetail | null {
  if (
    !isString(raw.filePath) ||
    !isOptionalString(raw.content) ||
    !isOptionalFiniteNumber(raw.offset) ||
    !isOptionalFiniteNumber(raw.limit)
  ) {
    return null;
  }
  return {
    type: "read",
    filePath: raw.filePath,
    ...(raw.content !== undefined ? { content: raw.content } : {}),
    ...(raw.offset !== undefined ? { offset: raw.offset } : {}),
    ...(raw.limit !== undefined ? { limit: raw.limit } : {}),
  };
}

function stripEditDetail(raw: Record<string, unknown>): ToolCallDetail | null {
  if (
    !isString(raw.filePath) ||
    !isOptionalString(raw.oldString) ||
    !isOptionalString(raw.newString) ||
    !isOptionalString(raw.unifiedDiff)
  ) {
    return null;
  }
  return {
    type: "edit",
    filePath: raw.filePath,
    ...(raw.oldString !== undefined ? { oldString: raw.oldString } : {}),
    ...(raw.newString !== undefined ? { newString: raw.newString } : {}),
    ...(raw.unifiedDiff !== undefined ? { unifiedDiff: raw.unifiedDiff } : {}),
  };
}

function stripWebResults(raw: unknown): Array<{ title: string; url: string }> | null | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return null;
  const results: Array<{ title: string; url: string }> = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!isRecord(entry) || !isString(entry.title) || !isString(entry.url)) return null;
    results.push({ title: entry.title, url: entry.url });
  }
  return results;
}

function isSearchToolName(
  value: unknown,
): value is "search" | "grep" | "glob" | "web_search" | undefined {
  return (
    value === undefined ||
    value === "search" ||
    value === "grep" ||
    value === "glob" ||
    value === "web_search"
  );
}

function isSearchMode(
  value: unknown,
): value is "content" | "files_with_matches" | "count" | undefined {
  return (
    value === undefined ||
    value === "content" ||
    value === "files_with_matches" ||
    value === "count"
  );
}

function hasValidSearchFields(raw: Record<string, unknown>): boolean {
  return (
    isString(raw.query) &&
    isSearchToolName(raw.toolName) &&
    isOptionalString(raw.content) &&
    (raw.filePaths === undefined || isStringArray(raw.filePaths)) &&
    (raw.annotations === undefined || isStringArray(raw.annotations)) &&
    isOptionalFiniteNumber(raw.numFiles) &&
    isOptionalFiniteNumber(raw.numMatches) &&
    isOptionalFiniteNumber(raw.durationMs) &&
    isOptionalFiniteNumber(raw.durationSeconds) &&
    isOptionalBoolean(raw.truncated) &&
    isSearchMode(raw.mode)
  );
}

const SEARCH_DETAIL_KEYS = [
  "toolName",
  "content",
  "filePaths",
  "annotations",
  "numFiles",
  "numMatches",
  "durationMs",
  "durationSeconds",
  "truncated",
  "mode",
] as const;

function stripSearchDetail(raw: Record<string, unknown>): ToolCallDetail | null {
  if (!hasValidSearchFields(raw)) return null;
  const webResults = stripWebResults(raw.webResults);
  if (webResults === null) return null;
  const out: Record<string, unknown> = { type: "search", query: raw.query };
  if (webResults !== undefined) out.webResults = webResults;
  for (const key of SEARCH_DETAIL_KEYS) {
    if (raw[key] !== undefined) out[key] = raw[key];
  }
  return out as ToolCallDetail;
}

function stripFetchDetail(raw: Record<string, unknown>): ToolCallDetail | null {
  if (
    !isString(raw.url) ||
    !isOptionalString(raw.prompt) ||
    !isOptionalString(raw.result) ||
    !isOptionalFiniteNumber(raw.code) ||
    !isOptionalString(raw.codeText) ||
    !isOptionalFiniteNumber(raw.bytes) ||
    !isOptionalFiniteNumber(raw.durationMs)
  ) {
    return null;
  }
  return {
    type: "fetch",
    url: raw.url,
    ...(raw.prompt !== undefined ? { prompt: raw.prompt } : {}),
    ...(raw.result !== undefined ? { result: raw.result } : {}),
    ...(raw.code !== undefined ? { code: raw.code } : {}),
    ...(raw.codeText !== undefined ? { codeText: raw.codeText } : {}),
    ...(raw.bytes !== undefined ? { bytes: raw.bytes } : {}),
    ...(raw.durationMs !== undefined ? { durationMs: raw.durationMs } : {}),
  };
}

function stripSubAgentActions(
  raw: unknown,
): Array<{ index: number; toolName: string; summary?: string }> | null | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return null;
  const actions: Array<{ index: number; toolName: string; summary?: string }> = [];
  for (let i = 0; i < raw.length; i += 1) {
    const action = raw[i];
    if (
      !isRecord(action) ||
      !isPositiveInt(action.index) ||
      !isString(action.toolName) ||
      !isOptionalString(action.summary)
    ) {
      return null;
    }
    actions.push({
      index: action.index,
      toolName: action.toolName,
      ...(action.summary !== undefined ? { summary: action.summary } : {}),
    });
  }
  return actions;
}

function stripSubAgentDetail(raw: Record<string, unknown>): ToolCallDetail | null {
  if (
    !isOptionalString(raw.subAgentType) ||
    !isOptionalString(raw.description) ||
    !isOptionalString(raw.childSessionId) ||
    !isOptionalString(raw.log)
  ) {
    return null;
  }
  const actions = stripSubAgentActions(raw.actions);
  if (actions === null) return null;
  return {
    type: "sub_agent",
    ...(raw.subAgentType !== undefined ? { subAgentType: raw.subAgentType } : {}),
    ...(raw.description !== undefined ? { description: raw.description } : {}),
    ...(raw.childSessionId !== undefined ? { childSessionId: raw.childSessionId } : {}),
    ...(raw.log !== undefined ? { log: raw.log } : {}),
    ...(actions !== undefined ? { actions } : {}),
  };
}

function stripPlainTextDetail(raw: Record<string, unknown>): ToolCallDetail | null {
  if (
    !isOptionalString(raw.label) ||
    !isOptionalString(raw.text) ||
    (raw.icon !== undefined && (!isString(raw.icon) || !TOOL_CALL_ICONS.has(raw.icon)))
  ) {
    return null;
  }
  return {
    type: "plain_text",
    ...(raw.label !== undefined ? { label: raw.label } : {}),
    ...(raw.text !== undefined ? { text: raw.text } : {}),
    ...(raw.icon !== undefined ? { icon: raw.icon as ToolCallIconName } : {}),
  };
}

function stripToolCallDetail(raw: unknown): ToolCallDetail | null {
  if (!isRecord(raw) || !isString(raw.type)) return null;
  switch (raw.type) {
    case "worktree_setup":
      return stripWorktreeSetupDetail(raw);
    case "shell":
      return stripShellDetail(raw);
    case "read":
      return stripReadDetail(raw);
    case "edit":
      return stripEditDetail(raw);
    case "write":
      if (!isString(raw.filePath) || !isOptionalString(raw.content)) return null;
      return {
        type: "write",
        filePath: raw.filePath,
        ...(raw.content !== undefined ? { content: raw.content } : {}),
      };
    case "search":
      return stripSearchDetail(raw);
    case "fetch":
      return stripFetchDetail(raw);
    case "sub_agent":
      return stripSubAgentDetail(raw);
    case "plain_text":
      return stripPlainTextDetail(raw);
    case "plan":
      return isString(raw.text) ? { type: "plan", text: raw.text } : null;
    case "unknown":
      return "input" in raw && "output" in raw
        ? { type: "unknown", input: raw.input, output: raw.output }
        : null;
    default:
      return null;
  }
}

function parseToolCallMcp(raw: unknown): { server: string; tool: string } | null | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw) || !isString(raw.server) || !isString(raw.tool)) return null;
  return { server: raw.server, tool: raw.tool };
}

function parseToolCallAgentMessage(
  raw: unknown,
): ToolCallTimelineItem["agentMessage"] | null | undefined {
  if (raw === undefined) return undefined;
  if (!isAgentMessage(raw)) return null;
  const sender = raw.sender;
  return {
    event: raw.event,
    sender: {
      id: sender.id,
      ...(sender.serverId !== undefined ? { serverId: sender.serverId } : {}),
      ...(sender.title !== undefined ? { title: sender.title } : {}),
    },
    text: raw.text,
  };
}

function parseToolCallPayload(raw: unknown): ToolCallTimelineItem | null {
  if (!isRecord(raw) || raw.type !== "tool_call") return null;
  if (!isString(raw.callId) || !isString(raw.name)) return null;
  if (raw.metadata !== undefined && !isRecord(raw.metadata)) return null;

  const mcp = parseToolCallMcp(raw.mcp);
  if (mcp === null) return null;
  const agentMessage = parseToolCallAgentMessage(raw.agentMessage);
  if (agentMessage === null) return null;
  const detail = stripToolCallDetail(raw.detail);
  if (!detail) return null;

  const base = {
    type: "tool_call" as const,
    callId: raw.callId,
    name: raw.name,
    detail,
    ...(mcp !== undefined ? { mcp } : {}),
    ...(raw.metadata !== undefined ? { metadata: raw.metadata } : {}),
    ...(agentMessage !== undefined ? { agentMessage } : {}),
  };

  if (
    (raw.status === "running" || raw.status === "completed" || raw.status === "canceled") &&
    raw.error === null
  ) {
    return { ...base, status: raw.status, error: null };
  }
  if (raw.status === "failed" && raw.error !== null && raw.error !== undefined) {
    return { ...base, status: "failed", error: raw.error };
  }
  return null;
}

const TIMELINE_ITEM_BASE_KEYS = ["id", "timelineCursor", "turnMetrics", "turnId", "timestamp"];
const makeItemKeys = (extra: string[]) => new Set([...TIMELINE_ITEM_BASE_KEYS, "kind", ...extra]);

const USER_MESSAGE_ITEM_KEYS = makeItemKeys(["clientMessageId", "messageId", "text", "author"]);
const ASSISTANT_MESSAGE_ITEM_KEYS = makeItemKeys(["messageId", "text"]);
const THOUGHT_ITEM_KEYS = makeItemKeys(["text", "status"]);
const TODO_LIST_ITEM_KEYS = makeItemKeys(["provider", "items", "activity"]);
const NOTIFICATION_ITEM_KEYS = makeItemKeys(["sourceType", "level", "message"]);
const COMPACTION_ITEM_KEYS = makeItemKeys(["status", "trigger", "preTokens"]);
const PROVIDER_SWITCH_ITEM_KEYS = makeItemKeys([
  "fromProvider",
  "toProvider",
  "fromModel",
  "toModel",
  "fromSessionId",
  "toSessionId",
  "context",
]);
const PROVIDER_SWITCH_CONTEXT_KEYS = new Set([
  "includedItems",
  "truncated",
  "charCount",
  "budgetChars",
  "omittedReasons",
]);
const TOOL_CALL_ITEM_KEYS = makeItemKeys(["provider", "item"]);
const PLUGIN_ITEM_KEYS = makeItemKeys(["pluginId", "pluginItemId", "itemKind", "version", "data"]);

function isTimelineItemBase(raw: Record<string, unknown>): boolean {
  if (!isString(raw.id) || !isIsoDate(raw.timestamp) || !isOptionalString(raw.turnId)) return false;
  if (raw.timelineCursor !== undefined && !isTimelinePosition(raw.timelineCursor)) return false;
  if (raw.turnMetrics === undefined) return true;
  if (!Array.isArray(raw.turnMetrics)) return false;
  for (let i = 0; i < raw.turnMetrics.length; i += 1) {
    if (!isAgentMetric(raw.turnMetrics[i])) return false;
  }
  return true;
}

function parseUserMessageItem(raw: Record<string, unknown>): StoredTimelineItem | null {
  return hasOnlyKeys(raw, USER_MESSAGE_ITEM_KEYS) &&
    isOptionalString(raw.clientMessageId) &&
    isOptionalString(raw.messageId) &&
    isString(raw.text) &&
    (raw.author === undefined || isUserMessageAuthor(raw.author))
    ? (raw as unknown as StoredTimelineItem)
    : null;
}

function parseTodoListItem(raw: Record<string, unknown>): StoredTimelineItem | null {
  if (
    !hasOnlyKeys(raw, TODO_LIST_ITEM_KEYS) ||
    !isString(raw.provider) ||
    !Array.isArray(raw.items) ||
    !isTaskActivity(raw.activity)
  ) {
    return null;
  }
  for (let i = 0; i < raw.items.length; i += 1) {
    if (!isTodoEntry(raw.items[i])) return null;
  }
  return raw as unknown as StoredTimelineItem;
}

function parseNotificationItem(raw: Record<string, unknown>): StoredTimelineItem | null {
  const validSource = raw.sourceType === "error" || raw.sourceType === "notification";
  const validLevel = raw.level === "info" || raw.level === "warning" || raw.level === "error";
  return hasOnlyKeys(raw, NOTIFICATION_ITEM_KEYS) &&
    validSource &&
    validLevel &&
    isString(raw.message)
    ? (raw as unknown as StoredTimelineItem)
    : null;
}

function parseCompactionItem(raw: Record<string, unknown>): StoredTimelineItem | null {
  const validStatus = raw.status === "loading" || raw.status === "completed";
  const validTrigger =
    raw.trigger === undefined || raw.trigger === "auto" || raw.trigger === "manual";
  const validTokens = raw.preTokens === undefined || isNonNegativeNumber(raw.preTokens);
  return hasOnlyKeys(raw, COMPACTION_ITEM_KEYS) && validStatus && validTrigger && validTokens
    ? (raw as unknown as StoredTimelineItem)
    : null;
}

function parseProviderSwitchItem(raw: Record<string, unknown>): StoredTimelineItem | null {
  if (
    !hasOnlyKeys(raw, PROVIDER_SWITCH_ITEM_KEYS) ||
    !isString(raw.fromProvider) ||
    !isString(raw.toProvider) ||
    !isOptionalNullableString(raw.fromModel) ||
    !isOptionalNullableString(raw.toModel) ||
    !isOptionalNullableString(raw.fromSessionId) ||
    !isOptionalNullableString(raw.toSessionId)
  ) {
    return null;
  }
  const ctx = raw.context;
  if (
    !isRecord(ctx) ||
    !hasOnlyKeys(ctx, PROVIDER_SWITCH_CONTEXT_KEYS) ||
    !isNonNegativeInt(ctx.includedItems) ||
    !isBoolean(ctx.truncated) ||
    !isNonNegativeInt(ctx.charCount) ||
    !isPositiveInt(ctx.budgetChars) ||
    (ctx.omittedReasons !== undefined && !isStringArray(ctx.omittedReasons))
  ) {
    return null;
  }
  return raw as unknown as StoredTimelineItem;
}

function parseToolCallItem(raw: Record<string, unknown>): StoredTimelineItem | null {
  if (!hasOnlyKeys(raw, TOOL_CALL_ITEM_KEYS) || !isString(raw.provider)) return null;
  const item = parseToolCallPayload(raw.item);
  if (!item) return null;
  return {
    ...(raw as unknown as StoredTimelineItemBase),
    kind: "tool_call",
    provider: raw.provider,
    item,
  };
}

function parsePluginItem(raw: Record<string, unknown>): StoredTimelineItem | null {
  return hasOnlyKeys(raw, PLUGIN_ITEM_KEYS) &&
    isString(raw.pluginId) &&
    isString(raw.pluginItemId) &&
    isString(raw.itemKind) &&
    isPositiveInt(raw.version) &&
    isPluginTimelineData(raw.data)
    ? (raw as unknown as StoredTimelineItem)
    : null;
}

function parseTimelineItem(raw: unknown): StoredTimelineItem | null {
  if (!isRecord(raw) || !isString(raw.kind) || !isTimelineItemBase(raw)) return null;
  switch (raw.kind) {
    case "user_message":
      return parseUserMessageItem(raw);
    case "assistant_message":
      return hasOnlyKeys(raw, ASSISTANT_MESSAGE_ITEM_KEYS) &&
        isOptionalString(raw.messageId) &&
        isString(raw.text)
        ? (raw as unknown as StoredTimelineItem)
        : null;
    case "thought":
      return hasOnlyKeys(raw, THOUGHT_ITEM_KEYS) &&
        isString(raw.text) &&
        (raw.status === "loading" || raw.status === "ready")
        ? (raw as unknown as StoredTimelineItem)
        : null;
    case "todo_list":
      return parseTodoListItem(raw);
    case "notification":
      return parseNotificationItem(raw);
    case "compaction":
      return parseCompactionItem(raw);
    case "provider_switch":
      return parseProviderSwitchItem(raw);
    case "tool_call":
      return parseToolCallItem(raw);
    case "plugin":
      return parsePluginItem(raw);
    default:
      return null;
  }
}

const TIMELINE_RANGE_KEYS = new Set(["epoch", "startSeq", "endSeq", "activeSegmentStartSeq"]);
const UNSETTLED_TURN_KEYS = new Set(["turnId", "startedAt"]);
const STORED_TIMELINE_KEYS = new Set([
  "version",
  "agentId",
  "items",
  "range",
  "hasOlder",
  "unsettledTurn",
]);

function isTimelineRange(value: unknown): boolean {
  if (value === null) return true;
  return (
    isRecord(value) &&
    hasOnlyKeys(value, TIMELINE_RANGE_KEYS) &&
    isString(value.epoch) &&
    isNonNegativeInt(value.startSeq) &&
    isNonNegativeInt(value.endSeq) &&
    isOptionalNonNegativeInt(value.activeSegmentStartSeq)
  );
}

function isUnsettledTurn(value: unknown): boolean {
  if (value === undefined) return true;
  return (
    isRecord(value) &&
    hasOnlyKeys(value, UNSETTLED_TURN_KEYS) &&
    isNullableString(value.turnId) &&
    isNullableIsoDate(value.startedAt)
  );
}

export function parseStoredTimeline(raw: unknown): StoredTimeline | null {
  if (!isRecord(raw) || !hasOnlyKeys(raw, STORED_TIMELINE_KEYS)) return null;
  if (raw.version !== TIMELINE_VERSION) return null;
  if (!isString(raw.agentId) || !isBoolean(raw.hasOlder) || !Array.isArray(raw.items)) return null;
  if (!isTimelineRange(raw.range) || !isUnsettledTurn(raw.unsettledTurn)) return null;

  const items: StoredTimelineItem[] = [];
  for (let i = 0; i < raw.items.length; i += 1) {
    const item = parseTimelineItem(raw.items[i]);
    if (!item) return null;
    items.push(item);
  }
  return { ...(raw as unknown as StoredTimeline), items };
}

export function parseStoredAccounts(raw: unknown): readonly AccessAccountSummary[] | null {
  if (!isRecord(raw) || !Array.isArray(raw.accounts)) return null;
  for (let i = 0; i < raw.accounts.length; i += 1) {
    const account = raw.accounts[i];
    if (
      !isRecord(account) ||
      !isString(account.id) ||
      !isBoolean(account.service) ||
      !isString(account.label) ||
      !isNullableString(account.avatarRevision)
    ) {
      return null;
    }
  }
  return raw.accounts as AccessAccountSummary[];
}

const DIRECTORY_CURSOR_KEYS = new Set(["generation", "afterSeq"]);
const DIRECTORY_CHECKPOINT_KEYS = new Set(["projects", "workspaces", "agents"]);
const STORED_CHECKPOINT_KEYS = new Set(["version", "cursors"]);

function isDirectoryCursor(value: unknown): value is StoredDirectoryCursor {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, DIRECTORY_CURSOR_KEYS) &&
    isString(value.generation) &&
    isNonNegativeInt(value.afterSeq)
  );
}

export function parseStoredDirectoryCheckpoint(raw: unknown): StoredDirectoryCheckpoint | null {
  if (!isRecord(raw) || !hasOnlyKeys(raw, STORED_CHECKPOINT_KEYS)) return null;
  if (raw.version !== DIRECTORY_CHECKPOINT_VERSION) return null;
  const cursors = raw.cursors;
  if (!isRecord(cursors) || !hasOnlyKeys(cursors, DIRECTORY_CHECKPOINT_KEYS)) return null;
  if (cursors.projects !== undefined && !isDirectoryCursor(cursors.projects)) return null;
  if (cursors.workspaces !== undefined && !isDirectoryCursor(cursors.workspaces)) return null;
  if (cursors.agents !== undefined && !isDirectoryCursor(cursors.agents)) return null;
  return cursors as StoredDirectoryCheckpoint;
}

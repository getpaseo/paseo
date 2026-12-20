import type { PluginTimelineData } from "@getpaseo/plugin";
import type { AgentLifecycleStatus } from "@getpaseo/protocol/agent-lifecycle";
import type { AgentMessage } from "@getpaseo/protocol/agent-message";
import type {
  AgentMetric,
  JsonValue,
  ToolCallDetail,
  ToolCallIconName,
  ToolCallTimelineItem,
  UserMessageAuthor,
} from "@getpaseo/protocol/agent-types";
import type { AgentBackgroundWorkSummary, ForgeWeb } from "@getpaseo/protocol/messages";

export const INVALID_STORED_PAYLOAD = Symbol("invalid_stored_payload");
export type InvalidStoredPayload = typeof INVALID_STORED_PAYLOAD;
export type StoredPayloadValidator<Value> = (value: unknown) => Value | InvalidStoredPayload;

// A checkpoint is trusted only when this version wrote it. Earlier writers could store one for a
// directory the cache no longer held: unversioned ones after an overlapping refresh, version 1
// after an eviction, version 2 after another tab evicted the host. Rejecting them revalidates
// directory contents once without evicting cached rows or timelines.
export const DIRECTORY_CHECKPOINT_VERSION = 4;

export interface StoredTimelinePosition {
  epoch: string;
  seq: number;
  anchorSeq?: number;
}

export interface StoredTodoEntry {
  text: string;
  completed: boolean;
  id?: string;
  status?: "pending" | "in_progress" | "completed";
  activeForm?: string;
}

export type StoredTaskActivity =
  | { type: "created"; count: number }
  | { type: "added" | "started" | "completed"; task: string };

interface StoredTimelineItemBase {
  id: string;
  timelineCursor?: StoredTimelinePosition;
  turnId?: string;
  turnMetrics?: AgentMetric[];
  timestamp: string;
}

export type StoredToolCall = ToolCallTimelineItem;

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
      turnMetrics?: AgentMetric[];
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
      items: StoredTodoEntry[];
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
      turnMetrics?: AgentMetric[];
      item: StoredToolCall;
    })
  | (StoredTimelineItemBase & {
      kind: "plugin";
      pluginId: string;
      pluginItemId: string;
      itemKind: string;
      version: number;
      data: PluginTimelineData;
    });

export interface StoredTimeline {
  agentId: string;
  items: StoredTimelineItem[];
  range: {
    epoch: string;
    startSeq: number;
    endSeq: number;
    activeSegmentStartSeq?: number;
  } | null;
  hasOlder: boolean;
  unsettledTurn?: {
    turnId: string | null;
    startedAt: string | null;
  };
}

export interface StoredAgentCapabilities {
  [capability: string]: boolean | undefined;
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
  supportsActiveTurnSteering?: boolean;
}

export type StoredProjectCheckout =
  | {
      cwd: string;
      isGit: false;
      currentBranch: null;
      remoteUrl: null;
      worktreeRoot: null;
      isPaseoOwnedWorktree: false;
      mainRepoRoot: null;
    }
  | {
      cwd: string;
      isGit: true;
      currentBranch: string | null;
      remoteUrl: string | null;
      worktreeRoot: string;
      isPaseoOwnedWorktree: false;
      mainRepoRoot: string | null;
    }
  | {
      cwd: string;
      isGit: true;
      currentBranch: string | null;
      remoteUrl: string | null;
      worktreeRoot: string;
      isPaseoOwnedWorktree: true;
      mainRepoRoot: string;
    };

export interface StoredProjectPlacement {
  projectKey: string;
  projectName: string;
  workspaceName?: string | null;
  checkout: StoredProjectCheckout;
}

export interface StoredAgentSnapshot {
  id: string;
  provider: string;
  cwd: string;
  workspaceId?: string;
  model: string | null;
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
  availableModes: never[];
  pendingPermissions: never[];
  persistence: null;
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

export interface StoredAgent {
  snapshot: StoredAgentSnapshot;
  turn?: { phase: "idle" } | { phase: "open"; turnId: string | null; startedAt: string | null };
  projectPlacement?: StoredProjectPlacement | null;
  lastActivityAt: string;
}

export interface StoredWorkspaceScript {
  scriptName: string;
  type: "script" | "service";
  hostname: string;
  port: number | null;
  localProxyUrl?: string | null;
  publicProxyUrl?: string | null;
  proxyUrl: string | null;
  lifecycle: "running" | "stopped";
  health: "healthy" | "unhealthy" | null;
  exitCode: number | null;
  terminalId: string | null;
}

export interface StoredWorkspaceGitRuntime {
  currentBranch?: string | null;
  remoteUrl?: string | null;
  isPaseoOwnedWorktree?: boolean;
  isDirty?: boolean | null;
  aheadBehind?: { ahead: number; behind: number } | null;
  aheadOfOrigin?: number | null;
  behindOfOrigin?: number | null;
}

export interface StoredWorkspaceGitHubCheck {
  name: string;
  status: "success" | "failure" | "pending" | "skipped" | "cancelled";
  url: string | null;
  workflow?: string;
  duration?: string;
  traits?: string[];
}

export interface StoredWorkspaceGitHubPullRequest {
  number?: number;
  url: string;
  title: string;
  state: string;
  baseRefName: string;
  headRefName: string;
  isMerged: boolean;
  isDraft?: boolean;
  mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  checks?: StoredWorkspaceGitHubCheck[];
  checksStatus?: "none" | "pending" | "success" | "failure";
  reviewDecision?: "approved" | "changes_requested" | "pending" | null;
  repoOwner?: string;
  repoName?: string;
  github?: unknown;
}

export interface StoredWorkspaceGitHubRuntime {
  featuresEnabled?: boolean;
  pullRequest?: StoredWorkspaceGitHubPullRequest | null;
  error?: { message: string } | null;
  refreshedAt?: string | null;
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
  scripts: StoredWorkspaceScript[];
  gitRuntime?: StoredWorkspaceGitRuntime | null;
  githubRuntime?: StoredWorkspaceGitHubRuntime | null;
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
  version: typeof DIRECTORY_CHECKPOINT_VERSION;
  cursors: {
    projects?: StoredDirectoryCursor;
    workspaces?: StoredDirectoryCursor;
    agents?: StoredDirectoryCursor;
  };
}

type OptionalFieldSpec = readonly [string, (value: unknown) => boolean];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function countOwnKeys(obj: Record<string, unknown>): number {
  return Object.keys(obj).length;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isNullableBoolean(value: unknown): value is boolean | null {
  return value === null || typeof value === "boolean";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNullableFiniteNumber(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNullableNonNegativeInt(value: unknown): value is number | null {
  return value === null || isNonNegativeInt(value);
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNullablePositiveInt(value: unknown): value is number | null {
  return value === null || isPositiveInt(value);
}

function isEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== "string") return false;
  }
  return true;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    if (typeof value[keys[i]!] !== "string") return false;
  }
  return true;
}

function isUnknownValue(value: unknown): boolean {
  if (value === null) return true;
  const t = typeof value;
  if (t === "string" || t === "boolean" || t === "object") return true;
  return t === "number" && Number.isFinite(value);
}

function isNonNullUnknownValue(value: unknown): boolean {
  if (value === null) return false;
  const t = typeof value;
  if (t === "string" || t === "boolean" || t === "object") return true;
  return t === "number" && Number.isFinite(value);
}

function isAnyValue(_value: unknown): boolean {
  return true;
}

function countValidOptionals(
  obj: Record<string, unknown>,
  specs: readonly OptionalFieldSpec[],
): number {
  let count = 0;
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i]!;
    const key = spec[0];
    if (key in obj) {
      const v = obj[key];
      if (v !== undefined && !spec[1](v)) return -1;
      count++;
    }
  }
  return count;
}

function pickKnownKeys(
  obj: Record<string, unknown>,
  keys: readonly string[],
  overrides?: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (overrides && key in overrides) {
      out[key] = overrides[key];
    } else if (key in obj) {
      out[key] = obj[key];
    }
  }
  return out;
}

function validateArrayCopyOnWrite<T>(
  value: unknown,
  validateItem: (item: unknown) => T | InvalidStoredPayload,
): T[] | InvalidStoredPayload {
  if (!Array.isArray(value)) return INVALID_STORED_PAYLOAD;
  let copy: T[] | null = null;
  for (let i = 0; i < value.length; i++) {
    const item = validateItem(value[i]);
    if (item === INVALID_STORED_PAYLOAD) return INVALID_STORED_PAYLOAD;
    if (item !== value[i] && copy === null) {
      copy = value.slice(0, i) as T[];
    }
    if (copy !== null) copy.push(item);
  }
  return copy ?? (value as T[]);
}

function readTwoDigits(s: string, index: number): number {
  const d0 = s.charCodeAt(index) - 48;
  const d1 = s.charCodeAt(index + 1) - 48;
  if (d0 < 0 || d0 > 9 || d1 < 0 || d1 > 9) return -1;
  return d0 * 10 + d1;
}

function maxDayInMonth(year: number, month: number): number {
  if (month === 2) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function isValidIsoDatePart(s: string): boolean {
  if (s.charCodeAt(4) !== 45 || s.charCodeAt(7) !== 45 || s.charCodeAt(10) !== 84) return false;
  const yHi = readTwoDigits(s, 0);
  const yLo = readTwoDigits(s, 2);
  if (yHi < 0 || yLo < 0) return false;
  const month = readTwoDigits(s, 5);
  if (month < 1 || month > 12) return false;
  const day = readTwoDigits(s, 8);
  return day >= 1 && day <= maxDayInMonth(yHi * 100 + yLo, month);
}

function isValidIsoTimePart(s: string): boolean {
  const len = s.length;
  if (s.charCodeAt(13) !== 58 || s.charCodeAt(len - 1) !== 90) return false;
  const hour = readTwoDigits(s, 11);
  const minute = readTwoDigits(s, 14);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return false;
  if (len < 20 || s.charCodeAt(16) !== 58) return false;
  const second = readTwoDigits(s, 17);
  if (second < 0 || second > 59) return false;
  if (len === 20) return true;
  if (len < 22 || s.charCodeAt(19) !== 46) return false;
  for (let i = 20; i < len - 1; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

/**
 * Exact equivalent of Zod v4 `z.iso.datetime()` (UTC `Z` suffix, seconds and optional fractional
 * seconds, exact Gregorian leap-year validation).
 */
export function isIsoDateString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 20 &&
    isValidIsoDatePart(value) &&
    isValidIsoTimePart(value)
  );
}

function isNullableIsoDate(value: unknown): value is string | null {
  return value === null || isIsoDateString(value);
}

function isAgentStatus(value: unknown): value is AgentLifecycleStatus {
  return (
    value === "initializing" ||
    value === "idle" ||
    value === "running" ||
    value === "error" ||
    value === "closed"
  );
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

function isToolCallIconName(value: unknown): value is ToolCallIconName {
  return (
    value === "wrench" ||
    value === "square_terminal" ||
    value === "eye" ||
    value === "pencil" ||
    value === "search" ||
    value === "bot" ||
    value === "sparkles" ||
    value === "brain" ||
    value === "mic_vocal"
  );
}

function isPluginTimelineData(value: unknown): value is PluginTimelineData {
  if (value === null) return true;
  const t = typeof value;
  if (t === "boolean" || t === "string") return true;
  if (t === "number") return Number.isFinite(value);
  if (t !== "object") return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!isPluginTimelineData(value[i])) return false;
    }
    return true;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i++) {
    if (!isPluginTimelineData(obj[keys[i]!])) return false;
  }
  return true;
}

function isTimelinePosition(value: unknown): value is StoredTimelinePosition {
  if (!isPlainObject(value)) return false;
  if (typeof value.epoch !== "string" || !isNonNegativeInt(value.seq)) return false;
  let expected = 2;
  if ("anchorSeq" in value) {
    expected++;
    if (value.anchorSeq !== undefined && !isNonNegativeInt(value.anchorSeq)) return false;
  }
  return countOwnKeys(value) === expected;
}

function validateAgentMetric(value: unknown): AgentMetric | InvalidStoredPayload {
  if (!isPlainObject(value)) return INVALID_STORED_PAYLOAD;
  if (typeof value.label !== "string" || typeof value.value !== "string") {
    return INVALID_STORED_PAYLOAD;
  }
  let expected = 2;
  const hasTone = "tone" in value;
  if (hasTone) {
    expected++;
    const tone = value.tone;
    if (
      tone !== undefined &&
      tone !== "default" &&
      tone !== "ok" &&
      tone !== "warning" &&
      tone !== "danger"
    ) {
      return INVALID_STORED_PAYLOAD;
    }
  }
  if (countOwnKeys(value) === expected) return value as unknown as AgentMetric;
  return pickKnownKeys(value, ["label", "value", "tone"]) as unknown as AgentMetric;
}

const BG_WORK_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["runningCount", isNonNegativeInt],
  ["heartbeatCount", isNonNegativeInt],
];

function validateAgentBackgroundWorkSummary(
  value: unknown,
): AgentBackgroundWorkSummary | InvalidStoredPayload {
  if (!isPlainObject(value) || !isNonNegativeInt(value.count)) return INVALID_STORED_PAYLOAD;
  const optCount = countValidOptionals(value, BG_WORK_OPT_SPECS);
  if (optCount < 0) return INVALID_STORED_PAYLOAD;
  if (countOwnKeys(value) === 1 + optCount) return value as unknown as AgentBackgroundWorkSummary;
  return pickKnownKeys(value, [
    "count",
    "runningCount",
    "heartbeatCount",
  ]) as unknown as AgentBackgroundWorkSummary;
}

function isTodoStatus(value: unknown): boolean {
  return value === "pending" || value === "in_progress" || value === "completed";
}

const TODO_ENTRY_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["id", isString],
  ["status", isTodoStatus],
  ["activeForm", isString],
];

function isTodoEntry(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (typeof value.text !== "string" || typeof value.completed !== "boolean") return false;
  const optCount = countValidOptionals(value, TODO_ENTRY_OPT_SPECS);
  return optCount >= 0 && countOwnKeys(value) === 2 + optCount;
}

function isTaskActivity(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const type = value.type;
  if (type === "created") {
    return isNonNegativeInt(value.count) && countOwnKeys(value) === 2;
  }
  if (type === "added" || type === "started" || type === "completed") {
    return typeof value.task === "string" && countOwnKeys(value) === 2;
  }
  return false;
}

const AGENT_MESSAGE_SENDER_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["serverId", isNonEmptyString],
  ["title", isNonEmptyString],
];

function validateAgentMessageSender(
  value: unknown,
): Record<string, unknown> | InvalidStoredPayload {
  if (!isPlainObject(value) || !isNonEmptyString(value.id)) return INVALID_STORED_PAYLOAD;
  const optCount = countValidOptionals(value, AGENT_MESSAGE_SENDER_OPT_SPECS);
  if (optCount < 0) return INVALID_STORED_PAYLOAD;
  if (countOwnKeys(value) === 1 + optCount) return value;
  return pickKnownKeys(value, ["id", "serverId", "title"]);
}

function validateAgentMessage(value: unknown): AgentMessage | InvalidStoredPayload {
  if (!isPlainObject(value) || typeof value.text !== "string") return INVALID_STORED_PAYLOAD;
  const event = value.event;
  if (
    event !== "message" &&
    event !== "finished" &&
    event !== "errored" &&
    event !== "permission-required" &&
    event !== "closed"
  ) {
    return INVALID_STORED_PAYLOAD;
  }
  const sender = validateAgentMessageSender(value.sender);
  if (sender === INVALID_STORED_PAYLOAD) return INVALID_STORED_PAYLOAD;
  if (sender === value.sender && countOwnKeys(value) === 3) {
    return value as unknown as AgentMessage;
  }
  return { event, sender, text: value.text } as unknown as AgentMessage;
}

function validateMcpToolIdentity(
  value: unknown,
): { server: string; tool: string } | InvalidStoredPayload {
  if (!isPlainObject(value) || typeof value.server !== "string" || typeof value.tool !== "string") {
    return INVALID_STORED_PAYLOAD;
  }
  if (countOwnKeys(value) === 2) return value as unknown as { server: string; tool: string };
  return { server: value.server, tool: value.tool };
}

function validateWorktreeSetupCommand(
  value: unknown,
): Record<string, unknown> | InvalidStoredPayload {
  if (!isPlainObject(value)) return INVALID_STORED_PAYLOAD;
  const status = value.status;
  if (
    !isPositiveInt(value.index) ||
    typeof value.command !== "string" ||
    typeof value.cwd !== "string" ||
    (status !== "running" && status !== "completed" && status !== "failed") ||
    !isNullableFiniteNumber(value.exitCode)
  ) {
    return INVALID_STORED_PAYLOAD;
  }
  let expected = 5;
  let logDefaulted = false;
  if ("log" in value) {
    expected++;
    if (value.log === undefined) logDefaulted = true;
    else if (typeof value.log !== "string") return INVALID_STORED_PAYLOAD;
  } else {
    logDefaulted = true;
  }
  if ("durationMs" in value) {
    expected++;
    if (value.durationMs !== undefined && !isNonNegativeNumber(value.durationMs)) {
      return INVALID_STORED_PAYLOAD;
    }
  }
  if (!logDefaulted && countOwnKeys(value) === expected) return value;
  return pickKnownKeys(
    value,
    ["index", "command", "cwd", "log", "status", "exitCode", "durationMs"],
    logDefaulted ? { log: "" } : undefined,
  );
}

const SHELL_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["cwd", isString],
  ["output", isString],
  ["exitCode", isNullableFiniteNumber],
];
const SHELL_KEYS = ["type", "command", "cwd", "output", "exitCode"] as const;

function validateShellDetail(
  value: Record<string, unknown>,
): ToolCallDetail | InvalidStoredPayload {
  if (typeof value.command !== "string") return INVALID_STORED_PAYLOAD;
  const optCount = countValidOptionals(value, SHELL_OPT_SPECS);
  if (optCount < 0) return INVALID_STORED_PAYLOAD;
  if (countOwnKeys(value) === 2 + optCount) return value as unknown as ToolCallDetail;
  return pickKnownKeys(value, SHELL_KEYS) as unknown as ToolCallDetail;
}

const READ_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["content", isString],
  ["offset", isFiniteNumber],
  ["limit", isFiniteNumber],
];
const READ_KEYS = ["type", "filePath", "content", "offset", "limit"] as const;

function validateReadDetail(value: Record<string, unknown>): ToolCallDetail | InvalidStoredPayload {
  if (typeof value.filePath !== "string") return INVALID_STORED_PAYLOAD;
  const optCount = countValidOptionals(value, READ_OPT_SPECS);
  if (optCount < 0) return INVALID_STORED_PAYLOAD;
  if (countOwnKeys(value) === 2 + optCount) return value as unknown as ToolCallDetail;
  return pickKnownKeys(value, READ_KEYS) as unknown as ToolCallDetail;
}

const EDIT_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["oldString", isString],
  ["newString", isString],
  ["unifiedDiff", isString],
];
const EDIT_KEYS = ["type", "filePath", "oldString", "newString", "unifiedDiff"] as const;

function validateEditDetail(value: Record<string, unknown>): ToolCallDetail | InvalidStoredPayload {
  if (typeof value.filePath !== "string") return INVALID_STORED_PAYLOAD;
  const optCount = countValidOptionals(value, EDIT_OPT_SPECS);
  if (optCount < 0) return INVALID_STORED_PAYLOAD;
  if (countOwnKeys(value) === 2 + optCount) return value as unknown as ToolCallDetail;
  return pickKnownKeys(value, EDIT_KEYS) as unknown as ToolCallDetail;
}

function validateWriteDetail(
  value: Record<string, unknown>,
): ToolCallDetail | InvalidStoredPayload {
  if (typeof value.filePath !== "string") return INVALID_STORED_PAYLOAD;
  let expected = 2;
  if ("content" in value) {
    expected++;
    if (value.content !== undefined && typeof value.content !== "string") {
      return INVALID_STORED_PAYLOAD;
    }
  }
  if (countOwnKeys(value) === expected) return value as unknown as ToolCallDetail;
  return pickKnownKeys(value, ["type", "filePath", "content"]) as unknown as ToolCallDetail;
}

function isSearchToolName(value: unknown): boolean {
  return value === "search" || value === "grep" || value === "glob" || value === "web_search";
}

function isSearchMode(value: unknown): boolean {
  return value === "content" || value === "files_with_matches" || value === "count";
}

function validateWebResult(value: unknown): { title: string; url: string } | InvalidStoredPayload {
  if (!isPlainObject(value) || typeof value.title !== "string" || typeof value.url !== "string") {
    return INVALID_STORED_PAYLOAD;
  }
  if (countOwnKeys(value) === 2) return value as unknown as { title: string; url: string };
  return { title: value.title, url: value.url };
}

const SEARCH_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["toolName", isSearchToolName],
  ["content", isString],
  ["filePaths", isStringArray],
  ["annotations", isStringArray],
  ["numFiles", isFiniteNumber],
  ["numMatches", isFiniteNumber],
  ["durationMs", isFiniteNumber],
  ["durationSeconds", isFiniteNumber],
  ["truncated", isBoolean],
  ["mode", isSearchMode],
];
const SEARCH_KEYS = [
  "type",
  "query",
  "toolName",
  "content",
  "filePaths",
  "webResults",
  "annotations",
  "numFiles",
  "numMatches",
  "durationMs",
  "durationSeconds",
  "truncated",
  "mode",
] as const;

function validateSearchDetail(
  value: Record<string, unknown>,
): ToolCallDetail | InvalidStoredPayload {
  if (typeof value.query !== "string") return INVALID_STORED_PAYLOAD;
  const optCount = countValidOptionals(value, SEARCH_OPT_SPECS);
  if (optCount < 0) return INVALID_STORED_PAYLOAD;
  let expected = 2 + optCount;
  let webResults = value.webResults;
  let changed = false;
  if ("webResults" in value) {
    expected++;
    if (webResults !== undefined) {
      const validated = validateArrayCopyOnWrite(webResults, validateWebResult);
      if (validated === INVALID_STORED_PAYLOAD) return INVALID_STORED_PAYLOAD;
      if (validated !== webResults) {
        webResults = validated;
        changed = true;
      }
    }
  }
  if (!changed && countOwnKeys(value) === expected) return value as unknown as ToolCallDetail;
  return pickKnownKeys(
    value,
    SEARCH_KEYS,
    changed ? { webResults } : undefined,
  ) as unknown as ToolCallDetail;
}

const FETCH_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["prompt", isString],
  ["result", isString],
  ["code", isFiniteNumber],
  ["codeText", isString],
  ["bytes", isFiniteNumber],
  ["durationMs", isFiniteNumber],
];
const FETCH_KEYS = [
  "type",
  "url",
  "prompt",
  "result",
  "code",
  "codeText",
  "bytes",
  "durationMs",
] as const;

function validateFetchDetail(
  value: Record<string, unknown>,
): ToolCallDetail | InvalidStoredPayload {
  if (typeof value.url !== "string") return INVALID_STORED_PAYLOAD;
  const optCount = countValidOptionals(value, FETCH_OPT_SPECS);
  if (optCount < 0) return INVALID_STORED_PAYLOAD;
  if (countOwnKeys(value) === 2 + optCount) return value as unknown as ToolCallDetail;
  return pickKnownKeys(value, FETCH_KEYS) as unknown as ToolCallDetail;
}

function validateSubAgentAction(value: unknown): Record<string, unknown> | InvalidStoredPayload {
  if (!isPlainObject(value) || !isPositiveInt(value.index) || typeof value.toolName !== "string") {
    return INVALID_STORED_PAYLOAD;
  }
  let expected = 2;
  if ("summary" in value) {
    expected++;
    if (value.summary !== undefined && typeof value.summary !== "string") {
      return INVALID_STORED_PAYLOAD;
    }
  }
  if (countOwnKeys(value) === expected) return value;
  return pickKnownKeys(value, ["index", "toolName", "summary"]);
}

const SUB_AGENT_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["subAgentType", isString],
  ["description", isString],
  ["childSessionId", isString],
  ["log", isString],
];
const SUB_AGENT_KEYS = [
  "type",
  "subAgentType",
  "description",
  "childSessionId",
  "log",
  "actions",
] as const;

function validateSubAgentDetail(
  value: Record<string, unknown>,
): ToolCallDetail | InvalidStoredPayload {
  const optCount = countValidOptionals(value, SUB_AGENT_OPT_SPECS);
  if (optCount < 0) return INVALID_STORED_PAYLOAD;
  let expected = 1 + optCount;
  let actions = value.actions;
  let changed = false;
  if ("actions" in value) {
    expected++;
    if (actions !== undefined) {
      const validated = validateArrayCopyOnWrite(actions, validateSubAgentAction);
      if (validated === INVALID_STORED_PAYLOAD) return INVALID_STORED_PAYLOAD;
      if (validated !== actions) {
        actions = validated;
        changed = true;
      }
    }
  }
  if (!changed && countOwnKeys(value) === expected) return value as unknown as ToolCallDetail;
  return pickKnownKeys(
    value,
    SUB_AGENT_KEYS,
    changed ? { actions } : undefined,
  ) as unknown as ToolCallDetail;
}

const PLAIN_TEXT_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["label", isString],
  ["text", isString],
  ["icon", isToolCallIconName],
];
const PLAIN_TEXT_KEYS = ["type", "label", "text", "icon"] as const;

function validatePlainTextDetail(
  value: Record<string, unknown>,
): ToolCallDetail | InvalidStoredPayload {
  const optCount = countValidOptionals(value, PLAIN_TEXT_OPT_SPECS);
  if (optCount < 0) return INVALID_STORED_PAYLOAD;
  if (countOwnKeys(value) === 1 + optCount) return value as unknown as ToolCallDetail;
  return pickKnownKeys(value, PLAIN_TEXT_KEYS) as unknown as ToolCallDetail;
}

function validateWorktreeSetupDetail(
  value: Record<string, unknown>,
): ToolCallDetail | InvalidStoredPayload {
  if (
    typeof value.worktreePath !== "string" ||
    typeof value.branchName !== "string" ||
    typeof value.log !== "string"
  ) {
    return INVALID_STORED_PAYLOAD;
  }
  const commands = validateArrayCopyOnWrite(value.commands, validateWorktreeSetupCommand);
  if (commands === INVALID_STORED_PAYLOAD) return INVALID_STORED_PAYLOAD;
  let expected = 5;
  if ("truncated" in value) {
    expected++;
    if (value.truncated !== undefined && typeof value.truncated !== "boolean") {
      return INVALID_STORED_PAYLOAD;
    }
  }
  const changed = commands !== value.commands;
  if (!changed && countOwnKeys(value) === expected) return value as unknown as ToolCallDetail;
  return pickKnownKeys(
    value,
    ["type", "worktreePath", "branchName", "log", "commands", "truncated"],
    changed ? { commands } : undefined,
  ) as unknown as ToolCallDetail;
}

function validateToolCallDetail(value: unknown): ToolCallDetail | InvalidStoredPayload {
  if (!isPlainObject(value)) return INVALID_STORED_PAYLOAD;
  switch (value.type) {
    case "shell":
      return validateShellDetail(value);
    case "read":
      return validateReadDetail(value);
    case "edit":
      return validateEditDetail(value);
    case "write":
      return validateWriteDetail(value);
    case "search":
      return validateSearchDetail(value);
    case "fetch":
      return validateFetchDetail(value);
    case "sub_agent":
      return validateSubAgentDetail(value);
    case "plain_text":
      return validatePlainTextDetail(value);
    case "plan":
      if (typeof value.text !== "string") return INVALID_STORED_PAYLOAD;
      return (countOwnKeys(value) === 2
        ? value
        : { type: "plan", text: value.text }) as unknown as ToolCallDetail;
    case "unknown":
      if (
        !("input" in value) ||
        !isUnknownValue(value.input) ||
        !("output" in value) ||
        !isUnknownValue(value.output)
      ) {
        return INVALID_STORED_PAYLOAD;
      }
      return (countOwnKeys(value) === 3
        ? value
        : {
            type: "unknown",
            input: value.input,
            output: value.output,
          }) as unknown as ToolCallDetail;
    case "worktree_setup":
      return validateWorktreeSetupDetail(value);
    default:
      return INVALID_STORED_PAYLOAD;
  }
}

const TOOL_CALL_KEYS = [
  "type",
  "callId",
  "name",
  "detail",
  "status",
  "error",
  "agentMessage",
  "mcp",
  "metadata",
] as const;

function hasValidToolCallStatusAndError(value: Record<string, unknown>): boolean {
  const status = value.status;
  if (status === "running" || status === "completed" || status === "canceled") {
    return value.error === null;
  }
  return status === "failed" && "error" in value && isNonNullUnknownValue(value.error);
}

function hasValidToolCallRequiredFields(value: Record<string, unknown>): boolean {
  return (
    value.type === "tool_call" &&
    hasValidToolCallStatusAndError(value) &&
    typeof value.callId === "string" &&
    typeof value.name === "string"
  );
}

function validateStoredToolCall(value: unknown): StoredToolCall | InvalidStoredPayload {
  if (!isPlainObject(value) || !hasValidToolCallRequiredFields(value)) {
    return INVALID_STORED_PAYLOAD;
  }
  const detail = validateToolCallDetail(value.detail);
  if (detail === INVALID_STORED_PAYLOAD) return INVALID_STORED_PAYLOAD;
  let expected = 6;
  const overrides: Record<string, unknown> = {};
  let changed = detail !== value.detail;
  if (changed) overrides.detail = detail;

  if ("agentMessage" in value) {
    expected++;
    if (value.agentMessage !== undefined) {
      const validated = validateAgentMessage(value.agentMessage);
      if (validated === INVALID_STORED_PAYLOAD) return INVALID_STORED_PAYLOAD;
      if (validated !== value.agentMessage) {
        overrides.agentMessage = validated;
        changed = true;
      }
    }
  }
  if ("mcp" in value) {
    expected++;
    if (value.mcp !== undefined) {
      const validated = validateMcpToolIdentity(value.mcp);
      if (validated === INVALID_STORED_PAYLOAD) return INVALID_STORED_PAYLOAD;
      if (validated !== value.mcp) {
        overrides.mcp = validated;
        changed = true;
      }
    }
  }
  if ("metadata" in value) {
    expected++;
    if (value.metadata !== undefined && !isPlainObject(value.metadata)) {
      return INVALID_STORED_PAYLOAD;
    }
  }
  if (!changed && countOwnKeys(value) === expected) return value as unknown as StoredToolCall;
  return pickKnownKeys(value, TOOL_CALL_KEYS, overrides) as unknown as StoredToolCall;
}

const USER_MESSAGE_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["clientMessageId", isString],
  ["messageId", isString],
];

function validateUserMessageAuthor(
  value: unknown,
): UserMessageAuthor | undefined | InvalidStoredPayload {
  if (value === undefined) return undefined;
  if (
    !isPlainObject(value) ||
    typeof value.accountId !== "string" ||
    typeof value.label !== "string"
  ) {
    return INVALID_STORED_PAYLOAD;
  }
  const hasAvatar = "avatarRevision" in value;
  if (hasAvatar && value.avatarRevision !== undefined && !isNullableString(value.avatarRevision)) {
    return INVALID_STORED_PAYLOAD;
  }
  const expected = 2 + Number(hasAvatar);
  if (countOwnKeys(value) === expected) return value as unknown as UserMessageAuthor;
  return hasAvatar
    ? {
        accountId: value.accountId,
        label: value.label,
        avatarRevision: value.avatarRevision as string | null | undefined,
      }
    : { accountId: value.accountId, label: value.label };
}

function validateUserMessageItem(
  value: Record<string, unknown>,
  baseKeys: number,
): StoredTimelineItem | InvalidStoredPayload {
  if (typeof value.text !== "string") return INVALID_STORED_PAYLOAD;
  const optCount = countValidOptionals(value, USER_MESSAGE_OPT_SPECS);
  if (optCount < 0) return INVALID_STORED_PAYLOAD;
  let expected = baseKeys + 1 + optCount;
  let author: UserMessageAuthor | undefined;
  let authorChanged = false;
  if ("author" in value) {
    expected++;
    const validated = validateUserMessageAuthor(value.author);
    if (validated === INVALID_STORED_PAYLOAD) return INVALID_STORED_PAYLOAD;
    if (validated !== value.author) {
      author = validated;
      authorChanged = true;
    }
  }
  if (countOwnKeys(value) !== expected) return INVALID_STORED_PAYLOAD;
  if (!authorChanged) return value as unknown as StoredTimelineItem;
  return { ...value, author } as unknown as StoredTimelineItem;
}

function validateAssistantMessageItem(
  value: Record<string, unknown>,
  baseKeys: number,
): StoredTimelineItem | InvalidStoredPayload {
  if (typeof value.text !== "string") return INVALID_STORED_PAYLOAD;
  let expected = baseKeys + 1;
  if ("messageId" in value) {
    expected++;
    if (value.messageId !== undefined && typeof value.messageId !== "string") {
      return INVALID_STORED_PAYLOAD;
    }
  }
  if (countOwnKeys(value) !== expected) return INVALID_STORED_PAYLOAD;
  return value as unknown as StoredTimelineItem;
}

function validateTodoListItem(
  value: Record<string, unknown>,
  baseKeys: number,
): StoredTimelineItem | InvalidStoredPayload {
  if (typeof value.provider !== "string" || !Array.isArray(value.items)) {
    return INVALID_STORED_PAYLOAD;
  }
  for (let i = 0; i < value.items.length; i++) {
    if (!isTodoEntry(value.items[i])) return INVALID_STORED_PAYLOAD;
  }
  if (!isTaskActivity(value.activity) || countOwnKeys(value) !== baseKeys + 3) {
    return INVALID_STORED_PAYLOAD;
  }
  return value as unknown as StoredTimelineItem;
}

function validateNotificationItem(
  value: Record<string, unknown>,
  baseKeys: number,
): StoredTimelineItem | InvalidStoredPayload {
  if (
    (value.sourceType !== "error" && value.sourceType !== "notification") ||
    (value.level !== "info" && value.level !== "warning" && value.level !== "error") ||
    typeof value.message !== "string" ||
    countOwnKeys(value) !== baseKeys + 3
  ) {
    return INVALID_STORED_PAYLOAD;
  }
  return value as unknown as StoredTimelineItem;
}

function isCompactionTrigger(value: unknown): boolean {
  return value === "auto" || value === "manual";
}

const COMPACTION_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["trigger", isCompactionTrigger],
  ["preTokens", isNonNegativeNumber],
];

function validateCompactionItem(
  value: Record<string, unknown>,
  baseKeys: number,
): StoredTimelineItem | InvalidStoredPayload {
  if (value.status !== "loading" && value.status !== "completed") return INVALID_STORED_PAYLOAD;
  const optCount = countValidOptionals(value, COMPACTION_OPT_SPECS);
  if (optCount < 0 || countOwnKeys(value) !== baseKeys + 1 + optCount) {
    return INVALID_STORED_PAYLOAD;
  }
  return value as unknown as StoredTimelineItem;
}

const PROVIDER_SWITCH_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["fromModel", isNullableString],
  ["toModel", isNullableString],
  ["fromSessionId", isNullableString],
  ["toSessionId", isNullableString],
];

function isProviderSwitchContext(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (
    !isNonNegativeInt(value.includedItems) ||
    typeof value.truncated !== "boolean" ||
    !isNonNegativeInt(value.charCount) ||
    !isPositiveInt(value.budgetChars)
  ) {
    return false;
  }
  let expected = 4;
  if ("omittedReasons" in value) {
    expected++;
    if (value.omittedReasons !== undefined && !isStringArray(value.omittedReasons)) return false;
  }
  return countOwnKeys(value) === expected;
}

function validateProviderSwitchItem(
  value: Record<string, unknown>,
  baseKeys: number,
): StoredTimelineItem | InvalidStoredPayload {
  if (
    typeof value.fromProvider !== "string" ||
    typeof value.toProvider !== "string" ||
    !isProviderSwitchContext(value.context)
  ) {
    return INVALID_STORED_PAYLOAD;
  }
  const optCount = countValidOptionals(value, PROVIDER_SWITCH_OPT_SPECS);
  if (optCount < 0 || countOwnKeys(value) !== baseKeys + 3 + optCount) {
    return INVALID_STORED_PAYLOAD;
  }
  return value as unknown as StoredTimelineItem;
}

function validateToolCallItem(
  value: Record<string, unknown>,
  baseKeys: number,
): StoredTimelineItem | InvalidStoredPayload {
  if (typeof value.provider !== "string") return INVALID_STORED_PAYLOAD;
  const item = validateStoredToolCall(value.item);
  if (item === INVALID_STORED_PAYLOAD || countOwnKeys(value) !== baseKeys + 2) {
    return INVALID_STORED_PAYLOAD;
  }
  return item === value.item
    ? (value as unknown as StoredTimelineItem)
    : ({ ...value, item } as unknown as StoredTimelineItem);
}

function validatePluginItem(
  value: Record<string, unknown>,
  baseKeys: number,
): StoredTimelineItem | InvalidStoredPayload {
  if (
    typeof value.pluginId !== "string" ||
    typeof value.pluginItemId !== "string" ||
    typeof value.itemKind !== "string" ||
    !isPositiveInt(value.version) ||
    !("data" in value) ||
    !isPluginTimelineData(value.data) ||
    countOwnKeys(value) !== baseKeys + 5
  ) {
    return INVALID_STORED_PAYLOAD;
  }
  return value as unknown as StoredTimelineItem;
}

const TIMELINE_ITEM_BASE_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["timelineCursor", isTimelinePosition],
  ["turnId", isString],
];

function validateStoredTimelineItem(value: unknown): StoredTimelineItem | InvalidStoredPayload {
  if (!isPlainObject(value) || typeof value.id !== "string" || !isIsoDateString(value.timestamp)) {
    return INVALID_STORED_PAYLOAD;
  }
  const optCount = countValidOptionals(value, TIMELINE_ITEM_BASE_OPT_SPECS);
  if (optCount < 0) return INVALID_STORED_PAYLOAD;
  const baseKeys = 3 + optCount + Number("turnMetrics" in value);
  const metrics =
    value.turnMetrics === undefined
      ? undefined
      : validateArrayCopyOnWrite(value.turnMetrics, validateAgentMetric);
  if (metrics === INVALID_STORED_PAYLOAD) return INVALID_STORED_PAYLOAD;
  const item = validateTimelineItemKind(value, baseKeys);
  if (item === INVALID_STORED_PAYLOAD || metrics === value.turnMetrics) return item;
  return { ...item, turnMetrics: metrics };
}

function validateTimelineItemKind(
  value: Record<string, unknown>,
  baseKeys: number,
): StoredTimelineItem | InvalidStoredPayload {
  switch (value.kind) {
    case "user_message":
      return validateUserMessageItem(value, baseKeys);
    case "assistant_message":
      return validateAssistantMessageItem(value, baseKeys);
    case "thought":
      if (
        typeof value.text !== "string" ||
        (value.status !== "loading" && value.status !== "ready") ||
        countOwnKeys(value) !== baseKeys + 2
      ) {
        return INVALID_STORED_PAYLOAD;
      }
      return value as unknown as StoredTimelineItem;
    case "todo_list":
      return validateTodoListItem(value, baseKeys);
    case "notification":
      return validateNotificationItem(value, baseKeys);
    case "compaction":
      return validateCompactionItem(value, baseKeys);
    case "provider_switch":
      return validateProviderSwitchItem(value, baseKeys);
    case "tool_call":
      return validateToolCallItem(value, baseKeys);
    case "plugin":
      return validatePluginItem(value, baseKeys);
    default:
      return INVALID_STORED_PAYLOAD;
  }
}

function isTimelineRange(value: unknown): boolean {
  if (value === null) return true;
  if (
    !isPlainObject(value) ||
    typeof value.epoch !== "string" ||
    !isNonNegativeInt(value.startSeq) ||
    !isNonNegativeInt(value.endSeq)
  ) {
    return false;
  }
  let expected = 3;
  if ("activeSegmentStartSeq" in value) {
    expected++;
    if (
      value.activeSegmentStartSeq !== undefined &&
      !isNonNegativeInt(value.activeSegmentStartSeq)
    ) {
      return false;
    }
  }
  return countOwnKeys(value) === expected;
}

function isUnsettledTurn(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isNullableString(value.turnId) &&
    isNullableIsoDate(value.startedAt) &&
    countOwnKeys(value) === 2
  );
}

export function validateStoredTimeline(value: unknown): StoredTimeline | InvalidStoredPayload {
  if (
    !isPlainObject(value) ||
    typeof value.agentId !== "string" ||
    typeof value.hasOlder !== "boolean" ||
    !isTimelineRange(value.range)
  ) {
    return INVALID_STORED_PAYLOAD;
  }
  const items = validateArrayCopyOnWrite(value.items, validateStoredTimelineItem);
  if (items === INVALID_STORED_PAYLOAD) return INVALID_STORED_PAYLOAD;
  let expected = 4;
  if ("unsettledTurn" in value) {
    expected++;
    if (value.unsettledTurn !== undefined && !isUnsettledTurn(value.unsettledTurn)) {
      return INVALID_STORED_PAYLOAD;
    }
  }
  if (countOwnKeys(value) !== expected) return INVALID_STORED_PAYLOAD;
  if (items === value.items) return value as unknown as StoredTimeline;
  return { ...value, items } as unknown as StoredTimeline;
}

const AGENT_CAPABILITIES_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["supportsSessionListing", isBoolean],
  ["supportsRewindConversation", isBoolean],
  ["supportsRewindFiles", isBoolean],
  ["supportsRewindBoth", isBoolean],
  ["supportsActiveTurnSteering", isBoolean],
];

function isAgentCapabilities(value: unknown): boolean {
  if (
    !isPlainObject(value) ||
    typeof value.supportsStreaming !== "boolean" ||
    typeof value.supportsSessionPersistence !== "boolean" ||
    typeof value.supportsDynamicModes !== "boolean" ||
    typeof value.supportsMcpServers !== "boolean" ||
    typeof value.supportsReasoningStream !== "boolean" ||
    typeof value.supportsToolInvocations !== "boolean"
  ) {
    return false;
  }
  const optCount = countValidOptionals(value, AGENT_CAPABILITIES_OPT_SPECS);
  return optCount >= 0 && countOwnKeys(value) === 6 + optCount;
}

function isStoredProjectCheckout(value: unknown): boolean {
  if (!isPlainObject(value) || typeof value.cwd !== "string" || countOwnKeys(value) !== 7) {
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
  if (
    value.isGit !== true ||
    !isNullableString(value.currentBranch) ||
    !isNullableString(value.remoteUrl) ||
    typeof value.worktreeRoot !== "string"
  ) {
    return false;
  }
  if (value.isPaseoOwnedWorktree === false) return isNullableString(value.mainRepoRoot);
  return value.isPaseoOwnedWorktree === true && typeof value.mainRepoRoot === "string";
}

function isStoredProjectPlacement(value: unknown): boolean {
  if (
    !isPlainObject(value) ||
    typeof value.projectKey !== "string" ||
    typeof value.projectName !== "string" ||
    !isStoredProjectCheckout(value.checkout)
  ) {
    return false;
  }
  let expected = 3;
  if ("workspaceName" in value) {
    expected++;
    if (value.workspaceName !== undefined && !isNullableString(value.workspaceName)) return false;
  }
  return countOwnKeys(value) === expected;
}

function isNullableActiveTurn(value: unknown): boolean {
  if (value === null) return true;
  return (
    isPlainObject(value) &&
    typeof value.turnId === "string" &&
    isNullableIsoDate(value.startedAt) &&
    countOwnKeys(value) === 2
  );
}

function isNullableAttentionReason(value: unknown): boolean {
  return value === null || value === "finished" || value === "error" || value === "permission";
}

const AGENT_SNAPSHOT_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["workspaceId", isString],
  ["thinkingOptionId", isNullableString],
  ["waitingOn", isNonNegativeInt],
  ["activeTurn", isNullableActiveTurn],
  ["lastError", isString],
  ["background", isBoolean],
  ["requiresAttention", isBoolean],
  ["attentionReason", isNullableAttentionReason],
  ["attentionTimestamp", isNullableIsoDate],
  ["archivedAt", isNullableIsoDate],
];

function hasValidAgentSnapshotRequiredFields(value: Record<string, unknown>): boolean {
  return (
    typeof value.id === "string" &&
    typeof value.provider === "string" &&
    typeof value.cwd === "string" &&
    isNullableString(value.model) &&
    isIsoDateString(value.createdAt) &&
    isIsoDateString(value.updatedAt) &&
    isNullableIsoDate(value.lastUserMessageAt) &&
    isAgentStatus(value.status) &&
    isAgentCapabilities(value.capabilities) &&
    isNullableString(value.currentModeId) &&
    isEmptyArray(value.availableModes) &&
    isEmptyArray(value.pendingPermissions) &&
    value.persistence === null &&
    isNullableString(value.title) &&
    isStringRecord(value.labels) &&
    isPlainObject(value.metadata)
  );
}

function validateStoredAgentSnapshot(value: unknown): StoredAgentSnapshot | InvalidStoredPayload {
  if (!isPlainObject(value) || !hasValidAgentSnapshotRequiredFields(value)) {
    return INVALID_STORED_PAYLOAD;
  }
  const optCount = countValidOptionals(value, AGENT_SNAPSHOT_OPT_SPECS);
  if (optCount < 0) return INVALID_STORED_PAYLOAD;
  let expected = 16 + optCount;
  let backgroundWork: AgentBackgroundWorkSummary | undefined;
  let backgroundWorkChanged = false;
  if ("backgroundWork" in value) {
    expected++;
    if (value.backgroundWork !== undefined) {
      const validated = validateAgentBackgroundWorkSummary(value.backgroundWork);
      if (validated === INVALID_STORED_PAYLOAD) return INVALID_STORED_PAYLOAD;
      if (validated !== value.backgroundWork) {
        backgroundWork = validated;
        backgroundWorkChanged = true;
      }
    }
  }
  if (countOwnKeys(value) !== expected) return INVALID_STORED_PAYLOAD;
  if (!backgroundWorkChanged) return value as unknown as StoredAgentSnapshot;
  return { ...value, backgroundWork } as unknown as StoredAgentSnapshot;
}

function isStoredAgentTurn(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (value.phase === "idle") return countOwnKeys(value) === 1;
  return (
    value.phase === "open" &&
    isNullableString(value.turnId) &&
    isNullableIsoDate(value.startedAt) &&
    countOwnKeys(value) === 3
  );
}

export function validateStoredAgent(value: unknown): StoredAgent | InvalidStoredPayload {
  if (!isPlainObject(value) || !isIsoDateString(value.lastActivityAt)) {
    return INVALID_STORED_PAYLOAD;
  }
  const snapshot = validateStoredAgentSnapshot(value.snapshot);
  if (snapshot === INVALID_STORED_PAYLOAD) return INVALID_STORED_PAYLOAD;
  let expected = 2;
  if ("projectPlacement" in value) {
    expected++;
    if (
      value.projectPlacement !== undefined &&
      value.projectPlacement !== null &&
      !isStoredProjectPlacement(value.projectPlacement)
    ) {
      return INVALID_STORED_PAYLOAD;
    }
  }
  if ("turn" in value) {
    expected++;
    if (value.turn !== undefined && !isStoredAgentTurn(value.turn)) {
      return INVALID_STORED_PAYLOAD;
    }
  }
  if (countOwnKeys(value) !== expected) return INVALID_STORED_PAYLOAD;
  if (snapshot === value.snapshot) return value as unknown as StoredAgent;
  return { ...value, snapshot } as unknown as StoredAgent;
}

const WORKSPACE_SCRIPT_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["localProxyUrl", isNullableString],
  ["publicProxyUrl", isNullableString],
];

function isWorkspaceScript(value: unknown): boolean {
  if (
    !isPlainObject(value) ||
    typeof value.scriptName !== "string" ||
    (value.type !== "script" && value.type !== "service") ||
    typeof value.hostname !== "string" ||
    !isNullablePositiveInt(value.port) ||
    !isNullableString(value.proxyUrl) ||
    (value.lifecycle !== "running" && value.lifecycle !== "stopped") ||
    (value.health !== null && value.health !== "healthy" && value.health !== "unhealthy") ||
    !isNullableFiniteNumber(value.exitCode) ||
    !isNullableString(value.terminalId)
  ) {
    return false;
  }
  const optCount = countValidOptionals(value, WORKSPACE_SCRIPT_OPT_SPECS);
  return optCount >= 0 && countOwnKeys(value) === 9 + optCount;
}

function isNullableAheadBehind(value: unknown): boolean {
  if (value === null) return true;
  return (
    isPlainObject(value) &&
    isFiniteNumber(value.ahead) &&
    isFiniteNumber(value.behind) &&
    countOwnKeys(value) === 2
  );
}

const GIT_RUNTIME_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["currentBranch", isNullableString],
  ["remoteUrl", isNullableString],
  ["isPaseoOwnedWorktree", isBoolean],
  ["isDirty", isNullableBoolean],
  ["aheadBehind", isNullableAheadBehind],
  ["aheadOfOrigin", isNullableFiniteNumber],
  ["behindOfOrigin", isNullableFiniteNumber],
];

function isNullableWorkspaceGitRuntime(value: unknown): boolean {
  if (value === null) return true;
  if (!isPlainObject(value)) return false;
  const optCount = countValidOptionals(value, GIT_RUNTIME_OPT_SPECS);
  return optCount >= 0 && countOwnKeys(value) === optCount;
}

const GITHUB_CHECK_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["workflow", isString],
  ["duration", isString],
  ["traits", isStringArray],
];
const GITHUB_CHECK_KEYS = ["name", "status", "url", "workflow", "duration", "traits"] as const;

function isGitHubCheckStatus(value: unknown): boolean {
  return (
    value === "success" ||
    value === "failure" ||
    value === "pending" ||
    value === "skipped" ||
    value === "cancelled"
  );
}

function validateGitHubCheck(value: unknown): StoredWorkspaceGitHubCheck | InvalidStoredPayload {
  if (
    !isPlainObject(value) ||
    typeof value.name !== "string" ||
    !isGitHubCheckStatus(value.status) ||
    !isNullableString(value.url)
  ) {
    return INVALID_STORED_PAYLOAD;
  }
  const optCount = countValidOptionals(value, GITHUB_CHECK_OPT_SPECS);
  if (optCount < 0) return INVALID_STORED_PAYLOAD;
  if (countOwnKeys(value) === 3 + optCount) return value as unknown as StoredWorkspaceGitHubCheck;
  return pickKnownKeys(value, GITHUB_CHECK_KEYS) as unknown as StoredWorkspaceGitHubCheck;
}

function isChecksStatus(value: unknown): boolean {
  return value === "none" || value === "pending" || value === "success" || value === "failure";
}

function isNullableReviewDecision(value: unknown): boolean {
  return (
    value === null || value === "approved" || value === "changes_requested" || value === "pending"
  );
}

const GITHUB_PR_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["number", isFiniteNumber],
  ["isDraft", isBoolean],
  ["checksStatus", isChecksStatus],
  ["reviewDecision", isNullableReviewDecision],
  ["repoOwner", isString],
  ["repoName", isString],
  ["github", isAnyValue],
];
const GITHUB_PR_KEYS = [
  "number",
  "url",
  "title",
  "state",
  "baseRefName",
  "headRefName",
  "isMerged",
  "isDraft",
  "mergeable",
  "checks",
  "checksStatus",
  "reviewDecision",
  "repoOwner",
  "repoName",
  "github",
] as const;

function hasValidGitHubPrRequiredFields(value: Record<string, unknown>): boolean {
  return (
    typeof value.url === "string" &&
    typeof value.title === "string" &&
    typeof value.state === "string" &&
    typeof value.baseRefName === "string" &&
    typeof value.headRefName === "string" &&
    typeof value.isMerged === "boolean"
  );
}

function validateGitHubPullRequest(
  value: unknown,
): StoredWorkspaceGitHubPullRequest | InvalidStoredPayload {
  if (!isPlainObject(value) || !hasValidGitHubPrRequiredFields(value)) {
    return INVALID_STORED_PAYLOAD;
  }
  const optCount = countValidOptionals(value, GITHUB_PR_OPT_SPECS);
  if (optCount < 0) return INVALID_STORED_PAYLOAD;
  let expected = 6 + optCount;
  const overrides: Record<string, unknown> = {};
  let changed = false;

  if ("mergeable" in value) {
    expected++;
    const m = value.mergeable;
    if (m !== undefined && m !== "MERGEABLE" && m !== "CONFLICTING" && m !== "UNKNOWN") {
      overrides.mergeable = "UNKNOWN";
      changed = true;
    }
  }
  if ("checks" in value) {
    expected++;
    if (value.checks !== undefined) {
      const validated = validateArrayCopyOnWrite(value.checks, validateGitHubCheck);
      if (validated === INVALID_STORED_PAYLOAD) return INVALID_STORED_PAYLOAD;
      if (validated !== value.checks) {
        overrides.checks = validated;
        changed = true;
      }
    }
  }
  if (!changed && countOwnKeys(value) === expected) {
    return value as unknown as StoredWorkspaceGitHubPullRequest;
  }
  return pickKnownKeys(
    value,
    GITHUB_PR_KEYS,
    overrides,
  ) as unknown as StoredWorkspaceGitHubPullRequest;
}

const GITHUB_RUNTIME_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["featuresEnabled", isBoolean],
  ["refreshedAt", isNullableString],
];
const GITHUB_RUNTIME_KEYS = ["featuresEnabled", "pullRequest", "error", "refreshedAt"] as const;

function validateGitHubRuntimeError(
  value: unknown,
): { message: string } | null | undefined | InvalidStoredPayload {
  if (value === undefined || value === null) return value;
  if (!isPlainObject(value) || typeof value.message !== "string") return INVALID_STORED_PAYLOAD;
  if (countOwnKeys(value) === 1) return value as unknown as { message: string };
  return { message: value.message };
}

function validateWorkspaceGitHubRuntime(
  value: unknown,
): StoredWorkspaceGitHubRuntime | null | undefined | InvalidStoredPayload {
  if (value === undefined || value === null) return value;
  if (!isPlainObject(value)) return INVALID_STORED_PAYLOAD;
  const optCount = countValidOptionals(value, GITHUB_RUNTIME_OPT_SPECS);
  if (optCount < 0) return INVALID_STORED_PAYLOAD;
  let expected = optCount;
  const overrides: Record<string, unknown> = {};
  let changed = false;

  if ("pullRequest" in value) {
    expected++;
    if (value.pullRequest !== undefined && value.pullRequest !== null) {
      const validated = validateGitHubPullRequest(value.pullRequest);
      if (validated === INVALID_STORED_PAYLOAD) return INVALID_STORED_PAYLOAD;
      if (validated !== value.pullRequest) {
        overrides.pullRequest = validated;
        changed = true;
      }
    }
  }
  if ("error" in value) {
    expected++;
    const validated = validateGitHubRuntimeError(value.error);
    if (validated === INVALID_STORED_PAYLOAD) return INVALID_STORED_PAYLOAD;
    if (validated !== value.error) {
      overrides.error = validated;
      changed = true;
    }
  }
  if (!changed && countOwnKeys(value) === expected) {
    return value as unknown as StoredWorkspaceGitHubRuntime;
  }
  return pickKnownKeys(
    value,
    GITHUB_RUNTIME_KEYS,
    overrides,
  ) as unknown as StoredWorkspaceGitHubRuntime;
}

function validateForgeWeb(value: unknown): ForgeWeb | InvalidStoredPayload {
  if (!isPlainObject(value) || typeof value.host !== "string") return INVALID_STORED_PAYLOAD;
  let expected = 1;
  if ("referenceRepository" in value) {
    expected++;
    if (value.referenceRepository !== undefined && typeof value.referenceRepository !== "string") {
      return INVALID_STORED_PAYLOAD;
    }
  }
  if (countOwnKeys(value) === expected) return value as unknown as ForgeWeb;
  return pickKnownKeys(value, ["host", "referenceRepository"]) as unknown as ForgeWeb;
}

function isNullableDiffStat(value: unknown): boolean {
  if (value === null) return true;
  return (
    isPlainObject(value) &&
    isFiniteNumber(value.additions) &&
    isFiniteNumber(value.deletions) &&
    countOwnKeys(value) === 2
  );
}

function isWorkspaceScriptsArray(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (!isWorkspaceScript(value[i])) return false;
  }
  return true;
}

function hasValidWorkspaceIdentityFields(value: Record<string, unknown>): boolean {
  return (
    isNullableIsoDate(value.createdAt) &&
    isNullableIsoDate(value.lastUserMessageAt) &&
    typeof value.id === "string" &&
    isNullableString(value.projectId) &&
    isNullableString(value.projectDisplayName) &&
    isNullableString(value.projectCustomName) &&
    isNullableString(value.projectCustomIconRevision) &&
    isNullableString(value.projectRootPath) &&
    typeof value.workspaceDirectory === "string" &&
    (value.projectKind === null || isProjectKind(value.projectKind)) &&
    isWorkspaceKind(value.workspaceKind) &&
    typeof value.background === "boolean"
  );
}

function hasValidWorkspaceStateFields(value: Record<string, unknown>): boolean {
  return (
    typeof value.name === "string" &&
    isNullableString(value.title) &&
    isNullableString(value.pinnedAt) &&
    isPlainObject(value.metadata) &&
    isWorkspaceStatus(value.status) &&
    isNullableIsoDate(value.statusEnteredAt) &&
    isNullableNonNegativeInt(value.waitingOn) &&
    isNullableNonNegativeInt(value.heartbeatCount) &&
    value.activityAt === null &&
    isNullableString(value.archivingAt) &&
    isNullableDiffStat(value.diffStat) &&
    isWorkspaceScriptsArray(value.scripts)
  );
}

const WORKSPACE_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["parentWorkspaceId", isString],
  ["worktreeSlug", isString],
  ["branch", isNullableString],
  ["labels", isStringArray],
  ["gitRuntime", isNullableWorkspaceGitRuntime],
  ["forge", isString],
];

export function validateStoredWorkspace(value: unknown): StoredWorkspace | InvalidStoredPayload {
  if (
    !isPlainObject(value) ||
    !hasValidWorkspaceIdentityFields(value) ||
    !hasValidWorkspaceStateFields(value)
  ) {
    return INVALID_STORED_PAYLOAD;
  }
  const optCount = countValidOptionals(value, WORKSPACE_OPT_SPECS);
  if (optCount < 0) return INVALID_STORED_PAYLOAD;
  let expected = 24 + optCount;
  let githubRuntime: StoredWorkspaceGitHubRuntime | null | undefined;
  let githubRuntimeChanged = false;
  if ("githubRuntime" in value) {
    expected++;
    const validated = validateWorkspaceGitHubRuntime(value.githubRuntime);
    if (validated === INVALID_STORED_PAYLOAD) return INVALID_STORED_PAYLOAD;
    if (validated !== value.githubRuntime) {
      githubRuntime = validated;
      githubRuntimeChanged = true;
    }
  }
  let forgeWeb: ForgeWeb | undefined;
  let forgeWebChanged = false;
  if ("forgeWeb" in value) {
    expected++;
    if (value.forgeWeb !== undefined) {
      const validated = validateForgeWeb(value.forgeWeb);
      if (validated === INVALID_STORED_PAYLOAD) return INVALID_STORED_PAYLOAD;
      if (validated !== value.forgeWeb) {
        forgeWeb = validated;
        forgeWebChanged = true;
      }
    }
  }
  if (countOwnKeys(value) !== expected) return INVALID_STORED_PAYLOAD;
  if (!githubRuntimeChanged && !forgeWebChanged) return value as unknown as StoredWorkspace;
  return {
    ...value,
    ...(githubRuntimeChanged ? { githubRuntime } : {}),
    ...(forgeWebChanged ? { forgeWeb } : {}),
  } as unknown as StoredWorkspace;
}

const PROJECT_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["projectKey", isString],
  ["projectIconRevision", isString],
];

export function validateStoredProject(value: unknown): StoredProject | InvalidStoredPayload {
  if (
    !isPlainObject(value) ||
    typeof value.projectId !== "string" ||
    typeof value.projectDisplayName !== "string" ||
    !isNullableString(value.projectCustomName) ||
    !isNullableString(value.projectCustomIconRevision) ||
    typeof value.projectRootPath !== "string" ||
    !isProjectKind(value.projectKind)
  ) {
    return INVALID_STORED_PAYLOAD;
  }
  const optCount = countValidOptionals(value, PROJECT_OPT_SPECS);
  if (optCount < 0 || countOwnKeys(value) !== 6 + optCount) return INVALID_STORED_PAYLOAD;
  return value as unknown as StoredProject;
}

function isDirectoryCursor(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    typeof value.generation === "string" &&
    isNonNegativeInt(value.afterSeq) &&
    countOwnKeys(value) === 2
  );
}

const CHECKPOINT_CURSORS_OPT_SPECS: readonly OptionalFieldSpec[] = [
  ["projects", isDirectoryCursor],
  ["workspaces", isDirectoryCursor],
  ["agents", isDirectoryCursor],
];

export function validateStoredDirectoryCheckpoint(
  value: unknown,
): StoredDirectoryCheckpoint | InvalidStoredPayload {
  if (
    !isPlainObject(value) ||
    value.version !== DIRECTORY_CHECKPOINT_VERSION ||
    !isPlainObject(value.cursors) ||
    countOwnKeys(value) !== 2
  ) {
    return INVALID_STORED_PAYLOAD;
  }
  const optCount = countValidOptionals(value.cursors, CHECKPOINT_CURSORS_OPT_SPECS);
  if (optCount < 0 || countOwnKeys(value.cursors) !== optCount) return INVALID_STORED_PAYLOAD;
  return value as unknown as StoredDirectoryCheckpoint;
}

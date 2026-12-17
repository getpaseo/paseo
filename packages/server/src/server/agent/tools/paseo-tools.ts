import type { ChangeRequestWatches } from "../change-request-watches/index.js";
import { changeRequestStatusSchema } from "../../../services/change-request-source.js";
import { registerPluginTools } from "./plugin-tools.js";
import type { FinishSubscriptions, FinishRegistration } from "../finish-subscriptions/index.js";
import { isExternalReviewLabels, type AgentMessageDelivery } from "../agent-messages/index.js";
import type { AgentMessageReceipt } from "../agent-messages/delivery.js";
import { TOP_LEVEL_QUEUED_PROMPT_GUIDANCE } from "../agent-messages/guidance.js";
import {
  createHostResolver,
  changesAgentSettings,
  HostOperationRejectedError,
  type HostOperation,
  type HostOperations,
  type ToolHosts,
} from "../host-operations/index.js";
import { AgentDirectory } from "../directory.js";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { z } from "zod";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { ensureValidJson } from "../../json-utils.js";
import { CompactUsageReportSchema, projectCompactUsageReport } from "./usage-projection.js";
import type { TargetUsageReport } from "../../plugins/usage-sources/index.js";
import { applyRecordPatch } from "../../record-patch.js";
import type { Logger } from "pino";

import type { AgentMode, AgentProvider, AgentSessionConfig } from "../agent-sdk-types.js";
import type { AgentManager, AgentUpdateOperations, ManagedAgent } from "../agent-manager.js";
import {
  AgentActiveTurnBehaviorSchema,
  AgentMessageDeliveryClassSchema,
  AgentMessageOriginTransportSchema,
  AgentProfileSchema,
  AgentQueueReadinessSchema,
  QueuedAgentMessagePayloadSchema,
  type AgentSnapshotPayload,
  type DaemonPermission,
} from "@getpaseo/protocol/messages";
import { normalizeSystemOrigin } from "@getpaseo/protocol/system-origin";
import { toQueuedAgentMessagePayload } from "../../session/agent-queue-source.js";
import type { DaemonConfigStore } from "../../daemon-config-store.js";
import { normalizeDaemonToolGroups, type ResolvedDaemonToolsConfig } from "../../tools-config.js";
import {
  BUILTIN_TOOL_METADATA,
  isBuiltInToolGroup,
  isToolAllowedInScope,
  type BuiltInToolName,
} from "./tool-metadata.js";
import { featuresFromControls } from "@getpaseo/protocol/option-controls";
import {
  AgentFeatureSchema,
  AgentPermissionRequestPayloadSchema,
  AgentPermissionResponseSchema,
  AgentSnapshotPayloadSchema,
  WorkspaceScriptPayloadSchema,
} from "../../messages.js";
import { buildStoredAgentPayload, toAgentPayload } from "../agent-projections.js";
import {
  AgentDiscoveryItemSchema,
  toAgentMcpListItem,
  toWorkspaceMcpInspectPayload,
  toWorkspaceMcpListItem,
  WorkspaceDiscoveryItemSchema,
  WorkspaceInspectPayloadSchema,
} from "../discovery-projections.js";
import { summarizeAgentActivity } from "../activity-curator.js";
import type { AgentStorage, StoredAgentRecord } from "../agent-storage.js";
import { AgentNotFoundError, loadAgentHistory } from "../agent-loading.js";
import { isStoredAgentProviderAvailable } from "../../persistence-hooks.js";
import {
  archiveByScope,
  killTerminalsForWorkspace,
  requireActiveWorkspaceForArchive,
  type ArchiveDependencies,
} from "../../workspace-archive-service.js";
import { createAgentCommand } from "../create-agent/create.js";
import { inheritWorkspaceBackground } from "../create-agent/intent.js";
import type { VoiceCallerContext, VoiceSpeakHandler } from "../../voice-types.js";
import type { FirstAgentContext } from "../../messages.js";
import { everyMsToFiveFieldCron } from "@getpaseo/protocol/schedule/cadence";
import { expandUserPath, isSameOrDescendantPath, resolvePathFromBase } from "../../path-utils.js";
import type { TerminalManager } from "../../../terminal/terminal-manager.js";
import { encodeTerminalKeyInput } from "@getpaseo/protocol/terminal-key-input";
import { TerminalInputModeTracker } from "@getpaseo/protocol/terminal-input-mode";
import type { CreatePaseoWorktreeWorkflowFn } from "../../worktree-session.js";
import { computeNextRunAt, validateScheduleCadence } from "../../schedule/cron.js";
import {
  InvalidScheduleIdError,
  ScheduleNotFoundError,
  ScheduleStateConflictError,
  type ScheduleService,
} from "../../schedule/service.js";
import {
  ScheduleRunSchema,
  ScheduleSummarySchema,
  StoredScheduleSchema,
  type ScheduleCadence,
  type UpdateScheduleInput,
} from "@getpaseo/protocol/schedule/types";
import type { ProviderSnapshotManager } from "../provider-snapshot-manager.js";
import {
  AgentModelSchema,
  AgentProviderEnum,
  AgentStatusEnum,
  ProviderModeSchema,
  ProviderSummarySchema,
  parseDurationString,
  resolveRequiredProviderModel,
  sanitizePermissionRequest,
  serializeSnapshotWithMetadata,
  toScheduleSummary,
} from "../mcp-shared.js";
import {
  type PromptDispatchDisposition,
  sendPromptToAgent,
  waitForAgentRunStartWithTimeout,
} from "../agent-prompt.js";
import { respondToAgentPermission } from "../permission-response.js";
import {
  archiveAgentCommand,
  cancelAgentRunCommand,
  closeAgentCommand,
  setAgentModeCommand,
  updateAgentCommand,
} from "../lifecycle-command.js";
import { resolveTitleChange, withTitleFields } from "../../title-history.js";
import type { ForgeService } from "../../../services/forge-service.js";
import type { WorkspaceGitService } from "../../workspace-git-service.js";
import {
  type PersistedWorkspaceRecord,
  type ProjectRegistry,
  resolveProjectDisplayName,
  resolveWorkspaceDisplayName,
  type WorkspaceRegistry,
} from "../../workspace-registry.js";
import { checkoutFromPersistedWorkspacePlacement } from "../../workspace-registry-model.js";
import {
  projectWorkspaceDescriptorRecord,
  resolveWorkspaceDescriptorName,
  WorkspaceDirectory,
} from "../../workspace-directory.js";
import type { WorkspaceRuntimeStore } from "../../workspace-runtime-store/index.js";
import { resolveWorktreeSourceCwd } from "../../workspace-source.js";
import type { WorkspaceScriptsService } from "../../session/workspace-scripts/workspace-scripts-service.js";
import {
  type ArchiveCommandDependencies,
  type CreatePaseoWorktreeCommandInput,
  createPaseoWorktreeCommand,
} from "../../worktree/commands.js";
import { registerBrowserTools } from "../../browser-tools/tools.js";
import type { BrowserToolsBroker } from "../../browser-tools/broker.js";
import {
  PaseoToolInputError,
  type PaseoToolCatalog,
  type PaseoToolConfig,
  type PaseoToolDefinition,
  type PaseoToolExecutionContext,
  type PaseoToolResult,
} from "./types.js";
import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";
import { isPaseoToolEnabled } from "../paseo-tool-policy.js";
import { createAgentCallerPolicy } from "../agent-caller-policy.js";
import { isOperatorQuestionPermission } from "../operator-question-permission.js";

export interface PaseoToolHostDependencies {
  resolveTargetUsageReports?: (
    targets: { provider: string; model?: string }[],
  ) => Promise<TargetUsageReport[][]>;
  agentMessages?: () => AgentMessageDelivery;
  changeRequestWatches?: ChangeRequestWatches;
  finishSubscriptions?: () => FinishSubscriptions;
  serverId?: string;
  hosts?: () => ToolHosts;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  terminalManager?: TerminalManager | null;
  getDaemonTcpPort?: () => number | null;
  scheduleService?: ScheduleService | null;
  providerSnapshotManager: ProviderSnapshotManager;
  daemonConfigStore?: Pick<DaemonConfigStore, "get">;
  github?: ForgeService;
  workspaceGitService?: Pick<
    WorkspaceGitService,
    "getSnapshot" | "listWorktrees" | "resolveRepoRoot" | "invalidateWorktrees"
  >;
  findWorkspaceIdForCwd?: ArchiveDependencies["findWorkspaceIdForCwd"];
  worktreeManagers?: ArchiveDependencies["worktreeManagers"];
  workspaceArchiveOperations?: ArchiveDependencies["workspaceArchiveOperations"];
  assertWorkspaceAutomationAllowed?: ArchiveDependencies["assertWorkspaceAutomationAllowed"];
  isCheckoutUntrusted?: ArchiveDependencies["isCheckoutUntrusted"];
  listActiveWorkspaces?: ArchiveDependencies["listActiveWorkspaces"];
  archiveWorkspaceRecord?: ArchiveDependencies["archiveWorkspaceRecord"];
  emitWorkspaceUpdatesForWorkspaceIds?: ArchiveDependencies["emitWorkspaceUpdatesForWorkspaceIds"];
  workspaceRegistry?: Pick<WorkspaceRegistry, "get" | "listActive" | "upsert" | "update">;
  projectRegistry?: Pick<ProjectRegistry, "get" | "list">;
  workspaceRuntimeStore?: WorkspaceRuntimeStore;
  getArchivingAt?: (workspaceId: string) => string | null;
  createDirectoryWorkspace?: (
    cwd: string,
    title?: string | null,
    projectId?: string,
    context?: {
      background?: boolean;
      callerWorkspaceId?: string;
      metadata?: Record<string, JsonValue>;
    },
  ) => Promise<PersistedWorkspaceRecord>;
  workspaceScripts?: Pick<WorkspaceScriptsService, "list" | "launch" | "stop">;
  markWorkspaceArchiving?: ArchiveDependencies["markWorkspaceArchiving"];
  clearWorkspaceArchiving?: ArchiveDependencies["clearWorkspaceArchiving"];
  lifecycle?: ArchiveDependencies["lifecycle"];
  createPaseoWorktree?: CreatePaseoWorktreeWorkflowFn;
  // Mints a fresh directory workspace for a cwd and returns its id.
  ensureWorkspaceForCreate?: (
    cwd: string,
    firstAgentContext?: FirstAgentContext,
    context?: { background?: boolean; callerWorkspaceId?: string },
  ) => Promise<string>;
  toolsConfig?: ResolvedDaemonToolsConfig;
  allowedPermissions?: ReadonlySet<DaemonPermission>;
  // COMPAT(legacyBrowserToolsOption): added in v0.18.2, prefer toolsConfig.groups.browser.
  browserToolsEnabled?: boolean;
  browserToolsBroker?: BrowserToolsBroker | null;
  paseoToolPolicy?: ProviderPaseoToolsPolicy;
  paseoHome?: string;
  worktreesRoot?: string;
  /**
   * ID of the agent that is using this tool catalog.
   * Used for cwd/mode inheritance when agents spawn child agents.
   */
  callerAgentId?: string;
  /**
   * Optional resolver for session-bound speak handlers.
   * Used by hidden voice agents to narrate through daemon-managed TTS.
   */
  resolveSpeakHandler?: (callerAgentId: string) => VoiceSpeakHandler | null;
  resolveCallerContext?: (callerAgentId: string) => VoiceCallerContext | null;
  enableVoiceTools?: boolean;
  voiceOnly?: boolean;
  logger: Logger;
}

interface ProviderSummary {
  id: AgentProvider;
  label: string;
  description: string;
  enabled: boolean;
  modes: AgentMode[];
  status: string;
  error?: string;
}

const FULL_AGENT_UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const AGENT_ID_INPUT_SCHEMA = z
  .string()
  .describe("Full agent UUID or a unique ID prefix (for example, from list_agents or paseo ls).");

function formatAmbiguousAgentMatches(ids: readonly string[]): string {
  const preview = ids.slice(0, 5).join(", ");
  return ids.length > 5 ? `${preview}, …` : preview;
}

const WorkspaceAutomationSummarySchema = z.object({
  parentWorkspaceId: z.string().optional(),
  workspaceId: z.string(),
  projectId: z.string(),
  cwd: z.string(),
  isolation: z.enum(["local", "worktree"]),
  kind: z.enum(["directory", "local_checkout", "worktree"]),
  title: z.string().nullable(),
  background: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()),
});

function toWorkspaceAutomationSummary(workspace: PersistedWorkspaceRecord) {
  return {
    workspaceId: workspace.workspaceId,
    projectId: workspace.projectId,
    cwd: workspace.cwd,
    isolation: workspace.kind === "worktree" ? ("worktree" as const) : ("local" as const),
    kind: workspace.kind,
    title: workspace.title,
    background: workspace.background,
    parentWorkspaceId: workspace.parentWorkspaceId,
    metadata: workspace.metadata ?? {},
  };
}

function validateWorkspaceMetadataPatch(
  metadata: Record<string, unknown>,
): Record<string, JsonValue> {
  try {
    const serialized = JSON.stringify(metadata, (_key, value) => {
      if (typeof value === "number" && !Number.isFinite(value)) {
        throw new PaseoToolInputError("Invalid metadata value: numbers must be finite");
      }
      if (
        value === undefined ||
        typeof value === "function" ||
        typeof value === "symbol" ||
        typeof value === "bigint"
      ) {
        throw new PaseoToolInputError("Invalid metadata value: values must be JSON-serializable");
      }
      return value;
    });
    return JSON.parse(serialized) as Record<string, JsonValue>;
  } catch (error) {
    if (error instanceof PaseoToolInputError) throw error;
    throw new PaseoToolInputError(
      `Invalid metadata value: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

type WorkspaceWorktreeMode = "branch-off" | "checkout-branch" | "checkout-pr";

interface WorkspaceWorktreeOptions {
  mode?: WorkspaceWorktreeMode;
  worktreeSlug?: string;
  branchName?: string;
  baseBranch?: string;
  branch?: string;
  prNumber?: number;
  forge?: string;
}

type WorkspaceWorktreeTarget = Pick<
  CreatePaseoWorktreeCommandInput,
  "action" | "branchName" | "refName" | "checkoutSource"
>;

function assertOptionsAbsent(
  options: Array<[name: string, value: unknown]>,
  message: string,
): void {
  if (options.some(([, value]) => value !== undefined)) {
    throw new PaseoToolInputError(message);
  }
}

async function isExistingDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

function isMissingPathError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return error.code === "ENOENT" || error.code === "ENOTDIR";
}

function resolveWorkspaceWorktreeTarget(input: WorkspaceWorktreeOptions): WorkspaceWorktreeTarget {
  switch (input.mode ?? "branch-off") {
    case "branch-off":
      assertOptionsAbsent(
        [
          ["branch", input.branch],
          ["prNumber", input.prNumber],
          ["forge", input.forge],
        ],
        "branch, prNumber, and forge require a checkout mode",
      );
      return {
        action: "branch-off",
        ...(input.branchName ? { branchName: input.branchName } : {}),
        ...(input.baseBranch ? { refName: input.baseBranch } : {}),
      };
    case "checkout-branch":
      if (!input.branch) {
        throw new PaseoToolInputError("branch is required for checkout-branch mode");
      }
      assertOptionsAbsent(
        [
          ["branchName", input.branchName],
          ["baseBranch", input.baseBranch],
          ["prNumber", input.prNumber],
          ["forge", input.forge],
        ],
        "branchName, baseBranch, prNumber, and forge are not valid for checkout-branch mode",
      );
      return { action: "checkout", refName: input.branch };
    case "checkout-pr":
      if (input.prNumber === undefined) {
        throw new PaseoToolInputError("prNumber is required for checkout-pr mode");
      }
      assertOptionsAbsent(
        [
          ["branchName", input.branchName],
          ["baseBranch", input.baseBranch],
          ["branch", input.branch],
        ],
        "branchName, baseBranch, and branch are not valid for checkout-pr mode",
      );
      return {
        action: "checkout",
        checkoutSource: {
          kind: "change_request",
          ...(input.forge ? { forge: input.forge } : {}),
          number: input.prNumber,
        },
      };
  }
}

function toProviderSummary(entry: {
  provider: AgentProvider;
  label?: string;
  description?: string;
  enabled: boolean;
  modes?: AgentMode[];
  status: string;
  error?: string;
}): ProviderSummary {
  return {
    id: entry.provider,
    label: entry.label ?? entry.provider,
    description: entry.description ?? "",
    enabled: entry.enabled,
    modes: entry.modes ?? [],
    status: entry.status === "ready" ? "available" : entry.status,
    ...(entry.error ? { error: entry.error } : {}),
  };
}

function resolveScheduleProviderAndModel(params: {
  provider?: string;
  defaultProvider: AgentProvider;
}): { provider: AgentProvider; model?: string } {
  const providerInput = params.provider?.trim() || params.defaultProvider;
  const slashIndex = providerInput.indexOf("/");
  if (slashIndex === -1) {
    return { provider: providerInput };
  }

  const provider = providerInput.slice(0, slashIndex).trim();
  const model = providerInput.slice(slashIndex + 1).trim();
  if (!provider || !model) {
    throw new PaseoToolInputError("provider must be <provider> or <provider>/<model>");
  }

  return {
    provider: provider,
    model,
  };
}

function resolveScheduleUpdateProviderAndModel(params: {
  provider?: string;
  model?: string | null;
}): { provider?: string; model?: string | null } {
  const providerInput = params.provider?.trim();
  const modelInput = typeof params.model === "string" ? params.model.trim() : params.model;

  if (params.model !== undefined && modelInput === "") {
    throw new PaseoToolInputError("model cannot be empty");
  }

  if (!providerInput) {
    return params.model !== undefined ? { model: modelInput } : {};
  }

  const slashIndex = providerInput.indexOf("/");
  if (slashIndex === -1) {
    return {
      provider: providerInput,
      ...(params.model !== undefined ? { model: modelInput } : {}),
    };
  }

  const provider = providerInput.slice(0, slashIndex).trim();
  const modelFromProvider = providerInput.slice(slashIndex + 1).trim();
  if (!provider || !modelFromProvider) {
    throw new PaseoToolInputError("provider must be <provider> or <provider>/<model>");
  }
  if (params.model === null) {
    throw new PaseoToolInputError("provider specifies a model but model is null");
  }
  if (typeof modelInput === "string" && modelInput !== modelFromProvider) {
    throw new PaseoToolInputError("Conflicting model values provided");
  }

  return {
    provider,
    model: modelInput ?? modelFromProvider,
  };
}

interface ScheduleUpdateToolInput {
  id: string;
  every?: string;
  cron?: string;
  timezone?: string;
  name?: string | null;
  prompt?: string;
  maxRuns?: number | null;
  provider?: string;
  model?: string | null;
  mode?: string | null;
  cwd?: string;
  archiveOnFinish?: boolean;
  expiresIn?: string;
  clearExpires?: boolean;
}

function normalizeScheduleCadenceArg(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  return trimmed;
}

function normalizeScheduleTimeZoneArg(value: string | undefined): string | undefined {
  return normalizeScheduleCadenceArg(value);
}

function addScheduleCadenceIssue(
  input: { cron?: string; timezone?: string },
  context: z.RefinementCtx,
): void {
  const expression = input.cron?.trim();
  if (!expression) {
    return;
  }
  const cadence: ScheduleCadence = {
    type: "cron",
    expression,
    ...(input.timezone !== undefined ? { timezone: input.timezone.trim() } : {}),
  };
  try {
    validateScheduleCadence(cadence);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    context.addIssue({
      code: "custom",
      path: [message.startsWith("Invalid cron time zone:") ? "timezone" : "cron"],
      message,
    });
    return;
  }
  try {
    computeNextRunAt(cadence, new Date());
  } catch (error) {
    context.addIssue({
      code: "custom",
      path: ["cron"],
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

function parseToolArguments<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new PaseoToolInputError(result.error.message, result.error.issues);
  }
  return result.data;
}

function addScheduleDurationIssue(value: string, context: z.RefinementCtx): void {
  try {
    parseDurationString(value);
  } catch (error) {
    context.addIssue({
      code: "custom",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

const scheduleDurationInputSchema = z.string().superRefine(addScheduleDurationIssue);

function resolveScheduleUpdateCadence(input: ScheduleUpdateToolInput): ScheduleCadence | undefined {
  const every = normalizeScheduleCadenceArg(input.every);
  const cron = normalizeScheduleCadenceArg(input.cron);
  const timeZone = normalizeScheduleTimeZoneArg(input.timezone);

  if (every !== undefined && cron !== undefined) {
    throw new PaseoToolInputError("Specify at most one of every or cron");
  }
  if (timeZone !== undefined && cron === undefined) {
    throw new PaseoToolInputError("timezone can only be used with cron");
  }
  if (every !== undefined) {
    // COMPAT(scheduleEveryInput): accept the old hidden field and canonicalize it before write.
    // Added in v0.2.0; remove after 2027-01-17.
    const everyMs = parseDurationString(parseToolArguments(scheduleDurationInputSchema, every));
    const expression = everyMsToFiveFieldCron(everyMs);
    if (expression) {
      return { type: "cron", expression };
    }
    throw new PaseoToolInputError(`${every} cannot be represented faithfully by five-field cron`);
  }
  if (cron !== undefined) {
    return {
      type: "cron",
      expression: cron,
      ...(timeZone !== undefined ? { timezone: timeZone } : {}),
    };
  }
  return undefined;
}

function resolveScheduleUpdateExpiresAt(input: ScheduleUpdateToolInput): string | null | undefined {
  if (input.expiresIn !== undefined && input.clearExpires) {
    throw new PaseoToolInputError("Specify at most one of expiresIn or clearExpires");
  }
  if (input.expiresIn !== undefined) {
    return new Date(Date.now() + parseDurationString(input.expiresIn)).toISOString();
  }
  if (input.clearExpires) {
    return null;
  }
  return undefined;
}

function buildScheduleUpdateInput(input: ScheduleUpdateToolInput): UpdateScheduleInput {
  const cadence = resolveScheduleUpdateCadence(input);
  const expiresAt = resolveScheduleUpdateExpiresAt(input);
  const providerModelPatch = resolveScheduleUpdateProviderAndModel({
    provider: input.provider,
    model: input.model,
  });
  const newAgentConfig = {
    ...(providerModelPatch.provider !== undefined ? { provider: providerModelPatch.provider } : {}),
    ...(providerModelPatch.model !== undefined ? { model: providerModelPatch.model } : {}),
    ...(input.mode !== undefined ? { modeId: input.mode } : {}),
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    ...(input.archiveOnFinish !== undefined ? { archiveOnFinish: input.archiveOnFinish } : {}),
  };

  return {
    id: input.id,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
    ...(cadence !== undefined ? { cadence } : {}),
    ...(input.maxRuns !== undefined ? { maxRuns: input.maxRuns } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(Object.keys(newAgentConfig).length > 0 ? { newAgentConfig } : {}),
  };
}

function resolveChildAgentCwd(params: {
  parentCwd: string;
  requestedCwd?: string;
  lockedCwd?: string;
  allowCustomCwd: boolean;
}): string {
  const lockedCwd = params.lockedCwd?.trim();
  if (lockedCwd) {
    return expandUserPath(lockedCwd);
  }

  const requestedCwd = params.requestedCwd?.trim();
  if (!requestedCwd || !params.allowCustomCwd) {
    return params.parentCwd;
  }

  return resolvePathFromBase(params.parentCwd, requestedCwd);
}

const TerminalSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  cwd: z.string(),
});

const StatusPermissionClassificationSchema = z.object({
  id: z.string(),
  kind: z.enum(["tool", "plan", "question", "mode", "other"]),
  name: z.string(),
  title: z.string().nullish(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
});

interface TerminalKeyTokenInput {
  key: string;
  literal: boolean;
  preamble: string;
}

function resolveTerminalKeyToken({ key, literal, preamble }: TerminalKeyTokenInput): string {
  if (literal) {
    return key;
  }

  const match = /^((?:[CMS]-)*)(.+)$/.exec(key);
  if (!match) {
    return key;
  }
  const [, modifiers, token] = match;
  const aliases: Record<string, string> = {
    Up: "ArrowUp",
    Down: "ArrowDown",
    Left: "ArrowLeft",
    Right: "ArrowRight",
    BSpace: "Backspace",
    Space: " ",
  };
  const inputMode = new TerminalInputModeTracker();
  inputMode.feed(preamble);
  const encodedKey = Object.hasOwn(aliases, token) ? aliases[token] : token;
  return (
    encodeTerminalKeyInput(
      {
        key: encodedKey,
        ctrl: modifiers.includes("C-"),
        alt: modifiers.includes("M-"),
        shift: modifiers.includes("S-"),
      },
      { inputMode: inputMode.getState() },
    ) || key
  );
}

export function createPaseoToolCatalog(options: PaseoToolHostDependencies): PaseoToolCatalog {
  return createToolCatalog(options, options.callerAgentId ? "agent" : "top-level");
}

export function createPaseoAgentToolManifest(
  options: PaseoToolHostDependencies,
): Pick<PaseoToolCatalog, "tools"> {
  // Plugins register before a caller exists, but every execution uses an agent-bound catalog.
  return { tools: createToolCatalog(options, "agent").tools };
}

function createToolCatalog(
  options: PaseoToolHostDependencies,
  scope: "agent" | "top-level",
): PaseoToolCatalog {
  const {
    agentManager,
    agentStorage,
    terminalManager,
    workspaceScripts,
    scheduleService,
    providerSnapshotManager,
    daemonConfigStore,
    callerAgentId,
    resolveSpeakHandler,
    resolveCallerContext,
    logger,
  } = options;
  const childLogger = logger.child({ module: "agent", component: "paseo-tool-catalog" });
  const callerContext = callerAgentId ? (resolveCallerContext?.(callerAgentId) ?? null) : null;
  const callerPolicy = createAgentCallerPolicy({
    callerAgentId,
    serverId: options.serverId,
    agentManager,
    agentStorage,
    providerSnapshotManager,
  });

  const parseToolInput = async (tool: PaseoToolDefinition, input: unknown): Promise<unknown> => {
    const inputSchema = tool.inputSchema;
    if (!inputSchema) {
      return input;
    }
    const schema =
      typeof inputSchema === "object" &&
      inputSchema !== null &&
      typeof (inputSchema as { safeParseAsync?: unknown }).safeParseAsync === "function"
        ? (inputSchema as z.ZodType)
        : z.object(inputSchema as z.ZodRawShape).passthrough();
    const result = await schema.safeParseAsync(input);
    if (!result.success) {
      throw new PaseoToolInputError(result.error.message, result.error.issues);
    }
    return result.data;
  };

  function agentMessages(): AgentMessageDelivery {
    if (!options.agentMessages) throw new Error("Agent message delivery is not configured");
    return options.agentMessages();
  }
  function finishSubscriptions(): FinishSubscriptions {
    if (!options.finishSubscriptions) throw new Error("Finish subscriptions are not configured");
    return options.finishSubscriptions();
  }
  async function resolveToolAgentId(requestedId: string): Promise<string> {
    const trimmed = requestedId.trim();
    if (!trimmed) {
      throw new PaseoToolInputError("Agent ID cannot be empty");
    }

    const liveAgents = agentManager.listAgents();
    const liveExact = liveAgents.find((agent) => !agent.internal && agent.id === trimmed);
    if (liveExact) {
      return liveExact.id;
    }

    const storedRecords = await agentStorage.listActive({ includeArchived: true });
    const knownIds = new Set<string>();
    for (const agent of liveAgents) {
      if (!agent.internal) {
        knownIds.add(agent.id);
      }
    }
    for (const record of storedRecords) {
      if (!record.internal) {
        knownIds.add(record.id);
      }
    }

    if (knownIds.has(trimmed)) {
      return trimmed;
    }

    const normalized = trimmed.toLowerCase();
    if (FULL_AGENT_UUID_PATTERN.test(trimmed)) {
      for (const id of knownIds) {
        if (id.toLowerCase() === normalized) {
          return id;
        }
      }
      return trimmed;
    }

    const prefixMatches = Array.from(knownIds).filter((id) =>
      id.toLowerCase().startsWith(normalized),
    );
    if (prefixMatches.length === 1 && prefixMatches[0]) {
      return prefixMatches[0];
    }
    if (prefixMatches.length > 1) {
      throw new PaseoToolInputError(
        `Agent ID prefix "${trimmed}" is ambiguous (${formatAmbiguousAgentMatches(prefixMatches)}). Pass a longer prefix or the full agent UUID.`,
      );
    }

    return trimmed;
  }

  function notifyWhenPromptedAgentFinishes(explicit: unknown): boolean {
    return typeof explicit === "boolean"
      ? explicit
      : (daemonConfigStore?.get().agentMessages?.defaultNotifyOnFinish ?? true);
  }

  function annotateHostResponse(
    response: PaseoToolResult,
    destination: string | undefined,
    notifyOnFinish: boolean,
  ): PaseoToolResult {
    const structured = response.structuredContent as { guidance?: unknown } | undefined;
    const guidance =
      notifyOnFinish && !response.isError && typeof structured?.guidance === "string"
        ? `${structured.guidance} ${PROMPTED_AGENT_NOTIFICATION_GUIDANCE}`
        : undefined;
    return {
      ...response,
      structuredContent: {
        ...structured,
        ...(destination ? { serverId: destination } : {}),
        ...(guidance ? { guidance } : {}),
      },
    };
  }

  function defaultPromptBehavior() {
    return daemonConfigStore?.get().agentMessages?.defaultBehavior ?? "steer";
  }

  async function prepareRemoteNotification(
    name: string,
    destination: string | undefined,
    resolvedAgentId: string,
    input: Record<string, unknown>,
  ): Promise<FinishRegistration | undefined> {
    if (
      name !== "send_agent_prompt" ||
      destination === options.serverId ||
      !callerAgentId ||
      !notifyWhenPromptedAgentFinishes(input.notifyOnFinish)
    )
      return undefined;
    return finishSubscriptions().register(
      { childAgentId: resolvedAgentId, callerAgentId, serverId: destination },
      true,
    );
  }
  async function registerRemoteCreation(
    name: string,
    destination: string | undefined,
    input: Record<string, unknown>,
    response: PaseoToolResult,
  ): Promise<void> {
    if (
      name !== "create_agent" ||
      destination === options.serverId ||
      !callerAgentId ||
      input.notifyOnFinish === false ||
      response.isError
    )
      return;
    const childAgentId = (response.structuredContent as { agentId: string }).agentId;
    await finishSubscriptions().register({
      childAgentId,
      callerAgentId,
      serverId: destination,
      requireParentOwnership: true,
    });
  }
  const localHostOperations = new Map<string, HostOperation>();
  const tools = new Map<string, PaseoToolDefinition>();
  const builtinNames = new Set<string>();
  const hostTools = new Map([
    ["create_agent", "createAgent"],
    ["create_workspace", "createWorkspace"],
    ["list_workspaces", "listWorkspaces"],
    ["inspect_workspace", "inspectWorkspace"],
    ["update_workspace", "updateWorkspace"],
    ["send_agent_prompt", "sendPrompt"],
    ["get_agent_status", "getStatus"],
    ["get_agent_activity", "getActivity"],
    ["list_agents", "listAgents"],
    ["archive_agent", "archiveAgent"],
    ["update_agent", "updateAgent"],
  ] as const satisfies ReadonlyArray<readonly [string, keyof HostOperations]>);
  const hostResolver = createHostResolver({
    serverId: options.serverId ?? "self",
    callerAgentId,
    caller: () => resolveCallerAgent(),
    callerPolicy,
    lockedCwd: callerContext?.lockedCwd,
    hosts: () => {
      if (!options.hosts) throw new Error("Connected hosts are not configured");
      return options.hosts();
    },
    local: {
      createAgent: (args, context) => localHostOperations.get("create_agent")!(args, context),
      createWorkspace: (args, context) =>
        localHostOperations.get("create_workspace")!(args, context),
      listWorkspaces: (args, context) => localHostOperations.get("list_workspaces")!(args, context),
      inspectWorkspace: (args, context) =>
        localHostOperations.get("inspect_workspace")!(args, context),
      updateWorkspace: (args, context) =>
        localHostOperations.get("update_workspace")!(args, context),
      sendPrompt: (args, context) => localHostOperations.get("send_agent_prompt")!(args, context),
      getStatus: (args, context) => localHostOperations.get("get_agent_status")!(args, context),
      getActivity: (args, context) => localHostOperations.get("get_agent_activity")!(args, context),
      listAgents: (args, context) => localHostOperations.get("list_agents")!(args, context),
      archiveAgent: (args, context) => localHostOperations.get("archive_agent")!(args, context),
      updateAgent: (args, context) => localHostOperations.get("update_agent")!(args, context),
    },
  });
  const toolsConfig: ResolvedDaemonToolsConfig = options.toolsConfig ?? {
    enabled: true,
    groups: normalizeDaemonToolGroups(undefined, options.browserToolsEnabled),
  };
  const registerTool = (
    name: BuiltInToolName,
    config: PaseoToolConfig,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Tool handlers are schema-validated at registration boundaries.
    handler: (input: any, context: PaseoToolExecutionContext) => Promise<PaseoToolResult>,
  ) => {
    builtinNames.add(name);
    const metadata = BUILTIN_TOOL_METADATA[name];
    if (!isToolAllowedInScope(metadata.scope, scope)) {
      return;
    }
    // Voice mode delivers `speak` on its own, whether or not agent tools are enabled.
    if (scope === "agent" && !toolsConfig.enabled && metadata.group !== "voice") {
      return;
    }
    if (isBuiltInToolGroup(metadata.group) && !toolsConfig.groups[metadata.group]) {
      return;
    }
    if (options.allowedPermissions && !options.allowedPermissions.has(metadata.permission)) {
      return;
    }
    if (!isPaseoToolEnabled(options.paseoToolPolicy, name)) {
      return;
    }
    const operation = hostTools.get(name as Parameters<typeof hostTools.get>[0]);
    if (operation) {
      localHostOperations.set(name, handler);
      const original = config.inputSchema;
      const selector = {
        serverId: z
          .string()
          .min(1)
          .optional()
          .describe("Destination server ID from list_hosts; omit for this host."),
      };
      config = {
        ...config,
        inputSchema:
          original instanceof z.ZodObject
            ? original.extend(selector)
            : { ...(original as z.ZodRawShape), ...selector },
      };
      const applyRemoteSoftSteerPolicy = async (
        destination: string | undefined,
        rawInput: Record<string, unknown>,
      ): Promise<Record<string, unknown>> => {
        if (name !== "send_agent_prompt" || destination === options.serverId || !callerAgentId) {
          return rawInput;
        }
        const liveLabels = agentManager.getAgentLabels?.(callerAgentId);
        if (liveLabels !== undefined) {
          return isExternalReviewLabels(liveLabels)
            ? { ...rawInput, maxQueueWaitMs: null }
            : rawInput;
        }
        const stored = await agentStorage.get(callerAgentId);
        if (!stored || isExternalReviewLabels(stored.labels)) {
          return { ...rawInput, maxQueueWaitMs: null };
        }
        return rawInput;
      };
      handler = async ({ serverId, ...input }, context) => {
        const destination = serverId ?? options.serverId;
        let remoteNotification: FinishRegistration | undefined;
        const operationContext =
          name === "send_agent_prompt" && destination !== options.serverId
            ? {
                ...context,
                beforeRemotePromptSend: async (resolvedAgentId: string) => {
                  remoteNotification = await prepareRemoteNotification(
                    name,
                    destination,
                    resolvedAgentId,
                    input,
                  );
                },
              }
            : context;
        const forwardedInput = await applyRemoteSoftSteerPolicy(destination, input);
        try {
          const response = await hostResolver.use(serverId, (host) =>
            host[operation](forwardedInput, operationContext),
          );
          if (response.isError) await remoteNotification?.reject();
          else remoteNotification?.accept();
          await registerRemoteCreation(name, destination, input, response);
          const visibleResponse =
            name === "get_agent_status" ? statusResponseForCaller(response) : response;
          return annotateHostResponse(visibleResponse, destination, Boolean(remoteNotification));
        } catch (error) {
          // A lost response does not establish whether the remote daemon admitted the prompt.
          // Reconcile the child rather than silently dropping notification intent.
          if (error instanceof PaseoToolInputError || error instanceof HostOperationRejectedError)
            await remoteNotification?.reject();
          else remoteNotification?.accept();
          if (!options.serverId) throw error;
          const failure = {
            serverId: destination,
            error: error instanceof Error ? error.message : String(error),
            ...(error instanceof Error && "code" in error ? { code: error.code } : {}),
            ...(error instanceof Error && "outcome" in error ? { outcome: error.outcome } : {}),
          };
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify(failure) }],
            structuredContent: failure,
          };
        }
      };
    }
    tools.set(name, {
      name,
      title: config.title,
      description: config.description ?? name,
      group: metadata.group,
      scope: metadata.scope,
      permission: metadata.permission,
      inputSchema: config.inputSchema,
      outputSchema: config.outputSchema,
      handler: handler as PaseoToolDefinition["handler"],
    });
  };
  const toCatalog = (): PaseoToolCatalog => ({
    tools,
    getTool(name: string): PaseoToolDefinition | undefined {
      return tools.get(name);
    },
    async executeTool(
      name: string,
      input: unknown,
      context: PaseoToolExecutionContext = {},
    ): Promise<PaseoToolResult> {
      const tool = tools.get(name);
      if (!tool) {
        throw new PaseoToolInputError(`Paseo tool not found: ${name}`);
      }
      return tool.handler(await parseToolInput(tool, input), context);
    },
  });

  const buildCronScheduleCadence = (input: {
    cron: string | undefined;
    timezone?: string;
  }): ScheduleCadence => {
    const expression = input.cron?.trim() ?? "";
    if (!expression) {
      throw new PaseoToolInputError("cron is required");
    }
    const timezone = normalizeScheduleTimeZoneArg(input.timezone);
    return {
      type: "cron",
      expression,
      ...(timezone !== undefined ? { timezone } : {}),
    };
  };

  const buildScheduleExpiry = (expiresIn: string | undefined): string | undefined => {
    return expiresIn === undefined
      ? undefined
      : new Date(Date.now() + parseDurationString(expiresIn)).toISOString();
  };

  const resolveCallerAgent = () => {
    if (!callerAgentId) {
      return null;
    }
    const parentAgent = agentManager.getAgent(callerAgentId);
    if (!parentAgent) {
      throw new PaseoToolInputError(`Parent agent ${callerAgentId} not found`);
    }
    return parentAgent;
  };

  const workspaceBackgroundIntent = (background: boolean | undefined) => {
    const caller = resolveCallerAgent();
    return {
      background: inheritWorkspaceBackground(background, caller),
      callerWorkspaceId: caller?.workspaceId,
    };
  };

  const resolveCreateAgentConfig = (
    selectedProvider: string,
    rawSystemPrompt?: string,
  ): Partial<AgentSessionConfig> | undefined => {
    const inheritedConfig = resolveInheritedProviderConfig(selectedProvider);
    const systemPrompt = rawSystemPrompt?.trim();
    if (!inheritedConfig && !systemPrompt) {
      return undefined;
    }
    return {
      ...inheritedConfig,
      ...(systemPrompt ? { systemPrompt } : {}),
    };
  };

  const resolveInheritedProviderConfig = (
    selectedProvider: string,
  ): Pick<AgentSessionConfig, "providerOptions"> | undefined => {
    const callerAgent = resolveCallerAgent();
    if (callerAgent?.provider !== selectedProvider || !callerAgent.config?.providerOptions) {
      return undefined;
    }
    return { providerOptions: callerAgent.config.providerOptions };
  };

  const resolveScopedCwd = (requestedCwd?: string, opts?: { required?: boolean }): string => {
    const callerAgent = resolveCallerAgent();
    if (callerAgent) {
      return resolveChildAgentCwd({
        parentCwd: callerAgent.cwd,
        requestedCwd,
        lockedCwd: callerContext?.lockedCwd,
        allowCustomCwd: callerContext?.allowCustomCwd ?? true,
      });
    }

    const trimmedCwd = requestedCwd?.trim();
    if (!trimmedCwd) {
      if (opts?.required) {
        throw new PaseoToolInputError("cwd is required");
      }
      throw new PaseoToolInputError("cwd is required outside an agent-scoped session");
    }

    return expandUserPath(trimmedCwd);
  };

  async function resolveTerminalWorkspaceId(resolvedCwd: string): Promise<string> {
    // An agent-spawned terminal belongs to the caller agent's workspace. Only if
    // the caller has no workspace do we mint one for the cwd.
    const callerAgent = callerAgentId ? agentManager.getAgent(callerAgentId) : null;
    if (callerAgent?.workspaceId) {
      return callerAgent.workspaceId;
    }

    if (!options.ensureWorkspaceForCreate) {
      if (callerAgentId) {
        throw new Error(
          `Caller agent ${callerAgentId} has no workspace and workspace minting is not configured`,
        );
      }
      throw new PaseoToolInputError("workspaceId is required outside an agent-scoped session");
    }

    return options.ensureWorkspaceForCreate(resolvedCwd);
  }

  function resolveWorkspaceIdForRename(requestedWorkspaceId?: string): string {
    const explicitWorkspaceId = requestedWorkspaceId?.trim();
    if (explicitWorkspaceId) {
      return explicitWorkspaceId;
    }

    if (callerAgentId) {
      const callerAgent = resolveCallerAgent();
      if (!callerAgent?.workspaceId) {
        throw new PaseoToolInputError(`Caller agent ${callerAgentId} has no current workspace`);
      }
      return callerAgent.workspaceId;
    }
    throw new PaseoToolInputError("workspaceId is required outside an agent-scoped session");
  }

  const buildCallerAgentScheduleConfigExtras = (
    callerAgent: NonNullable<ReturnType<typeof resolveCallerAgent>>,
    resolvedProvider: string,
  ): Record<string, unknown> => {
    return {
      ...(callerAgent.config.thinkingOptionId
        ? { thinkingOptionId: callerAgent.config.thinkingOptionId }
        : {}),
      ...(callerAgent.provider === resolvedProvider && callerAgent.config.providerOptions
        ? { providerOptions: callerAgent.config.providerOptions }
        : {}),
      ...(callerAgent.config.systemPrompt ? { systemPrompt: callerAgent.config.systemPrompt } : {}),
      ...(callerAgent.config.mcpServers ? { mcpServers: callerAgent.config.mcpServers } : {}),
    };
  };

  const buildCallerAgentScheduleConfig = (
    callerAgent: NonNullable<ReturnType<typeof resolveCallerAgent>>,
    params?: { provider?: string; cwd?: string },
  ) => {
    const hasProviderOverride = params?.provider !== undefined;
    const resolvedProviderModel = hasProviderOverride
      ? resolveScheduleProviderAndModel({
          provider: params?.provider,
          defaultProvider: callerAgent.provider,
        })
      : null;
    const resolvedProvider = resolvedProviderModel?.provider ?? callerAgent.provider;
    let resolvedModel: string | undefined;
    if (resolvedProviderModel?.model) {
      resolvedModel = resolvedProviderModel.model;
    } else if (!hasProviderOverride && callerAgent.config.model) {
      resolvedModel = callerAgent.config.model;
    }
    return {
      provider: resolvedProvider,
      cwd: params?.cwd?.trim() ? expandUserPath(params.cwd) : callerAgent.cwd,
      ...(callerAgent.currentModeId && callerAgent.provider === resolvedProvider
        ? {
            modeId: callerAgent.currentModeId,
          }
        : {}),
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...buildCallerAgentScheduleConfigExtras(callerAgent, resolvedProvider),
    };
  };

  const resolveNewAgentScheduleTarget = (params?: {
    provider?: string;
    cwd?: string;
    isolation?: "local" | "worktree";
    archiveOnFinish?: boolean;
  }) => {
    const archiveOnFinish =
      params?.archiveOnFinish === undefined ? {} : { archiveOnFinish: params.archiveOnFinish };
    const callerAgent = resolveCallerAgent();
    if (callerAgent) {
      return {
        type: "new-agent" as const,
        config: {
          ...buildCallerAgentScheduleConfig(callerAgent, params),
          ...(params?.isolation ? { isolation: params.isolation } : {}),
          ...archiveOnFinish,
        },
      };
    }

    if (!params?.provider?.trim()) {
      throw new PaseoToolInputError("provider is required when target is new-agent");
    }

    const resolvedProviderModel = resolveScheduleProviderAndModel({
      provider: params?.provider,
      defaultProvider: params.provider,
    });
    return {
      type: "new-agent" as const,
      config: {
        provider: resolvedProviderModel.provider,
        cwd: params?.cwd?.trim() ? expandUserPath(params.cwd) : process.cwd(),
        ...(resolvedProviderModel.model ? { model: resolvedProviderModel.model } : {}),
        ...(params?.isolation ? { isolation: params.isolation } : {}),
        ...archiveOnFinish,
      },
    };
  };

  async function requireScheduleTarget(id: string, type: "agent" | "new-agent") {
    if (!scheduleService) {
      throw new Error("Schedule service is not configured");
    }
    let schedule: Awaited<ReturnType<ScheduleService["inspect"]>>;
    try {
      schedule = await scheduleService.inspect(id);
    } catch (error) {
      if (error instanceof ScheduleNotFoundError || error instanceof InvalidScheduleIdError) {
        throw new PaseoToolInputError(error.message);
      }
      throw error;
    }
    if (schedule.target.type !== type) {
      throw new PaseoToolInputError(
        type === "agent" ? `Heartbeat not found: ${id}` : `Schedule not found: ${id}`,
      );
    }
    return schedule;
  }

  async function runScheduleAction<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ScheduleStateConflictError || error instanceof InvalidScheduleIdError) {
        throw new PaseoToolInputError(error.message);
      }
      throw error;
    }
  }

  async function requireCallerHeartbeat(id: string) {
    if (!callerAgentId) {
      throw new PaseoToolInputError("Heartbeat operations require an agent-scoped session");
    }
    const schedule = await requireScheduleTarget(id, "agent");
    if (schedule.target.type !== "agent" || schedule.target.agentId !== callerAgentId) {
      throw new PaseoToolInputError(`Heartbeat ${id} does not belong to caller ${callerAgentId}`);
    }
    return schedule;
  }
  const ProviderModelInputSchema = AgentProviderEnum.trim()
    .refine((value) => value.includes("/"), {
      message: "provider must be provider/model, for example codex/gpt-5.4",
    })
    .refine(
      (value) => {
        if (!value.includes("/")) {
          return true;
        }
        try {
          resolveRequiredProviderModel(value);
          return true;
        } catch {
          return false;
        }
      },
      { message: "provider must be provider/model, for example codex/gpt-5.4" },
    );
  const ProviderOrProviderModelInputSchema = AgentProviderEnum.trim()
    .min(1, "provider is required")
    .refine(
      (value) => {
        if (!value.includes("/")) {
          return true;
        }
        try {
          resolveRequiredProviderModel(value);
          return true;
        } catch {
          return false;
        }
      },
      { message: "provider must be provider or provider/model, for example codex/gpt-5.4" },
    );
  const CreateAgentSettingsInputSchema = z
    .object({
      modeId: z.string().optional().describe("Session mode to configure before the first run."),
      thinkingOptionId: z.string().optional().describe("Thinking option ID."),
      features: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Provider-specific feature values, for example { fast_mode: true } for Codex."),
      systemPrompt: z
        .string()
        .optional()
        .describe("Optional system prompt applied to the new agent."),
    })
    .strict();
  const UpdateAgentSettingsInputSchema = z
    .object({
      modeId: z.string().optional().describe("Session mode ID."),
      model: z.string().nullable().optional().describe("Model ID. Pass null to clear."),
      thinkingOptionId: z
        .string()
        .nullable()
        .optional()
        .describe("Thinking option ID. Pass null to clear."),
      features: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Provider-specific feature values, for example { fast_mode: true } for Codex."),
    })
    .strict();
  const InspectProviderSettingsInputSchema = z
    .object({
      modeId: z.string().optional().describe("Draft session mode ID."),
      model: z.string().optional().describe("Draft model ID."),
      thinkingOptionId: z.string().optional().describe("Draft thinking option ID."),
      features: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Draft provider feature values."),
    })
    .strict();
  const AgentRelationshipInputSchema = z.discriminatedUnion("kind", [
    z
      .object({ kind: z.literal("subagent") })
      .strict()
      .describe("Create a child agent under this agent's subagent track."),
    z
      .object({ kind: z.literal("detached") })
      .strict()
      .describe("Create a root agent that does not appear in this agent's subagent track."),
  ]);
  const AgentWorkspaceInputSchema = z.discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("current"),
        cwd: z.string().optional().describe("Optional runtime cwd. Defaults to the caller's cwd."),
      })
      .strict()
      .describe("Use the caller's current workspace."),
    z
      .object({
        kind: z.literal("existing"),
        workspaceId: z.string().min(1).describe("Existing workspace id to attach the agent to."),
        cwd: z
          .string()
          .optional()
          .describe("Optional runtime cwd. Defaults to the existing workspace cwd."),
      })
      .strict()
      .describe("Attach the agent to an existing workspace."),
    z
      .object({
        kind: z.literal("create"),
        source: z.discriminatedUnion("kind", [
          z
            .object({
              kind: z.literal("directory"),
              path: z
                .string()
                .optional()
                .describe("Optional directory path. Defaults to the caller's cwd."),
            })
            .strict(),
        ]),
      })
      .strict()
      .describe("Create a new workspace for the agent."),
  ]);
  const commonCreateAgentFields = {
    title: z
      .string()
      .trim()
      .min(1, "Title is required")
      .max(60, "Title must be 60 characters or fewer")
      .describe("Short descriptive title (<= 60 chars) summarizing the agent's focus."),
    provider: ProviderModelInputSchema.describe(
      "Required provider/model pair, for example codex/gpt-5.4.",
    ),
    labels: z.record(z.string(), z.string()).optional().describe("Labels to set on the agent"),
    settings: CreateAgentSettingsInputSchema.optional().describe(
      "Initial runtime settings for the new agent.",
    ),
    initialPrompt: z
      .string()
      .trim()
      .min(1, "initialPrompt is required")
      .describe("Required first task to run immediately after creation."),
    background: z
      .boolean()
      .optional()
      .describe(
        "Hide the agent from the UI. Inherits your visibility when omitted. Omit unless the user asks for a specific value.",
      ),
  };
  const legacyCreateAgentPlacementFields = {
    relationship: AgentRelationshipInputSchema.describe(
      "Whether the created agent is a subagent under you or a detached root agent.",
    ),
    workspace: AgentWorkspaceInputSchema.describe(
      "Workspace ownership/location for the created agent.",
    ),
  };
  const canonicalCreateAgentFields = {
    ...commonCreateAgentFields,
    workspaceId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Existing workspace id. Agent-scoped calls default to the caller workspace; top-level calls create a new local workspace when omitted.",
      ),
  };
  const agentToAgentInputSchema = {
    ...canonicalCreateAgentFields,
    notifyOnFinish: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "Get notified when the created agent finishes, errors, or needs permission. Set false for explicit reporting or no completion callback.",
      ),
  };
  const canonicalTopLevelInputSchema = {
    ...canonicalCreateAgentFields,
    notifyOnFinish: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Agent-scoped only: get notified when the created agent finishes, errors, or needs permission.",
      ),
  };
  const legacyAgentToAgentInputSchema = {
    ...commonCreateAgentFields,
    ...legacyCreateAgentPlacementFields,
    notifyOnFinish: agentToAgentInputSchema.notifyOnFinish,
  };
  const legacyTopLevelCreateAgentInputSchema = {
    ...commonCreateAgentFields,
    relationship: legacyCreateAgentPlacementFields.relationship.optional(),
    workspace: legacyCreateAgentPlacementFields.workspace.optional(),
    notifyOnFinish: canonicalTopLevelInputSchema.notifyOnFinish,
    cwd: z
      .string()
      .optional()
      .describe("Legacy top-level working directory. Prefer workspace.source.path."),
    mode: z.string().optional().describe("Legacy session mode ID. Prefer settings.modeId."),
    thinking: z
      .string()
      .optional()
      .describe("Legacy thinking option ID. Prefer settings.thinkingOptionId."),
    features: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Legacy feature values. Prefer settings.features."),
  };
  const createAgentInputSchema = z
    .object(scope === "agent" ? agentToAgentInputSchema : canonicalTopLevelInputSchema)
    .passthrough();
  const agentToAgentCreateAgentArgsSchema = z.object(agentToAgentInputSchema).strict();
  const legacyAgentToAgentCreateAgentArgsSchema = z.object(legacyAgentToAgentInputSchema).strict();
  const canonicalTopLevelCreateAgentArgsSchema = z.object(canonicalTopLevelInputSchema).strict();
  const legacyTopLevelCreateAgentArgsSchema = z
    .object(legacyTopLevelCreateAgentInputSchema)
    .strict();
  const commonSendAgentPromptInputSchema = {
    agentId: AGENT_ID_INPUT_SCHEMA,
    prompt: z.string(),
    sessionMode: z.string().optional().describe("Optional mode to set before running the prompt."),
    deliveryClass: AgentMessageDeliveryClassSchema.optional().describe(
      "Optional 4-class cooperative tool-boundary soft-steer policy class (0: 0s local-only control/safety, 1: 120s blocking peer / paired cross-host minimum, 2: 240-300s async completion, 3: 600s default/low-priority).",
    ),
    maxQueueWaitMs: z
      .number()
      .int()
      .nonnegative()
      .nullable()
      .optional()
      .describe(
        "Optional soft-steer age threshold in ms (null disables soft-steer promotion; overrides class default for classes 0-3, floored at 120000ms for paired cross-host peers).",
      ),
    originTransport: AgentMessageOriginTransportSchema.optional().describe(
      "Origin transport for soft-steer eligibility; non-local transports (cloud, nats, holepunch, github) never soft-steer.",
    ),
  };
  const agentToAgentSendAgentPromptInputSchema = {
    ...commonSendAgentPromptInputSchema,
    activeTurnBehavior: AgentActiveTurnBehaviorSchema.optional().describe(
      'The recipient daemon chooses the default. "steer": the message joins the running turn, or waits until the turn ends if the provider cannot steer. "queue": the message waits until the running turn ends. "interrupt": the running turn stops and a new turn starts with the message. A steer or interrupt carries earlier agent-queued messages ahead of it (never human-queued items), in order.',
    ),
    notifyOnFinish: z
      .boolean()
      .optional()
      .describe(
        "Get notified when the prompted agent finishes, errors, or needs permission. Defaults to the caller daemon setting. Set false for explicit reporting or no completion callback.",
      ),
  };
  const topLevelSendAgentPromptInputSchema = {
    ...commonSendAgentPromptInputSchema,
    origin: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe(
        'Optional non-human system/automation origin label (for example "load-watch" or "cron"). System-origin prompts default to activeTurnBehavior "queue", are never Stop-held, and drain passively on idle.',
      ),
    activeTurnBehavior: AgentActiveTurnBehaviorSchema.optional().describe(
      'Default "interrupt" (or "queue" when origin is set): the running turn stops and a new turn starts with the prompt. "steer": the prompt joins the running turn; a provider that cannot steer interrupts the turn instead. "queue": ordinary prompts wait for the running turn to end. Some provider commands can run alongside an active turn.',
    ),
    notifyOnFinish: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Agent-scoped only: get notified when the prompted agent finishes, errors, or needs permission.",
      ),
  };
  const sendAgentPromptInputSchema =
    scope === "agent" ? agentToAgentSendAgentPromptInputSchema : topLevelSendAgentPromptInputSchema;
  const inspectProviderInputSchema = {
    provider: ProviderOrProviderModelInputSchema.describe(
      "Provider ID, optionally with a model ID (for example codex or codex/gpt-5.4).",
    ),
    cwd: z
      .string()
      .optional()
      .describe("Working directory used to resolve provider feature availability."),
    settings: InspectProviderSettingsInputSchema.optional().describe(
      "Draft provider settings used to compute available features.",
    ),
  };
  type AgentToAgentCreateAgentArgs = z.infer<typeof agentToAgentCreateAgentArgsSchema>;
  type LegacyAgentToAgentCreateAgentArgs = z.infer<typeof legacyAgentToAgentCreateAgentArgsSchema>;
  type TopLevelCreateAgentArgs = z.infer<typeof canonicalTopLevelCreateAgentArgsSchema>;
  type LegacyTopLevelCreateAgentArgs = z.infer<typeof legacyTopLevelCreateAgentArgsSchema>;

  if (options.voiceOnly || options.enableVoiceTools || callerContext?.enableVoiceTools) {
    registerTool(
      "speak",
      {
        title: "Speak",
        description:
          "Speak text to the user via daemon-managed voice output. Blocks until playback completes.",
        inputSchema: {
          text: z
            .string()
            .trim()
            .min(1, "text is required")
            .max(4000, "text must be 4000 characters or fewer"),
        },
        outputSchema: {
          ok: z.boolean(),
        },
      },
      async (args, context) => {
        if (!callerAgentId) {
          throw new PaseoToolInputError("speak is only available to agent-scoped tool sessions");
        }
        const handler = resolveSpeakHandler?.(callerAgentId) ?? null;
        if (!handler) {
          throw new PaseoToolInputError(
            `No speak handler registered for your session '${callerAgentId}'`,
          );
        }
        await handler({
          text: args.text,
          callerAgentId,
          signal: context?.signal,
        });
        return {
          content: [],
          structuredContent: ensureValidJson({ ok: true }),
        };
      },
    );
  }

  if (options.voiceOnly) {
    return toCatalog();
  }

  if (options.browserToolsBroker) {
    registerBrowserTools({
      registerTool,
      broker: options.browserToolsBroker,
      callerAgentId,
      resolveCallerAgent,
    });
  }

  registerTool(
    "list_hosts",
    {
      title: "List hosts",
      description: "Discover this host and registered destination hosts for fleet tools.",
      inputSchema: {},
    },
    async () => ({
      content: [],
      structuredContent: ensureValidJson(await hostResolver.directory()),
    }),
  );

  registerTool(
    "create_workspace",
    {
      title: "Create workspace",
      description:
        "Create a workspace using an existing local checkout or a new Paseo-managed worktree.",
      inputSchema: {
        isolation: z.enum(["local", "worktree"]),
        path: z
          .string()
          .optional()
          .describe(
            "Local directory or source checkout. Defaults to your current workspace. Local isolation adopts an existing directory and never creates one.",
          ),
        projectId: z.string().optional().describe("Existing project id to own the workspace."),
        title: z.string().trim().min(1).optional(),
        background: z
          .boolean()
          .optional()
          .describe(
            "Hide the workspace from the UI. Inherits your visibility when omitted. Omit unless the user asks for a specific value.",
          ),
        mode: z
          .enum(["branch-off", "checkout-branch", "checkout-pr"])
          .optional()
          .describe("Worktree creation mode. Defaults to branch-off."),
        worktreeSlug: z.string().trim().min(1).optional(),
        branchName: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("New branch name for branch-off mode."),
        baseBranch: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            "Base ref for branch-off mode. Defaults to the repository default branch. A bare branch name resolves remote-first (origin/<name>); pass refs/heads/<name> to branch from local commits.",
          ),
        branch: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Existing branch for checkout-branch mode."),
        prNumber: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Pull request or change request number for checkout-pr mode."),
        forge: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Forge for checkout-pr mode. Defaults to the source checkout."),
        metadata: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "Optional structured metadata to attach to the workspace (top-level JSON keys; null values are omitted). Common keys include issues (array of issue URLs or refs) and body/summary/notes; any JSON-serializable custom keys are allowed.",
          ),
      },
      outputSchema: WorkspaceAutomationSummarySchema.shape,
    },
    async ({
      isolation,
      path,
      projectId,
      title,
      background,
      mode,
      worktreeSlug,
      branchName,
      baseBranch,
      branch,
      prNumber,
      forge,
      metadata,
    }) => {
      const initialMetadata =
        metadata !== undefined
          ? applyRecordPatch<JsonValue>({}, validateWorkspaceMetadataPatch(metadata))
          : undefined;
      let workspace: PersistedWorkspaceRecord;
      if (isolation === "local") {
        const cwd = resolveScopedCwd(path, { required: true });
        if (!(await isExistingDirectory(cwd))) {
          throw new PaseoToolInputError(`Directory not found: ${cwd}`);
        }
        assertOptionsAbsent(
          [
            ["mode", mode],
            ["worktreeSlug", worktreeSlug],
            ["branchName", branchName],
            ["baseBranch", baseBranch],
            ["branch", branch],
            ["prNumber", prNumber],
            ["forge", forge],
          ],
          "Worktree options require isolation worktree",
        );
        if (!options.createDirectoryWorkspace) {
          throw new Error("Workspace provisioning is not configured");
        }
        workspace = await options.createDirectoryWorkspace(cwd, title, projectId, {
          ...workspaceBackgroundIntent(background),
          ...(initialMetadata !== undefined ? { metadata: initialMetadata } : {}),
        });
      } else {
        let cwd =
          path !== undefined || !projectId ? resolveScopedCwd(path, { required: true }) : null;
        if (!cwd) {
          if (!options.projectRegistry) {
            throw new Error("Project registry is not configured");
          }
          cwd = await resolveWorktreeSourceCwd({ projectId }, options.projectRegistry);
        }
        const worktreeTarget = resolveWorkspaceWorktreeTarget({
          mode,
          worktreeSlug,
          branchName,
          baseBranch,
          branch,
          prNumber,
          forge,
        });
        const result = await createPaseoWorktreeCommand(
          {
            paseoHome: options.paseoHome,
            worktreesRoot: options.worktreesRoot,
            createPaseoWorktreeWorkflow: options.createPaseoWorktree,
          },
          {
            cwd,
            ...(projectId ? { projectId } : {}),
            ...(worktreeSlug ? { worktreeSlug } : {}),
            ...worktreeTarget,
            ...(title ? { title } : {}),
            ...(initialMetadata !== undefined ? { metadata: initialMetadata } : {}),
            ...workspaceBackgroundIntent(background),
          },
        );
        if (!result.ok) {
          throw result.cause;
        }
        workspace = result.createdWorktree.workspace;
      }

      return {
        content: [],
        structuredContent: ensureValidJson(toWorkspaceAutomationSummary(workspace)),
      };
    },
  );

  let cachedAgentDirectory: AgentDirectory | undefined;

  function getAgentDirectory(): AgentDirectory {
    if (!cachedAgentDirectory) {
      if (!options.workspaceRegistry) {
        throw new Error("Workspace registry is not configured");
      }
      const workspaceRegistry = options.workspaceRegistry;
      cachedAgentDirectory = new AgentDirectory({
        manager: agentManager,
        storage: agentStorage,
        workspaces: workspaceRegistry,
        resolveProjectPlacement: async (workspaceId) => {
          const workspace = await workspaceRegistry.get(workspaceId);
          if (!workspace) return null;
          const project = await options.projectRegistry?.get(workspace.projectId);
          if (!project) return null;
          const snapshot = options.workspaceRuntimeStore?.get(workspace.cwd);
          return {
            projectKey: project.projectId,
            projectName: resolveProjectDisplayName(project),
            workspaceName: resolveWorkspaceDisplayName(workspace),
            checkout: checkoutFromPersistedWorkspacePlacement({
              workspace,
              fallbackBranch: snapshot?.git.currentBranch ?? null,
              fallbackWorktreeRoot: snapshot?.git.repoRoot,
            }),
          };
        },
        projectLive: (agent) =>
          projectLiveAgentSnapshot({ agentManager, agentStorage, logger: childLogger }, agent),
        projectStored: (record) =>
          projectStoredAgentSnapshot({ agentManager, providerSnapshotManager }, record),
        isProviderVisible: () => true,
        isStoredProviderAvailable: (record) =>
          isStoredAgentProviderAvailable(
            record,
            new Set(providerSnapshotManager.listRegisteredProviderIds()),
          ),
      });
    }
    return cachedAgentDirectory;
  }

  function getWorkspaceDirectory(): WorkspaceDirectory {
    if (!options.workspaceRegistry) {
      throw new Error("Workspace registry is not configured");
    }
    const workspaceRegistry = options.workspaceRegistry;
    const agentDirectory = getAgentDirectory();
    return new WorkspaceDirectory({
      logger: childLogger,
      projectRegistry: options.projectRegistry ?? { list: async () => [] },
      workspaceRegistry,
      getArchivingAt: options.getArchivingAt ?? (() => null),
      listAgentPayloads: (workspaceIds) =>
        agentDirectory.list({
          workspaceIds,
          includeBackground: true,
          includeAncestors: true,
        }),
      workspaceLastUserMessageTimes: (workspaceIds) =>
        agentDirectory.workspaceLastUserMessageTimes(workspaceIds),
      listProviderSubagentActivity: async () =>
        typeof agentManager.listProviderSubagentActivity === "function"
          ? agentManager.listProviderSubagentActivity()
          : [],
      listTerminalActivityContributions: async () => {
        if (!terminalManager || typeof terminalManager.listDirectories !== "function") {
          return [];
        }
        const directories = terminalManager.listDirectories();
        const terminalsByDirectory = await Promise.all(
          directories.map((cwd) => terminalManager.getTerminals(cwd)),
        );
        return terminalsByDirectory.flat().map((session) => {
          const item: {
            cwd: string;
            workspaceId?: string;
            activity: ReturnType<typeof session.getActivity>;
          } = {
            cwd: session.cwd,
            activity: session.getActivity(),
          };
          if (session.workspaceId) {
            item.workspaceId = session.workspaceId;
          }
          return item;
        });
      },
      isProviderVisibleToClient: () => true,
      resolveWorkspaceName: (workspace, nameOptions) =>
        resolveWorkspaceDescriptorName({
          workspace,
          includeGitData: nameOptions.includeGitData,
          snapshot: options.workspaceRuntimeStore?.get(workspace.cwd),
        }),
      resolveWorkspaceBranch: (workspace) =>
        options.workspaceRuntimeStore?.get(workspace.cwd)?.git.currentBranch ??
        workspace.branch ??
        null,
      buildWorkspaceDescriptor: async ({ workspace, projectRecord, includeGitData }) => {
        const resolvedProjectRecord =
          projectRecord ?? (await options.projectRegistry?.get(workspace.projectId)) ?? null;
        return projectWorkspaceDescriptorRecord({
          workspace,
          resolvedProjectRecord,
          snapshot: options.workspaceRuntimeStore?.get(workspace.cwd),
          includeGitData,
        });
      },
    });
  }

  registerTool(
    "list_workspaces",
    {
      title: "List workspaces",
      description:
        "List active workspaces as compact summaries. Supports search query, projectId, and cwd filtering, bounded by limit (default 20, max 100).",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe(
            "Search query ranked across workspace name, title, branch, project, directory path, workspaceId, labels, and metadata.",
          ),
        projectId: z.string().min(1).optional().describe("Filter to an exact project ID."),
        cwd: z
          .string()
          .min(1)
          .optional()
          .describe("Filter to exact or descendant directory path (expands leading ~)."),
        includeBackground: z
          .boolean()
          .optional()
          .default(false)
          .describe("Include background workspaces (defaults to false)."),
        limit: z
          .number()
          .int()
          .positive()
          .max(100)
          .optional()
          .default(20)
          .describe("Maximum number of workspaces to return (default 20, max 100)."),
      },
      outputSchema: {
        workspaces: z.array(WorkspaceDiscoveryItemSchema),
        totalCount: z.number().int().nonnegative(),
        hasMore: z.boolean(),
      },
    },
    async ({ query, projectId, cwd, includeBackground = false, limit = 20 }) => {
      const result = await getWorkspaceDirectory().queryWorkspaces({
        query: query?.trim() || undefined,
        projectId: projectId?.trim() || undefined,
        cwd: cwd?.trim() || undefined,
        includeBackground,
        limit,
      });
      return {
        content: [],
        structuredContent: ensureValidJson({
          workspaces: result.workspaces.map(toWorkspaceMcpListItem),
          totalCount: result.totalCount,
          hasMore: result.hasMore,
        }),
      };
    },
  );

  registerTool(
    "inspect_workspace",
    {
      title: "Inspect workspace",
      description:
        "Inspect a single active workspace in full detail, including metadata, branches, labels, status, and timestamps. Omit workspaceId on the local host to inspect your current workspace.",
      inputSchema: {
        workspaceId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            "Workspace ID to inspect. Omit on the local host to inspect your current workspace.",
          ),
      },
      outputSchema: WorkspaceInspectPayloadSchema.shape,
    },
    async ({ workspaceId: requestedWorkspaceId }) => {
      const workspaceId = resolveWorkspaceIdForRename(requestedWorkspaceId);
      const workspace = await getWorkspaceDirectory().getWorkspace(workspaceId);
      if (!workspace) {
        throw new PaseoToolInputError(`Workspace ${workspaceId} not found`);
      }
      return {
        content: [],
        structuredContent: ensureValidJson(toWorkspaceMcpInspectPayload(workspace)),
      };
    },
  );

  registerTool(
    "archive_workspace",
    {
      title: "Archive workspace",
      description:
        "Archive a workspace. Keep worktrees with uncommitted changes unless force is true.",
      inputSchema: { workspaceId: z.string().min(1), force: z.boolean().optional() },
      outputSchema: {
        workspaceId: z.string(),
        archivedAgentIds: z.array(z.string()),
        removedDirectory: z.boolean(),
        directoryLeftBehind: z.object({ path: z.string(), reason: z.string() }).optional(),
      },
    },
    async ({ workspaceId, force }) => {
      if (!options.listActiveWorkspaces) {
        throw new Error("Active workspace lister is required to archive workspaces");
      }
      const workspace = await requireActiveWorkspaceForArchive(
        { listActiveWorkspaces: options.listActiveWorkspaces },
        workspaceId,
      );
      const result = await archiveByScope(
        archiveWorktreeDependencies(options, {
          agentManager,
          agentStorage,
          terminalManager: terminalManager ?? null,
          logger: childLogger,
        }),
        {
          requestId: "mcp:archive_workspace",
          force,
          scope: { kind: "workspace", workspaceId: workspace.workspaceId },
        },
      );
      return {
        content: [],
        structuredContent: ensureValidJson({
          workspaceId,
          archivedAgentIds: result.archivedAgentIds,
          removedDirectory: result.removedDirectory,
          ...(result.directoryLeftBehind
            ? { directoryLeftBehind: result.directoryLeftBehind }
            : {}),
        }),
      };
    },
  );

  registerTool(
    "create_agent",
    {
      title: "Create agent",
      description:
        "Create an agent. Agent-scoped creation defaults to your workspace and creates your subagent. Top-level creation without workspaceId creates a new local workspace. Requires provider/model (for example codex/gpt-5.4) and an initial prompt. For a different provider, set settings.modeId from inspect_provider; omission is accepted for targets with no modes and for unattended execution supported by the target. Do not guess; call list_providers and list_models first if uncertain.",
      inputSchema: createAgentInputSchema,
      outputSchema: {
        agentId: z.string(),
        type: AgentProviderEnum,
        status: AgentStatusEnum,
        cwd: z.string(),
        workspaceId: z.string().optional(),
        currentModeId: z.string().nullable(),
        availableModes: z.array(ProviderModeSchema),
        guidance: z.string().optional(),
      },
    },
    async (args: unknown) => {
      const resolvedArgs = await resolveCreateAgentToolArgs(args);
      const { parsedArgs } = resolvedArgs;
      const settings = parsedArgs.settings ?? {};
      const notifyOnFinish =
        resolvedArgs.kind === "agent-scoped"
          ? parsedArgs.notifyOnFinish
          : (resolvedArgs.parsedArgs.notifyOnFinish ?? false);
      const selectedProvider = resolveRequiredProviderModel(parsedArgs.provider).provider;
      const createConfig = resolveCreateAgentConfig(selectedProvider, settings.systemPrompt);
      callerPolicy.assertMutableLabels(parsedArgs.labels);
      const { snapshot, initialPromptStarted } = await createAgentCommand(
        {
          agentManager,
          agentStorage,
          finishSubscriptions: options.finishSubscriptions?.(),
          logger: childLogger,
          paseoHome: options.paseoHome,
          worktreesRoot: options.worktreesRoot,
          terminalManager,
          providerSnapshotManager,
          createPaseoWorktree: options.createPaseoWorktree,
          ...(options.ensureWorkspaceForCreate
            ? { ensureWorkspaceForCreate: options.ensureWorkspaceForCreate }
            : {}),
        },
        {
          kind: "mcp",
          provider: parsedArgs.provider,
          title: parsedArgs.title,
          initialPrompt: parsedArgs.initialPrompt,
          config: createConfig,
          cwd: resolvedArgs.cwd,
          workspaceId: resolvedArgs.workspaceId,
          thinking: settings.thinkingOptionId,
          providerOptions: settings.features,
          labels: {
            ...parsedArgs.labels,
            ...(callerAgentId && !resolvedArgs.detached && options.serverId
              ? { "paseo.parent-server-id": options.serverId }
              : {}),
          },
          mode: settings.modeId,
          promptFailure: "throw",
          notifyOnFinish,
          background: parsedArgs.background,
          detached: resolvedArgs.detached,
          callerAgentId,
          callerContext,
        },
      );

      // Return immediately for async creation.
      const currentSnapshot = agentManager.getAgent(snapshot.id) ?? snapshot;
      const guidance =
        callerAgentId && notifyOnFinish && initialPromptStarted
          ? "You will get notified when the created agent finishes, errors, or needs permission. Do not poll for status; continue with other work until the notification arrives."
          : "Creation acknowledged. Observe completion using get_agent_status/get_agent_activity or SDK/RPC subscriptions and wait APIs.";
      const response = {
        content: [],
        structuredContent: ensureValidJson({
          agentId: currentSnapshot.id,
          type: snapshot.provider,
          status: currentSnapshot.lifecycle,
          cwd: currentSnapshot.cwd,
          ...(currentSnapshot.workspaceId ? { workspaceId: currentSnapshot.workspaceId } : {}),
          currentModeId: currentSnapshot.currentModeId,
          availableModes: currentSnapshot.availableModes,
          ...(guidance ? { guidance } : {}),
        }),
      };
      return response;
    },
  );

  type ResolvedCreateAgentToolArgs =
    | {
        kind: "agent-scoped";
        parsedArgs: AgentToAgentCreateAgentArgs | LegacyAgentToAgentCreateAgentArgs;
        detached: boolean;
        cwd: string | undefined;
        workspaceId: string | undefined;
      }
    | {
        kind: "top-level";
        parsedArgs: TopLevelCreateAgentArgs | LegacyTopLevelCreateAgentArgs;
        detached: boolean;
        cwd: string | undefined;
        workspaceId: string | undefined;
      };

  async function resolveCreateAgentToolArgs(args: unknown): Promise<ResolvedCreateAgentToolArgs> {
    const placement = args as {
      worktreeName?: unknown;
      branchName?: unknown;
      baseBranch?: unknown;
      refName?: unknown;
      githubPrNumber?: unknown;
      workspace?: { source?: { kind?: unknown } };
    };
    if (
      placement &&
      (placement.workspace?.source?.kind === "worktree" ||
        [
          placement.worktreeName,
          placement.branchName,
          placement.baseBranch,
          placement.refName,
          placement.githubPrNumber,
        ].some((value) => value !== undefined))
    ) {
      throw new PaseoToolInputError(
        "Agent worktree placement was removed. Use create_workspace first, then create_agent with workspaceId.",
      );
    }
    if (callerAgentId) {
      if (hasLegacyCreateAgentPlacement(args)) {
        // COMPAT(nestedCreateAgentPlacement): accept the old relationship/workspace shape without
        // advertising it to models. Added in v0.2.0; remove after 2027-01-17.
        const parsed = parseToolArguments(legacyAgentToAgentCreateAgentArgsSchema, args);
        const { cwd, workspaceId } = await resolveCreateAgentWorkspace(parsed.workspace, {
          prompt: parsed.initialPrompt,
        });
        return {
          kind: "agent-scoped",
          parsedArgs: parsed,
          detached: parsed.relationship.kind === "detached",
          cwd,
          workspaceId,
        };
      }
      const parsed = parseToolArguments(agentToAgentCreateAgentArgsSchema, args);
      const { cwd, workspaceId } = await resolveCanonicalCreateAgentWorkspace(parsed.workspaceId, {
        prompt: parsed.initialPrompt,
      });
      return {
        kind: "agent-scoped",
        parsedArgs: parsed,
        detached: false,
        cwd,
        workspaceId,
      };
    }
    if (hasLegacyCreateAgentPlacement(args)) {
      // COMPAT(nestedCreateAgentPlacement): see the agent-scoped branch above.
      const parsedArgs = normalizeTopLevelCreateAgentArgs(
        parseToolArguments(legacyTopLevelCreateAgentArgsSchema, args),
      );
      if (parsedArgs.relationship?.kind === "subagent") {
        throw new PaseoToolInputError(
          "relationship subagent requires an agent-scoped tool session",
        );
      }
      if (!parsedArgs.workspace) {
        throw new PaseoToolInputError("Legacy create_agent placement could not be resolved");
      }
      const { cwd, workspaceId } = await resolveCreateAgentWorkspace(parsedArgs.workspace, {
        prompt: parsedArgs.initialPrompt,
      });
      return {
        kind: "top-level",
        parsedArgs,
        detached: true,
        cwd,
        workspaceId,
      };
    }
    const parsedArgs = parseToolArguments(canonicalTopLevelCreateAgentArgsSchema, args);
    const { cwd, workspaceId } = await resolveCanonicalCreateAgentWorkspace(
      parsedArgs.workspaceId,
      { prompt: parsedArgs.initialPrompt },
    );
    return {
      kind: "top-level",
      parsedArgs,
      detached: false,
      cwd,
      workspaceId,
    };
  }

  function hasLegacyCreateAgentPlacement(args: unknown): boolean {
    if (!args || typeof args !== "object") {
      return false;
    }
    const input = args as Record<string, unknown>;
    return [
      "relationship",
      "workspace",
      "cwd",
      "worktreeName",
      "branchName",
      "baseBranch",
      "refName",
      "githubPrNumber",
    ].some((key) => input[key] !== undefined);
  }

  async function resolveCanonicalCreateAgentWorkspace(
    workspaceId?: string,
    firstAgentContext?: FirstAgentContext,
  ): Promise<{
    cwd: string | undefined;
    workspaceId: string;
  }> {
    if (workspaceId) {
      const resolved = await resolveCreateAgentWorkspace(
        { kind: "existing", workspaceId },
        undefined,
      );
      return { cwd: resolved.cwd, workspaceId };
    }
    if (!callerAgentId) {
      if (!options.ensureWorkspaceForCreate) {
        throw new Error("Workspace creation is not configured");
      }
      const cwd = process.cwd();
      return {
        cwd,
        workspaceId: await options.ensureWorkspaceForCreate(
          cwd,
          firstAgentContext,
          workspaceBackgroundIntent(undefined),
        ),
      };
    }
    const caller = resolveCallerAgent();
    if (!caller?.workspaceId) {
      throw new PaseoToolInputError(`Caller agent ${callerAgentId} has no current workspace`);
    }
    return { cwd: undefined, workspaceId: caller.workspaceId };
  }

  function normalizeTopLevelCreateAgentArgs(
    args: LegacyTopLevelCreateAgentArgs,
  ): LegacyTopLevelCreateAgentArgs {
    const { cwd, mode, thinking, features, ...canonicalCandidate } = args;
    const settings = {
      ...canonicalCandidate.settings,
      ...(mode ? { modeId: mode } : {}),
      ...(thinking ? { thinkingOptionId: thinking } : {}),
      ...(features ? { features } : {}),
    };

    if (canonicalCandidate.relationship && canonicalCandidate.workspace) {
      return parseToolArguments(legacyTopLevelCreateAgentArgsSchema, {
        ...canonicalCandidate,
        ...(Object.keys(settings).length > 0 ? { settings } : {}),
      });
    }

    if (canonicalCandidate.relationship || canonicalCandidate.workspace) {
      throw new PaseoToolInputError("relationship and workspace must be provided together");
    }

    if (!cwd?.trim()) {
      throw new PaseoToolInputError("cwd is required for legacy top-level create_agent calls");
    }

    const workspace = {
      kind: "create" as const,
      source: { kind: "directory" as const, path: cwd },
    };

    return parseToolArguments(legacyTopLevelCreateAgentArgsSchema, {
      ...canonicalCandidate,
      relationship: { kind: "detached" },
      workspace,
      ...(Object.keys(settings).length > 0 ? { settings } : {}),
    });
  }

  async function resolveCreateAgentWorkspace(
    workspace:
      | LegacyAgentToAgentCreateAgentArgs["workspace"]
      | NonNullable<LegacyTopLevelCreateAgentArgs["workspace"]>,
    firstAgentContext: FirstAgentContext | undefined,
  ): Promise<{
    cwd: string | undefined;
    workspaceId: string | undefined;
  }> {
    if (workspace.kind === "current") {
      if (!callerAgentId) {
        throw new PaseoToolInputError("workspace current requires an agent-scoped tool session");
      }
      const callerAgent = resolveCallerAgent();
      if (!callerAgent?.workspaceId) {
        throw new PaseoToolInputError(`Caller agent ${callerAgentId} has no current workspace`);
      }
      return {
        cwd: resolveScopedCwd(workspace.cwd),
        workspaceId: callerAgent.workspaceId,
      };
    }

    if (workspace.kind === "existing") {
      if (!options.listActiveWorkspaces) {
        throw new Error("Workspace lookup is not configured");
      }
      const existingWorkspace = (await options.listActiveWorkspaces()).find(
        (candidate) => candidate.workspaceId === workspace.workspaceId,
      );
      if (!existingWorkspace) {
        throw new PaseoToolInputError(`Workspace ${workspace.workspaceId} not found`);
      }
      const cwd = workspace.cwd
        ? resolveScopedCwd(workspace.cwd, { required: true })
        : existingWorkspace.cwd;
      const lockedCwd = callerContext?.lockedCwd?.trim();
      if (lockedCwd && !isSameOrDescendantPath(expandUserPath(lockedCwd), cwd)) {
        throw new PaseoToolInputError(
          `Workspace ${workspace.workspaceId} is outside the allowed cwd`,
        );
      }
      return {
        cwd,
        workspaceId: workspace.workspaceId,
      };
    }

    if (workspace.source.kind === "directory") {
      const cwd = resolveScopedCwd(workspace.source.path, { required: true });
      if (!options.ensureWorkspaceForCreate) {
        throw new Error("Workspace creation is not configured");
      }
      return {
        cwd,
        workspaceId: await options.ensureWorkspaceForCreate(
          cwd,
          firstAgentContext,
          workspaceBackgroundIntent(undefined),
        ),
      };
    }

    throw new PaseoToolInputError(
      "Use create_workspace first, then create_agent with workspaceId.",
    );
  }

  const PROMPTED_AGENT_NOTIFICATION_GUIDANCE =
    "You will get notified when the prompted agent finishes, errors, or needs permission. Do not poll for status; continue with other work until the notification arrives.";

  async function assertPeerPromptRecipient(agentId: string): Promise<void> {
    const storedRecipient = await agentStorage.get(agentId);
    if (!agentManager.getAgent(agentId) && !storedRecipient) {
      throw new PaseoToolInputError(`Agent ${agentId} not found`);
    }
    if (storedRecipient?.archivedAt) {
      throw new PaseoToolInputError(`Agent ${agentId} is archived`);
    }
  }

  function resolveSystemOrigin(input: Record<string, unknown>): string | undefined {
    if (callerAgentId) return undefined;
    const rawOrigin =
      "origin" in input && typeof input.origin === "string" ? input.origin : undefined;
    if (rawOrigin === undefined) return undefined;
    const normalized = normalizeSystemOrigin(rawOrigin);
    if (normalized === null) {
      throw new PaseoToolInputError(
        "origin must be a non-empty label of at most 128 characters without control characters",
      );
    }
    return normalized;
  }

  function resolvePromptSource(systemOrigin: string | undefined) {
    if (callerAgentId) {
      return {
        kind: "agent-message" as const,
        agentId: callerAgentId,
        title: resolveCallerAgent()?.config.title ?? undefined,
      };
    }
    if (systemOrigin) {
      return { kind: "system" as const, label: systemOrigin };
    }
    return undefined;
  }

  function resolveQueuedBehavior(
    activeTurnBehavior: "queue" | "steer" | "interrupt" | undefined,
    systemOrigin: string | undefined,
  ) {
    if (activeTurnBehavior) return activeTurnBehavior;
    return systemOrigin ? ("queue" as const) : defaultPromptBehavior();
  }

  function shouldQueuePrompt(input: {
    callerAgentId: string | undefined;
    systemOrigin: string | undefined;
    activeTurnBehavior: string | undefined;
    deliveryClass: number | undefined;
    maxQueueWaitMs: number | null | undefined;
    originTransport: string | undefined;
  }): boolean {
    return (
      Boolean(input.callerAgentId) ||
      Boolean(input.systemOrigin) ||
      input.activeTurnBehavior === "queue" ||
      input.deliveryClass !== undefined ||
      input.maxQueueWaitMs !== undefined ||
      input.originTransport !== undefined
    );
  }

  registerTool(
    "send_agent_prompt",
    {
      title: "Send agent prompt",
      description:
        scope === "agent"
          ? "Send a message to another agent. The response returns at once. Its guidance says whether the message steers the running turn, waits for it to end, or interrupts it, and how to deliver a waiting message now. The recipient daemon chooses the default activeTurnBehavior. Use queue to wait for turn end. The recipient reads your messages in the order you sent them. A steer the recipient has not read is lost if its turn stops or is interrupted, along with the agent-queued messages it carried. When enabled, completion reports include the target’s last response. Paseo supplies caller identity."
          : "Send a prompt to an agent. With activeTurnBehavior queue, ordinary prompts wait for a running turn to end. Some provider commands can run alongside an active turn. The default is interrupt.",
      inputSchema: sendAgentPromptInputSchema,
      outputSchema: {
        success: z.boolean(),
        disposition: z.enum(["turn_started", "out_of_band", "steered"]).optional(),
        deliveryStatus: z.literal("queued").optional(),
        messageId: z.string().optional(),
        activeTurnBehavior: AgentActiveTurnBehaviorSchema.optional(),
        status: AgentStatusEnum,
        guidance: z.string().optional(),
      },
    },
    async (input) => {
      const {
        agentId: requestedAgentId,
        prompt,
        sessionMode,
        deliveryClass,
        maxQueueWaitMs,
        originTransport,
        notifyOnFinish,
        activeTurnBehavior,
      } = input;
      const agentId = await resolveToolAgentId(requestedAgentId);
      const systemOrigin = resolveSystemOrigin(input);
      const useQueue = shouldQueuePrompt({
        callerAgentId,
        systemOrigin,
        activeTurnBehavior,
        deliveryClass,
        maxQueueWaitMs,
        originTransport,
      });
      if (useQueue) await assertPeerPromptRecipient(agentId);
      if (sessionMode !== undefined) {
        await callerPolicy.assertSelfWithinCeiling({ agentId, modeId: sessionMode });
      }
      const notifying = Boolean(callerAgentId && notifyWhenPromptedAgentFinishes(notifyOnFinish));
      // Named before it is queued, so the subscription can follow this message across restarts.
      const messageId = callerAgentId ? randomUUID() : undefined;
      const notification =
        notifying && callerAgentId
          ? await (() => {
              if (!options.finishSubscriptions)
                throw new Error("Finish subscriptions are not configured");
              return options
                .finishSubscriptions()
                .register({ childAgentId: agentId, callerAgentId, messageId }, true);
            })()
          : undefined;
      function confirmDispatch(_disposition: PromptDispatchDisposition): void {
        notification?.accept();
      }
      function rejectNotification(): void {
        void notification
          ?.reject()
          .catch((error) =>
            childLogger.error(
              { err: error, agentId },
              "Failed to remove rejected finish subscription",
            ),
          );
      }
      function formatQueuedResponse(receipt: AgentMessageReceipt) {
        void receipt.dispatched.catch(() => {
          rejectNotification();
        });
        const guidance =
          !callerAgentId && !systemOrigin && activeTurnBehavior === "queue"
            ? TOP_LEVEL_QUEUED_PROMPT_GUIDANCE
            : receipt.guidance;
        return {
          content: [],
          structuredContent: {
            success: true,
            deliveryStatus: receipt.status,
            messageId: receipt.messageId,
            activeTurnBehavior: receipt.activeTurnBehavior,
            status: agentManager.getAgent(agentId)?.lifecycle ?? "idle",
            guidance: notifying ? `${guidance} ${PROMPTED_AGENT_NOTIFICATION_GUIDANCE}` : guidance,
          },
        };
      }

      if (useQueue) {
        const receipt = await agentMessages()
          .enqueue({
            recipientId: agentId,
            messageId,
            text: prompt,
            source: resolvePromptSource(systemOrigin),
            sessionMode,
            deliveryClass,
            maxQueueWaitMs,
            originTransport,
            activeTurnBehavior: resolveQueuedBehavior(activeTurnBehavior, systemOrigin),
            onDispatch: confirmDispatch,
            unarchive: false,
          })
          .catch((error) => {
            rejectNotification();
            throw error;
          });
        if (systemOrigin) {
          childLogger.info(
            {
              agentId,
              messageId: receipt.messageId,
              sourceOrigin: systemOrigin,
              activeTurnBehavior: receipt.activeTurnBehavior,
            },
            "agent.mcp.send_agent_prompt.system_origin",
          );
        }
        return formatQueuedResponse(receipt);
      }

      const dispatch = await sendPromptToAgent({
        agentMessages: agentMessages(),
        agentManager,
        agentStorage,
        agentId,
        prompt,
        source: undefined,
        sessionMode,
        activeTurnBehavior,
        onDispatch: confirmDispatch,
        logger: childLogger,
      }).catch((error) => {
        rejectNotification();
        if (error instanceof AgentNotFoundError) {
          throw new PaseoToolInputError(error.message);
        }
        throw error;
      });

      // Return once the provider has accepted the turn, so the status reports it running.
      if (dispatch.disposition === "queued") {
        return formatQueuedResponse(dispatch.receipt);
      }
      const { disposition } = dispatch;
      if (dispatch.disposition === "turn_started") {
        await waitForAgentRunStartWithTimeout(agentManager, agentId, dispatch.started).catch(
          (error) => {
            rejectNotification();
            throw error;
          },
        );
      }
      const currentSnapshot = agentManager.getAgent(agentId);

      const responseData = {
        success: true,
        disposition,
        status: currentSnapshot?.lifecycle ?? "idle",
        guidance: notifying
          ? PROMPTED_AGENT_NOTIFICATION_GUIDANCE
          : "Dispatch acknowledged. Observe completion using get_agent_status/get_agent_activity or SDK/RPC subscriptions and wait APIs.",
      };
      const validJson = ensureValidJson(responseData);

      const response = {
        content: [],
        structuredContent: validJson,
      };
      return response;
    },
  );

  // Match the WebSocket snapshot: idle agents can still own background work.
  function projectLiveAgent(agent: ManagedAgent) {
    return projectLiveAgentSnapshot({ agentManager, agentStorage, logger: childLogger }, agent);
  }

  function projectStoredAgent(record: StoredAgentRecord) {
    return projectStoredAgentSnapshot({ agentManager, providerSnapshotManager }, record);
  }

  function statusSnapshotForCaller(snapshot: AgentSnapshotPayload): AgentSnapshotPayload {
    if (!callerAgentId) return snapshot;
    return {
      ...snapshot,
      pendingPermissions: snapshot.pendingPermissions.filter(
        (request) => !isOperatorQuestionPermission(request),
      ),
    };
  }

  function statusResponseForCaller(response: PaseoToolResult): PaseoToolResult {
    if (!callerAgentId || response.isError) return response;
    const payload = z
      .object({ snapshot: z.object({ pendingPermissions: z.array(z.unknown()) }).passthrough() })
      .passthrough()
      .parse(response.structuredContent);
    const pendingPermissions = payload.snapshot.pendingPermissions.filter((request) => {
      const parsed = StatusPermissionClassificationSchema.safeParse(request);
      return (
        parsed.success &&
        !isOperatorQuestionPermission({
          id: parsed.data.id,
          kind: parsed.data.kind,
          name: parsed.data.name,
          title: parsed.data.title ?? undefined,
          metadata: parsed.data.metadata ?? undefined,
        })
      );
    });
    return {
      ...response,
      structuredContent: ensureValidJson({
        ...payload,
        snapshot: { ...payload.snapshot, pendingPermissions },
      }),
    };
  }

  registerTool(
    "get_agent_status",
    {
      title: "Get agent status",
      description:
        "Return the latest snapshot for an agent, including lifecycle state, capabilities, and pending permissions.",
      inputSchema: {
        agentId: AGENT_ID_INPUT_SCHEMA,
      },
      outputSchema: {
        status: AgentStatusEnum,
        snapshot: AgentSnapshotPayloadSchema,
      },
    },
    async ({ agentId: requestedAgentId }) => {
      const agentId = await resolveToolAgentId(requestedAgentId);
      const snapshot = agentManager.getAgent(agentId);
      if (snapshot) {
        const structuredSnapshot = await projectLiveAgent(snapshot);
        return {
          content: [],
          structuredContent: ensureValidJson({
            status: snapshot.lifecycle,
            snapshot: statusSnapshotForCaller(structuredSnapshot),
          }),
        };
      }

      const record = await agentStorage.get(agentId);
      if (!record || record.internal) {
        throw new PaseoToolInputError(`Agent ${agentId} not found`);
      }

      const structuredSnapshot = projectStoredAgent(record);
      return {
        content: [],
        structuredContent: ensureValidJson({
          status: structuredSnapshot.status,
          snapshot: statusSnapshotForCaller(structuredSnapshot),
        }),
      };
    },
  );

  registerTool(
    "get_agent_queue",
    {
      title: "Get agent queue",
      description:
        "Return an agent's queued messages and cooperative soft-steer readiness summary without spawning external processes.",
      inputSchema: {
        agentId: AGENT_ID_INPUT_SCHEMA,
      },
      outputSchema: {
        agentId: z.string(),
        held: z.boolean(),
        readiness: AgentQueueReadinessSchema,
        items: z.array(QueuedAgentMessagePayloadSchema),
      },
    },
    async ({ agentId: requestedAgentId }) => {
      const agentId = await resolveToolAgentId(requestedAgentId);
      const live = agentManager.getAgent(agentId);
      const record = live ? null : await agentStorage.get(agentId);
      if ((!live && !record) || live?.internal || record?.internal) {
        throw new PaseoToolInputError(`Agent ${agentId} not found`);
      }
      const { held, items } = await agentMessages().list(agentId);
      const liveLabels = agentManager.getAgentLabels?.(agentId);
      const fallbackLabels = liveLabels ? undefined : record?.labels;
      const readiness = agentManager.getQueueReadiness(agentId, fallbackLabels);
      return {
        content: [],
        structuredContent: ensureValidJson({
          agentId,
          held,
          readiness,
          items: items.map(toQueuedAgentMessagePayload),
        }),
      };
    },
  );

  registerTool(
    "list_agents",
    {
      title: "List agents",
      description:
        "List recent agents as compact summaries across the host. Supports search query, workspaceId, cwd, statuses, and labels filtering, bounded by limit (default 20, max 100).",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe(
            "Search query ranked across title, ID, directory path, workspace name, branch, project name, and provider/model.",
          ),
        workspaceId: z.string().min(1).optional().describe("Filter to an exact workspace ID."),
        cwd: z
          .string()
          .min(1)
          .optional()
          .describe("Filter to exact or descendant directory path (expands leading ~)."),
        statuses: z.array(AgentStatusEnum).optional().describe("Filter by agent lifecycle status."),
        labels: z
          .record(z.string(), z.string())
          .optional()
          .describe("Filter by exact label key=value pairs."),
        includeArchived: z
          .boolean()
          .optional()
          .default(false)
          .describe("Include archived agents (defaults to false)."),
        includeBackground: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "Include background agents and agents in background workspaces (defaults to false).",
          ),
        limit: z
          .number()
          .int()
          .positive()
          .max(100)
          .optional()
          .default(20)
          .describe("Maximum number of agents to return (default 20, max 100)."),
      },
      outputSchema: {
        agents: z.array(AgentDiscoveryItemSchema),
        totalCount: z.number().int().nonnegative(),
        hasMore: z.boolean(),
      },
    },
    async ({
      query,
      workspaceId,
      cwd,
      statuses,
      labels,
      includeArchived = false,
      includeBackground = false,
      limit = 20,
    }) => {
      const result = await getAgentDirectory().queryAgents({
        query: query?.trim() || undefined,
        order: "attention",
        workspaceId: workspaceId?.trim() || undefined,
        cwd: cwd?.trim() || undefined,
        statuses,
        labels,
        includeArchived,
        includeBackground,
        limit,
      });

      return {
        content: [],
        structuredContent: ensureValidJson({
          agents: result.entries.map((entry) => toAgentMcpListItem(entry.agent)),
          totalCount: result.totalCount,
          hasMore: result.hasMore,
        }),
      };
    },
  );

  registerTool(
    "cancel_agent",
    {
      title: "Cancel agent run",
      description: "Abort the agent's current run but keep the agent alive for future tasks.",
      inputSchema: {
        agentId: AGENT_ID_INPUT_SCHEMA,
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ agentId: requestedAgentId }) => {
      const agentId = await resolveToolAgentId(requestedAgentId);
      const { cancelled } = await cancelAgentRunCommand(
        { agentManager, logger: childLogger },
        agentId,
      );
      return {
        content: [],
        structuredContent: ensureValidJson({ success: cancelled }),
      };
    },
  );

  registerTool(
    "archive_agent",
    {
      title: "Archive agent",
      description:
        "Archive an agent (soft-delete). The agent is interrupted if running and removed from the active list.",
      inputSchema: {
        agentId: AGENT_ID_INPUT_SCHEMA,
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ agentId: requestedAgentId }) => {
      const agentId = await resolveToolAgentId(requestedAgentId);
      await archiveAgentCommand(
        {
          agentManager,
          agentStorage,
          logger: childLogger,
        },
        agentId,
      );
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "kill_agent",
    {
      title: "Kill agent",
      description: "Terminate an agent session permanently.",
      inputSchema: {
        agentId: AGENT_ID_INPUT_SCHEMA,
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ agentId: requestedAgentId }) => {
      const agentId = await resolveToolAgentId(requestedAgentId);
      await closeAgentCommand({ agentManager }, agentId);
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "update_agent",
    {
      title: "Update agent",
      description: "Update an agent name, labels, and/or runtime settings.",
      inputSchema: {
        agentId: AGENT_ID_INPUT_SCHEMA,
        name: z.string().optional(),
        labels: z.record(z.string(), z.string()).optional().describe("Labels to set on the agent"),
        settings: UpdateAgentSettingsInputSchema.optional().describe(
          "Runtime settings to apply to the agent.",
        ),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ agentId: requestedAgentId, name, labels, settings }) => {
      const agentId = await resolveToolAgentId(requestedAgentId);
      callerPolicy.assertMutableLabels(labels);
      await callerPolicy.assertSelfWithinCeiling({
        agentId,
        modeId: settings?.modeId,
        featurePatch: settings?.features,
      });
      const update = async (ops: AgentUpdateOperations) => {
        // Check the title lock before applying settings in the same lifecycle mutation.
        if (name?.trim() && settings) await ops.assertTitleWritable();
        if (settings?.modeId !== undefined) await ops.setAgentMode(settings.modeId);
        if (settings?.model !== undefined) await ops.setAgentModel(settings.model);
        if (settings?.thinkingOptionId !== undefined) {
          await ops.setAgentThinkingOption(settings.thinkingOptionId);
        }
        if (settings?.features) await ops.setAgentOptions(settings.features);
        await updateAgentCommand(
          {
            agentManager: {
              updateAgentMetadata: (_id, updates) => ops.updateAgentMetadata(updates),
            },
          },
          { agentId, name, labels },
        );
      };
      if (typeof agentManager.withAgentUpdate === "function") {
        // A setting applies to a provider session, so a stored agent that is not loaded loads first.
        const changesSettings = changesAgentSettings(settings);
        // Refuse a locked title on the stored record first, so it does not wake a closed agent.
        if (name?.trim() && changesSettings) await agentManager.assertTitleWritable(agentId);
        await agentManager.withAgentUpdate(agentId, update, { loadForSettings: changesSettings });
      } else {
        await update({
          assertTitleWritable: () => agentManager.assertTitleWritable(agentId),
          setAgentMode: (value) => agentManager.setAgentMode(agentId, value),
          setAgentModel: (value) => agentManager.setAgentModel(agentId, value),
          setAgentThinkingOption: (value) => agentManager.setAgentThinkingOption(agentId, value),
          setAgentOptions: (value) => agentManager.setAgentOptions(agentId, value),
          updateAgentMetadata: (value) => agentManager.updateAgentMetadata(agentId, value),
        });
      }

      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "rename_workspace",
    {
      title: "Rename workspace",
      description:
        "Rename a workspace by setting its user-visible title. Omit workspaceId to rename your current workspace.",
      inputSchema: {
        workspaceId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Workspace id to rename. Omit to rename your current workspace."),
        title: z
          .string()
          .trim()
          .min(1, "title is required")
          .describe("New user-visible workspace title."),
      },
      outputSchema: {
        success: z.boolean(),
        workspaceId: z.string(),
        title: z.string(),
      },
    },
    async ({ workspaceId: requestedWorkspaceId, title }) => {
      if (!options.workspaceRegistry) {
        throw new Error("Workspace registry is required to rename workspaces");
      }
      if (!options.emitWorkspaceUpdatesForWorkspaceIds) {
        throw new Error("Workspace update emitter is required to rename workspaces");
      }

      const workspaceId = resolveWorkspaceIdForRename(requestedWorkspaceId);
      const renamed = await options.workspaceRegistry.update(workspaceId, (existing) => {
        if (existing.archivedAt) {
          throw new PaseoToolInputError(`Workspace ${workspaceId} is archived`);
        }
        const updatedAt = new Date().toISOString();
        const fields = resolveTitleChange(existing, title, { source: "automation" }, updatedAt);
        return { ...withTitleFields(existing, fields), updatedAt };
      });
      if (!renamed) {
        throw new PaseoToolInputError(`Workspace ${workspaceId} not found`);
      }
      await options.emitWorkspaceUpdatesForWorkspaceIds([workspaceId]);

      return {
        content: [],
        structuredContent: ensureValidJson({
          success: true,
          workspaceId,
          title,
        }),
      };
    },
  );

  registerTool(
    "update_workspace",
    {
      title: "Update workspace",
      description:
        "Update a workspace's title and/or structured metadata. Omit workspaceId to update your current workspace. Metadata is a top-level patch where keys replace their values and null removes a key. Common keys include issues (array of issue URLs or refs) and body/summary/notes; any JSON-serializable custom keys are allowed.",
      inputSchema: {
        workspaceId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Workspace id to update. Omit to update your current workspace."),
        title: z
          .string()
          .trim()
          .min(1, "title cannot be empty")
          .nullable()
          .optional()
          .describe(
            "New user-visible workspace title. Pass null to clear and revert to the derived name.",
          ),
        metadata: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "Structured metadata patch (top-level keys replace; null removes a key). Common keys include issues (array of issue URLs or refs) and body/summary/notes; any JSON-serializable custom keys are allowed.",
          ),
      },
      outputSchema: WorkspaceAutomationSummarySchema.shape,
    },
    async ({ workspaceId: requestedWorkspaceId, title, metadata }) => {
      if (title === undefined && metadata === undefined) {
        throw new PaseoToolInputError("Specify at least one field to update: title or metadata");
      }
      if (!options.workspaceRegistry) {
        throw new Error("Workspace registry is required to update workspaces");
      }
      if (!options.emitWorkspaceUpdatesForWorkspaceIds) {
        throw new Error("Workspace update emitter is required to update workspaces");
      }

      const validatedPatch =
        metadata !== undefined ? validateWorkspaceMetadataPatch(metadata) : undefined;
      const workspaceId = resolveWorkspaceIdForRename(requestedWorkspaceId);
      const updated = await options.workspaceRegistry.update(workspaceId, (existing) => {
        if (existing.archivedAt) {
          throw new PaseoToolInputError(`Workspace ${workspaceId} is archived`);
        }
        const updatedAt = new Date().toISOString();
        const titled =
          title !== undefined
            ? withTitleFields(
                existing,
                resolveTitleChange(existing, title, { source: "automation" }, updatedAt),
              )
            : existing;
        return {
          ...titled,
          ...(validatedPatch !== undefined
            ? { metadata: applyRecordPatch<JsonValue>(existing.metadata, validatedPatch) }
            : {}),
          updatedAt,
        };
      });
      if (!updated) {
        throw new PaseoToolInputError(`Workspace ${workspaceId} not found`);
      }
      await options.emitWorkspaceUpdatesForWorkspaceIds([workspaceId]);

      return {
        content: [],
        structuredContent: ensureValidJson(toWorkspaceAutomationSummary(updated)),
      };
    },
  );

  registerTool(
    "list_workspace_scripts",
    {
      title: "List workspace scripts",
      description:
        "List configured workspace scripts and their lifecycle, service port, active tunnel, health, and terminal ID.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace ID whose configured scripts to list."),
      },
      outputSchema: {
        scripts: z.array(WorkspaceScriptPayloadSchema),
      },
    },
    async ({ workspaceId }) => {
      if (!workspaceScripts) {
        throw new Error("Workspace script management is not configured");
      }
      return {
        content: [],
        structuredContent: ensureValidJson({ scripts: await workspaceScripts.list(workspaceId) }),
      };
    },
  );

  registerTool(
    "start_workspace_script",
    {
      title: "Start workspace script",
      description:
        "Start one configured workspace script through Paseo's managed workspace-script launcher.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace ID containing the configured script."),
        scriptName: z.string().min(1).describe("Configured paseo.json script name to start."),
      },
      outputSchema: {
        script: WorkspaceScriptPayloadSchema,
      },
    },
    async ({ workspaceId, scriptName }) => {
      if (!workspaceScripts) {
        throw new Error("Workspace script management is not configured");
      }
      return {
        content: [],
        structuredContent: ensureValidJson({
          script: await workspaceScripts.launch({ workspaceId, scriptName }),
        }),
      };
    },
  );

  registerTool(
    "stop_workspace_script",
    {
      title: "Stop workspace script",
      description: "Stop a running workspace script through its supervised terminal lifecycle.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace ID containing the running script."),
        scriptName: z.string().min(1).describe("Configured paseo.json script name to stop."),
      },
      outputSchema: {
        script: WorkspaceScriptPayloadSchema,
      },
    },
    async ({ workspaceId, scriptName }) => {
      if (!workspaceScripts) {
        throw new Error("Workspace script management is not configured");
      }
      return {
        content: [],
        structuredContent: ensureValidJson({
          script: await workspaceScripts.stop({ workspaceId, scriptName }),
        }),
      };
    },
  );

  registerTool(
    "list_terminals",
    {
      title: "List terminals",
      description: "List terminals for a working directory or across all working directories.",
      inputSchema: {
        cwd: z
          .string()
          .optional()
          .describe("Optional working directory. Defaults to your current working directory."),
        all: z.boolean().optional().describe("List terminals across all working directories."),
      },
      outputSchema: {
        terminals: z.array(TerminalSummarySchema),
      },
    },
    async ({ cwd, all }) => {
      if (!terminalManager) {
        throw new Error("Terminal manager is not configured");
      }

      const terminals = all
        ? (
            await Promise.all(
              terminalManager.listDirectories().map(async (directory) =>
                (await terminalManager.getTerminals(directory)).map((terminal) => ({
                  id: terminal.id,
                  name: terminal.name,
                  cwd: terminal.cwd,
                })),
              ),
            )
          ).flat()
        : (await terminalManager.getTerminals(resolveScopedCwd(cwd, { required: true }))).map(
            (terminal) => ({
              id: terminal.id,
              name: terminal.name,
              cwd: terminal.cwd,
            }),
          );

      return {
        content: [],
        structuredContent: ensureValidJson({ terminals }),
      };
    },
  );

  registerTool(
    "create_terminal",
    {
      title: "Create terminal",
      description: "Create a terminal session for a working directory.",
      inputSchema: {
        cwd: z
          .string()
          .optional()
          .describe("Optional working directory. Defaults to your current working directory."),
        name: z.string().optional().describe("Optional terminal name."),
      },
      outputSchema: TerminalSummarySchema.shape,
    },
    async ({ cwd, name }) => {
      if (!terminalManager) {
        throw new Error("Terminal manager is not configured");
      }

      const resolvedCwd = resolveScopedCwd(cwd, { required: true });
      const workspaceId = await resolveTerminalWorkspaceId(resolvedCwd);

      const terminal = await terminalManager.createTerminal({
        origin: { source: "agent" },
        cwd: resolvedCwd,
        workspaceId,
        ...(name?.trim() ? { name: name.trim() } : {}),
      });

      return {
        content: [],
        structuredContent: ensureValidJson({
          id: terminal.id,
          name: terminal.name,
          cwd: terminal.cwd,
        }),
      };
    },
  );

  registerTool(
    "kill_terminal",
    {
      title: "Kill terminal",
      description: "Kill an existing terminal session.",
      inputSchema: {
        terminalId: z.string(),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ terminalId }) => {
      if (!terminalManager) {
        throw new Error("Terminal manager is not configured");
      }

      const terminal = terminalManager.getTerminal(terminalId);
      if (!terminal) {
        throw new PaseoToolInputError(`Terminal ${terminalId} not found`);
      }

      terminal.kill();

      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "capture_terminal",
    {
      title: "Capture terminal",
      description: "Capture plain-text terminal output lines from a terminal session.",
      inputSchema: {
        terminalId: z.string(),
        start: z.number().optional(),
        end: z.number().optional(),
        scrollback: z.boolean().optional(),
        stripAnsi: z.boolean().optional().default(true),
      },
      outputSchema: {
        terminalId: z.string(),
        lines: z.array(z.string()),
        totalLines: z.number().int().nonnegative(),
      },
    },
    async ({ terminalId, start, end, scrollback, stripAnsi = true }) => {
      if (!terminalManager) {
        throw new Error("Terminal manager is not configured");
      }

      if (!terminalManager.getTerminal(terminalId)) {
        throw new PaseoToolInputError(`Terminal ${terminalId} not found`);
      }

      const capture = await terminalManager.captureTerminal(terminalId, {
        start: scrollback ? 0 : start,
        end,
        stripAnsi,
      });

      return {
        content: [],
        structuredContent: ensureValidJson({
          terminalId,
          lines: capture.lines,
          totalLines: capture.totalLines,
        }),
      };
    },
  );

  registerTool(
    "send_terminal_keys",
    {
      title: "Send terminal keys",
      description:
        "Send text or a key token: Enter, Tab, Escape, Space, BSpace, Up, Down, Left, Right, Home, End, Insert, Delete, PageUp, PageDown, or F1-F12. Combine C- (Ctrl), M- (Alt), and S- (Shift) prefixes, e.g. C-r, S-Tab, or C-M-Left. Set literal=true to send the text unchanged.",
      inputSchema: {
        terminalId: z.string(),
        keys: z.string(),
        literal: z.boolean().optional(),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ terminalId, keys, literal = false }) => {
      if (!terminalManager) {
        throw new Error("Terminal manager is not configured");
      }

      const terminal = terminalManager.getTerminal(terminalId);
      if (!terminal) {
        throw new PaseoToolInputError(`Terminal ${terminalId} not found`);
      }

      terminal.send({
        type: "input",
        data: resolveTerminalKeyToken({
          key: keys,
          literal,
          preamble: terminal.getReplayPreamble(),
        }),
      });

      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "create_schedule",
    {
      title: "Create schedule",
      description: "Create a recurring schedule that starts a new agent on a cron cadence.",
      inputSchema: z
        .object({
          prompt: z.string().trim().min(1, "prompt is required"),
          cron: z.string().trim().min(1, "cron is required"),
          timezone: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe("IANA time zone for the cron cadence. For example: America/New_York."),
          name: z.string().optional(),
          provider: (scope === "agent" ? AgentProviderEnum.optional() : AgentProviderEnum).describe(
            "Provider, or provider/model (for example: codex or codex/gpt-5.4). Defaults to the caller's provider in an agent-scoped session.",
          ),
          cwd: z.string().optional(),
          isolation: z.enum(["local", "worktree"]).optional(),
          archiveOnFinish: z
            .boolean()
            .optional()
            .describe(
              "Archive each run's workspace and agent when the run ends. Defaults to true; pass false to keep them active.",
            ),
          maxRuns: z.number().int().positive().optional(),
          expiresIn: scheduleDurationInputSchema.optional(),
        })
        .superRefine(addScheduleCadenceIssue),
      outputSchema: ScheduleSummarySchema.shape,
    },
    async ({
      prompt,
      cron,
      timezone,
      name,
      provider,
      cwd,
      isolation,
      archiveOnFinish,
      maxRuns,
      expiresIn,
    }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      const expiresAt = buildScheduleExpiry(expiresIn);
      const schedule = await scheduleService.createOrReplace({
        prompt: prompt.trim(),
        cadence: buildCronScheduleCadence({
          cron,
          ...(timezone !== undefined ? { timezone } : {}),
        }),
        target: resolveNewAgentScheduleTarget({ provider, cwd, isolation, archiveOnFinish }),
        ...(name?.trim() ? { name: name.trim() } : {}),
        ...(maxRuns === undefined ? {} : { maxRuns }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
      });

      return {
        content: [],
        structuredContent: ensureValidJson(toScheduleSummary(schedule)),
      };
    },
  );

  if (options.changeRequestWatches) {
    const watches = options.changeRequestWatches;
    const inputSchema = {
      url: z
        .string()
        .trim()
        .min(1)
        .describe("URL of a pull request or merge request on a supported forge."),
    };
    registerTool(
      "subscribe_change_request",
      {
        title: "Watch change request",
        description:
          "Watch a pull request or merge request for check failures, passing checks, new comments, reviews, approvals, and closure. Returns the current state and sends future updates after your current turn.",
        inputSchema,
        outputSchema: {
          url: z.string(),
          ...changeRequestStatusSchema.shape,
          subscribed: z.boolean(),
          stale: z
            .boolean()
            .describe("The last stored status is shown because a fresh read is pending or failed."),
        },
      },
      async ({ url }) => {
        if (!callerAgentId) {
          throw new PaseoToolInputError(
            "subscribe_change_request requires an agent-scoped session",
          );
        }
        resolveCallerAgent();
        return {
          content: [],
          structuredContent: ensureValidJson(await watches.subscribe(callerAgentId, url)),
        };
      },
    );
    registerTool(
      "unsubscribe_change_request",
      {
        title: "Stop watching change request",
        description: "Stop your watch and discard its unsent updates.",
        inputSchema,
        outputSchema: { url: z.string(), removed: z.boolean() },
      },
      async ({ url }) => {
        if (!callerAgentId) {
          throw new PaseoToolInputError(
            "unsubscribe_change_request requires an agent-scoped session",
          );
        }
        resolveCallerAgent();
        return {
          content: [],
          structuredContent: ensureValidJson(await watches.unsubscribe(callerAgentId, url)),
        };
      },
    );
  }

  registerTool(
    "create_heartbeat",
    {
      title: "Create heartbeat",
      description: "Create a recurring heartbeat that sends you a prompt on a cron cadence.",
      inputSchema: z
        .object({
          prompt: z.string().trim().min(1, "prompt is required"),
          cron: z.string().trim().min(1, "cron is required"),
          timezone: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe("IANA time zone for the cron cadence. For example: America/New_York."),
          name: z.string().optional(),
          maxRuns: z.number().int().positive().optional(),
          expiresIn: scheduleDurationInputSchema.optional(),
        })
        .superRefine(addScheduleCadenceIssue),
      outputSchema: ScheduleSummarySchema.shape,
    },
    async ({ prompt, cron, timezone, name, maxRuns, expiresIn }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }
      if (!callerAgentId) {
        throw new PaseoToolInputError("create_heartbeat requires an agent-scoped session");
      }
      resolveCallerAgent();

      const expiresAt = buildScheduleExpiry(expiresIn);
      const schedule = await scheduleService.createOrReplace({
        prompt: prompt.trim(),
        cadence: buildCronScheduleCadence({
          cron,
          ...(timezone !== undefined ? { timezone } : {}),
        }),
        target: { type: "agent", agentId: callerAgentId },
        ...(name?.trim() ? { name: name.trim() } : {}),
        ...(maxRuns === undefined ? {} : { maxRuns }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
      });

      return {
        content: [],
        structuredContent: ensureValidJson(toScheduleSummary(schedule)),
      };
    },
  );

  registerTool(
    "delete_heartbeat",
    {
      title: "Delete heartbeat",
      description: "Delete one of your heartbeats.",
      inputSchema: { id: z.string().min(1) },
      outputSchema: { success: z.boolean() },
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }
      await requireCallerHeartbeat(id);
      await scheduleService.delete(id);
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "list_schedules",
    {
      title: "List schedules",
      description: "List all schedules managed by the daemon.",
      inputSchema: {},
      outputSchema: {
        schedules: z.array(ScheduleSummarySchema),
      },
    },
    async () => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      const schedules = (await scheduleService.list())
        .filter((schedule) => schedule.target.type === "new-agent")
        .map((schedule) => toScheduleSummary(schedule));
      return {
        content: [],
        structuredContent: ensureValidJson({ schedules }),
      };
    },
  );

  registerTool(
    "inspect_schedule",
    {
      title: "Inspect schedule",
      description: "Inspect a schedule and its run history.",
      inputSchema: {
        id: z.string(),
      },
      outputSchema: StoredScheduleSchema.shape,
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      const schedule = await requireScheduleTarget(id, "new-agent");
      return {
        content: [],
        structuredContent: ensureValidJson(schedule),
      };
    },
  );

  registerTool(
    "pause_schedule",
    {
      title: "Pause schedule",
      description: "Pause an active schedule.",
      inputSchema: {
        id: z.string(),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      await requireScheduleTarget(id, "new-agent");
      await runScheduleAction(() => scheduleService.pause(id));
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "resume_schedule",
    {
      title: "Resume schedule",
      description: "Resume a paused schedule.",
      inputSchema: {
        id: z.string(),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      await requireScheduleTarget(id, "new-agent");
      await runScheduleAction(() => scheduleService.resume(id));
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "delete_schedule",
    {
      title: "Delete schedule",
      description: "Delete a schedule permanently.",
      inputSchema: {
        id: z.string(),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      await requireScheduleTarget(id, "new-agent");
      await scheduleService.delete(id);
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "update_schedule",
    {
      title: "Update schedule",
      description:
        "Update an existing schedule. Only provided fields are changed; omitted fields remain unchanged.",
      inputSchema: z
        .object({
          id: z.string(),
          cron: z.string().optional().describe("New cron expression."),
          timezone: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe(
              "IANA time zone for cron cadence; requires cron. For example: America/New_York.",
            ),
          name: z.string().nullable().optional().describe("New name (null to clear)."),
          prompt: z.string().trim().min(1).optional().describe("New prompt text."),
          maxRuns: z
            .number()
            .int()
            .positive()
            .nullable()
            .optional()
            .describe("New max runs limit (null to clear)."),
          provider: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe("New provider for new-agent target."),
          model: z
            .string()
            .trim()
            .min(1)
            .nullable()
            .optional()
            .describe("New model for new-agent target (null to clear)."),
          mode: z
            .string()
            .trim()
            .min(1)
            .nullable()
            .optional()
            .describe("New mode for new-agent target (null to clear)."),
          cwd: z.string().trim().min(1).optional().describe("New cwd for new-agent target."),
          archiveOnFinish: z
            .boolean()
            .optional()
            .describe("Archive the workspace and agent of later runs when each run ends."),
          expiresIn: scheduleDurationInputSchema
            .optional()
            .describe("New relative expiry duration (for example: 1h, 2d)."),
          clearExpires: z.boolean().optional().describe("Clear any schedule expiry."),
        })
        .passthrough()
        .superRefine(addScheduleCadenceIssue),
      outputSchema: StoredScheduleSchema.shape,
    },
    async (input) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      await requireScheduleTarget(input.id, "new-agent");
      const schedule = await scheduleService.update(buildScheduleUpdateInput(input));

      return {
        content: [],
        structuredContent: ensureValidJson(schedule),
      };
    },
  );

  registerTool(
    "schedule_logs",
    {
      title: "Schedule logs",
      description: "Get the run history (logs) for a schedule.",
      inputSchema: {
        id: z.string(),
      },
      outputSchema: {
        runs: z.array(ScheduleRunSchema),
      },
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      await requireScheduleTarget(id, "new-agent");
      const runs = await scheduleService.logs(id);
      return {
        content: [],
        structuredContent: ensureValidJson({ runs }),
      };
    },
  );

  registerTool(
    "run_schedule_once",
    {
      title: "Run schedule once",
      description: "Run a schedule immediately without changing its cron cadence.",
      inputSchema: { id: z.string().min(1) },
      outputSchema: StoredScheduleSchema.shape,
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }
      await requireScheduleTarget(id, "new-agent");
      const schedule = await runScheduleAction(() => scheduleService.runOnce(id));
      return {
        content: [],
        structuredContent: ensureValidJson(schedule),
      };
    },
  );

  registerTool(
    "list_providers",
    {
      title: "List providers",
      description: "List configured agent providers, availability, and their modes.",
      inputSchema: {},
      outputSchema: {
        providers: z.array(ProviderSummarySchema),
      },
    },
    async () => {
      const providers = (await providerSnapshotManager.listProviders({ wait: true })).map(
        toProviderSummary,
      );
      return {
        content: [],
        structuredContent: ensureValidJson({ providers }),
      };
    },
  );

  registerTool(
    "list_models",
    {
      title: "List models",
      description: "List models for an agent provider.",
      inputSchema: {
        provider: AgentProviderEnum,
      },
      outputSchema: {
        provider: z.string(),
        models: z.array(AgentModelSchema),
      },
    },
    async ({ provider }) => {
      const models = await providerSnapshotManager.listModels({
        provider,
        wait: true,
      });
      return {
        content: [],
        structuredContent: ensureValidJson({
          provider,
          models,
        }),
      };
    },
  );

  registerTool(
    "list_profiles",
    {
      title: "List agent profiles",
      description:
        "List agent profiles: named provider/model/mode bundles a human configured for specific " +
        "kinds of work. Read each profile's `notes` to pick the one that fits the task you're " +
        "delegating, then copy its `provider`, `model`, `modeId`, `thinkingOptionId`, " +
        "`systemPrompt` (as `settings.systemPrompt`), and `options` (as `settings.features`) " +
        "into create_agent (there is no `profile` parameter). " +
        "Returns an empty list if none are configured. When host usage reporting is enabled, " +
        "usage is keyed by report ID and matching profiles reference it in usageReportIds. " +
        "Factor usage, exhaustion, reset times and staleness into profile choice alongside notes.",
      inputSchema: {},
      outputSchema: {
        usage: z.record(z.string(), CompactUsageReportSchema).optional(),
        profiles: z.array(
          AgentProfileSchema.extend({ usageReportIds: z.array(z.string()).optional() }),
        ),
      },
    },
    async () => {
      const profiles = daemonConfigStore?.get().agentProfiles ?? [];
      let output: {
        usage?: Record<string, z.infer<typeof CompactUsageReportSchema>>;
        profiles: typeof profiles;
      } = { profiles };
      if (options.resolveTargetUsageReports && profiles.length) {
        try {
          const reports = await options.resolveTargetUsageReports(
            profiles.map(({ provider, model }) => ({ provider, model })),
          );
          const usage: Record<string, z.infer<typeof CompactUsageReportSchema>> = {};
          const matched = profiles.map((profile, index) => {
            const entries = reports[index] ?? [];
            for (const entry of entries) usage[entry.id] = projectCompactUsageReport(entry);
            return entries.length
              ? Object.assign({}, profile, { usageReportIds: entries.map((entry) => entry.id) })
              : profile;
          });
          if (Object.keys(usage).length) output = { usage, profiles: matched };
        } catch (error) {
          childLogger.warn({ err: error }, "Failed to resolve profile usage");
        }
      }
      return {
        content: [],
        structuredContent: ensureValidJson(JSON.parse(JSON.stringify(output))),
      };
    },
  );

  registerTool(
    "inspect_provider",
    {
      title: "Inspect provider",
      description:
        "Inspect compact provider capabilities for orchestration, including modes and draft feature settings. Use list_models for the full model list.",
      inputSchema: inspectProviderInputSchema,
      outputSchema: {
        provider: AgentProviderEnum,
        label: z.string().nullable().optional(),
        description: z.string().nullable().optional(),
        enabled: z.boolean(),
        status: z.string(),
        modes: z.array(ProviderModeSchema).nullish(),
        selectedModel: z.string().nullable(),
        features: z.array(AgentFeatureSchema),
      },
    },
    async ({ provider, cwd, settings }) => {
      const resolvedProviderModel = resolveScheduleProviderAndModel({
        provider,
        defaultProvider: provider,
      });
      const providerId = resolvedProviderModel.provider;
      const resolvedCwd = resolveScopedCwd(cwd, { required: true });
      const entry = await providerSnapshotManager.getProvider({
        cwd: resolvedCwd,
        provider: providerId,
        wait: true,
      });
      const summary = toProviderSummary(entry);
      if (!entry.enabled) {
        throw new PaseoToolInputError(`Provider '${providerId}' is disabled`);
      }
      if (entry.status !== "ready") {
        throw new PaseoToolInputError(entry.error ?? `Provider '${providerId}' is unavailable`);
      }
      const selectedModel = settings?.model ?? resolvedProviderModel.model;
      const { controls, options: effectiveOptions } = await agentManager.listDraftControls({
        provider: providerId,
        cwd: resolvedCwd,
        ...(settings?.modeId ? { modeId: settings.modeId } : {}),
        ...(selectedModel ? { model: selectedModel } : {}),
        ...(settings?.thinkingOptionId ? { thinkingOptionId: settings.thinkingOptionId } : {}),
        ...(settings?.features ? { providerOptions: settings.features } : {}),
      });
      return {
        content: [],
        structuredContent: ensureValidJson({
          provider: providerId,
          label: summary.label,
          description: summary.description,
          enabled: summary.enabled,
          status: summary.status,
          modes: summary.modes,
          selectedModel: selectedModel ?? null,
          features: featuresFromControls({ controls, options: effectiveOptions }),
        }),
      };
    },
  );

  registerTool(
    "get_agent_activity",
    {
      title: "Get agent activity",
      description: "Return recent agent timeline entries as a curated summary.",
      inputSchema: {
        agentId: AGENT_ID_INPUT_SCHEMA,
        limit: z
          .number()
          .optional()
          .describe("Optional limit for number of activities to include (most recent first)."),
      },
      outputSchema: {
        agentId: z.string(),
        updateCount: z.number(),
        currentModeId: z.string().nullable(),
        content: z.string(),
      },
    },
    async ({ agentId: requestedAgentId, limit }) => {
      const agentId = await resolveToolAgentId(requestedAgentId);
      const source = await loadAgentHistory(agentId, {
        agentManager,
        agentStorage,
        logger: childLogger,
      }).catch((error) => {
        if (error instanceof AgentNotFoundError) {
          throw new PaseoToolInputError(error.message);
        }
        throw error;
      });
      const timeline = await agentManager.getTimeline(agentId);
      const currentModeId =
        source.kind === "live"
          ? (agentManager.getAgent(agentId) ?? source.agent).currentModeId
          : (source.record.lastModeId ?? null);

      return {
        content: [],
        structuredContent: ensureValidJson({
          agentId,
          ...summarizeAgentActivity(timeline, limit),
          currentModeId: currentModeId ?? null,
        }),
      };
    },
  );

  registerTool(
    "set_agent_mode",
    {
      title: "Set agent session mode",
      description:
        "Switch the agent's session mode (plan, bypassPermissions, read-only, auto, etc.).",
      inputSchema: {
        agentId: AGENT_ID_INPUT_SCHEMA,
        modeId: z.string(),
      },
      outputSchema: {
        success: z.boolean(),
        newMode: z.string(),
      },
    },
    async ({ agentId: requestedAgentId, modeId }) => {
      const agentId = await resolveToolAgentId(requestedAgentId);
      await callerPolicy.assertSelfWithinCeiling({ agentId, modeId });
      const result = await setAgentModeCommand({ agentManager }, { agentId, modeId });
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true, newMode: result.modeId }),
      };
    },
  );

  registerTool(
    "list_pending_permissions",
    {
      title: "List pending permissions",
      description:
        "Return all pending permission requests across all agents with the normalized payloads.",
      inputSchema: {},
      outputSchema: {
        permissions: z.array(
          z.object({
            agentId: z.string(),
            status: AgentStatusEnum,
            request: AgentPermissionRequestPayloadSchema,
          }),
        ),
      },
    },
    async () => {
      const visibleAgents: ManagedAgent[] = [];
      for (const agent of agentManager.listAgents()) {
        if (await callerPolicy.isDescendant({ agentId: agent.id, labels: agent.labels })) {
          visibleAgents.push(agent);
        }
      }
      const permissions = visibleAgents.flatMap((agent) => {
        const payload = toAgentPayload(agent);
        return payload.pendingPermissions
          .filter((request) => !callerAgentId || !isOperatorQuestionPermission(request))
          .map((request) => ({
            agentId: agent.id,
            status: payload.status,
            request: sanitizePermissionRequest(request),
          }));
      });

      return {
        content: [],
        structuredContent: ensureValidJson({ permissions }),
      };
    },
  );

  registerTool(
    "respond_to_permission",
    {
      title: "Respond to permission",
      description:
        "Approve or deny a pending permission request with an AgentManager-compatible response payload.",
      inputSchema: {
        agentId: AGENT_ID_INPUT_SCHEMA,
        requestId: z.string(),
        response: AgentPermissionResponseSchema,
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ agentId: requestedAgentId, requestId, response }) => {
      const agentId = await resolveToolAgentId(requestedAgentId);
      await callerPolicy.assertDirectChild({ agentId }, "respond to permissions for");
      if (callerAgentId) {
        const request = agentManager
          .getPendingPermissions(agentId)
          .find((entry) => entry.id === requestId);
        if (!request || isOperatorQuestionPermission(request)) {
          throw new PaseoToolInputError(
            "Agent callers cannot respond to operator questions or unknown permission requests",
          );
        }
      }
      await respondToAgentPermission({
        agentManager,
        agentId,
        requestId,
        response,
        logger: childLogger,
      });
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerPluginTools({
    agentManager,
    callerAgentId,
    scope,
    toolsEnabled: toolsConfig.enabled,
    allowedPermissions: options.allowedPermissions,
    tools,
    builtinNames,
    policy: options.paseoToolPolicy,
  });
  return toCatalog();
}

interface ArchiveWorktreeCommandContext {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  terminalManager: TerminalManager | null;
  logger: Logger;
}

function archiveWorktreeDependencies(
  options: PaseoToolHostDependencies,
  context: ArchiveWorktreeCommandContext,
): ArchiveCommandDependencies {
  if (!options.github) {
    throw new Error("GitHub service is required to archive worktrees");
  }
  if (!options.workspaceGitService) {
    throw new Error("WorkspaceGitService is required to archive worktrees");
  }
  if (!options.archiveWorkspaceRecord) {
    throw new Error("Workspace registry archiver is required to archive worktrees");
  }
  if (!options.findWorkspaceIdForCwd) {
    throw new Error("Workspace resolver is required to archive worktrees");
  }
  if (!options.listActiveWorkspaces) {
    throw new Error("Active workspace lister is required to archive worktrees");
  }
  if (!options.emitWorkspaceUpdatesForWorkspaceIds) {
    throw new Error("Workspace update emitter is required to archive worktrees");
  }
  if (!options.markWorkspaceArchiving) {
    throw new Error("Workspace archiving marker is required to archive worktrees");
  }
  if (!options.clearWorkspaceArchiving) {
    throw new Error("Workspace archiving clearer is required to archive worktrees");
  }
  if (!options.assertWorkspaceAutomationAllowed) {
    throw new Error("Workspace automation gate is required to archive worktrees");
  }
  if (!options.isCheckoutUntrusted) {
    throw new Error("Checkout trust lookup is required to archive worktrees");
  }
  return {
    lifecycle: options.lifecycle ?? null,
    paseoHome: options.paseoHome,
    paseoWorktreesBaseRoot: options.worktreesRoot,
    worktreeManagers: options.worktreeManagers,
    workspaceArchiveOperations: options.workspaceArchiveOperations,
    assertWorkspaceAutomationAllowed: options.assertWorkspaceAutomationAllowed,
    isCheckoutUntrusted: options.isCheckoutUntrusted,
    github: options.github,
    workspaceGitService: options.workspaceGitService,
    agentManager: context.agentManager,
    agentStorage: context.agentStorage,
    findWorkspaceIdForCwd: options.findWorkspaceIdForCwd,
    ...(options.workspaceRegistry
      ? { getWorkspace: (workspaceId: string) => options.workspaceRegistry!.get(workspaceId) }
      : {}),
    listActiveWorkspaces: options.listActiveWorkspaces,
    archiveWorkspaceRecord: options.archiveWorkspaceRecord,
    emitWorkspaceUpdatesForWorkspaceIds: options.emitWorkspaceUpdatesForWorkspaceIds,
    markWorkspaceArchiving: options.markWorkspaceArchiving,
    clearWorkspaceArchiving: options.clearWorkspaceArchiving,
    killTerminalsForWorkspace: (workspaceId: string) =>
      killTerminalsForWorkspace(
        {
          terminalManager: context.terminalManager,
          sessionLogger: context.logger,
        },
        workspaceId,
      ),
    sessionLogger: context.logger,
  };
}

async function projectLiveAgentSnapshot(
  deps: { agentManager: AgentManager; agentStorage: AgentStorage; logger: Logger },
  agent: ManagedAgent,
) {
  const snapshot = await serializeSnapshotWithMetadata(deps.agentStorage, agent, deps.logger);
  const backgroundWork = deps.agentManager.getAgentBackgroundWorkSummary(agent.id);
  return {
    ...snapshot,
    ...(backgroundWork ? { backgroundWork } : {}),
    waitingOn: deps.agentManager.getAgentWaitingOn(agent.id),
  };
}

function projectStoredAgentSnapshot(
  deps: { agentManager: AgentManager; providerSnapshotManager: ProviderSnapshotManager },
  record: StoredAgentRecord,
) {
  return buildStoredAgentPayload(
    record,
    new Set(deps.providerSnapshotManager.listRegisteredProviderIds()),
    (provider, own) => deps.agentManager.effectiveOptionsFor(provider, own),
    deps.agentManager.getAgentBackgroundWorkSummary(record.id),
    deps.agentManager.getAgentWaitingOn(record.id),
  );
}

import type { AgentSubscriptions } from "../agent-subscriptions/index.js";
import type { AgentPromptSource } from "../agent-messages/index.js";
import type { DaemonCaller } from "../../authorization/index.js";
import type { Logger } from "pino";

import type { TerminalManager } from "../../../terminal/terminal-manager.js";
import type { CreatePaseoWorktreeInput } from "../../paseo-worktree-service.js";
import { expandUserPath, resolvePathFromBase } from "../../path-utils.js";
import { toWorktreeRequestError } from "../../worktree-errors.js";
import type {
  CreatePaseoWorktreeWorkflowFn,
  CreatePaseoWorktreeWorkflowResult,
} from "../../worktree-session.js";
import type { AgentAttachment, FirstAgentContext } from "../../messages.js";
import type { AgentManager, CreateAgentOptions, ManagedAgent } from "../agent-manager.js";
import {
  filterSelectableAgentModels,
  type AgentModelDefinition,
  type AgentPromptInput,
  type AgentRunOptions,
  type AgentSessionConfig,
} from "../agent-sdk-types.js";
import type { AgentStorage } from "../agent-storage.js";
import type { AgentOwner } from "../agent-owner.js";
import type { ProviderSnapshotManager } from "../provider-snapshot-manager.js";
import { startCreatedAgentInitialPrompt } from "../agent-prompt.js";
import { resolveCreateAgentTitles } from "../create-agent-title.js";
import { resolveAgentPrompt, type ResolvedAgentPrompt } from "../prompt-attachments.js";
import { resolveClientMessageId } from "../../client-message-id.js";
import { resolveRequiredProviderModel, type ResolvedProviderModel } from "../mcp-shared.js";
import {
  inheritAgentBackground,
  inheritWorkspaceBackground,
  resolveCreateAgentIntent,
} from "./intent.js";
import type {
  ProviderOptions,
  UploadedImage,
  UserMessageAuthor,
} from "@getpaseo/protocol/agent-types";
import { foldFeatureValues, type LegacyFeatureValues } from "../option-controls.js";

/** How a workspace this creation makes inherits its creator's visibility. */
interface McpWorkspaceIntent {
  background?: boolean;
  callerWorkspaceId?: string;
}

export interface CreateAgentCommandDependencies {
  agentSubscriptions?: AgentSubscriptions;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  logger: Logger;
  paseoHome?: string;
  worktreesRoot?: string;
  terminalManager?: TerminalManager | null;
  providerSnapshotManager: Pick<ProviderSnapshotManager, "resolveCreateConfig" | "listModels">;
  createPaseoWorktree?: CreatePaseoWorktreeWorkflowFn;
  // Mints a fresh directory workspace for a cwd and returns its id.
  ensureWorkspaceForCreate?: EnsureWorkspaceForCreate;
}

export type EnsureWorkspaceForCreate = (
  cwd: string,
  firstAgentContext?: FirstAgentContext,
  context?: { background?: boolean; callerWorkspaceId?: string },
) => Promise<string>;

export interface CreateAgentFromSessionInput {
  kind: "session";
  onAgentReady?: (agent: ManagedAgent) => Promise<void>;
  agentId?: string;
  /** Wire configs from older clients can still carry `featureValues`; they are folded on entry. */
  config: AgentSessionConfig & LegacyFeatureValues;
  workspaceId: string;
  background: boolean;
  initialPrompt?: string;
  source?: AgentPromptSource;
  /** The account that sent the initial prompt. Leave unset when an agent creates this one. */
  author?: UserMessageAuthor;
  caller?: DaemonCaller;
  clientMessageId?: string;
  outputSchema?: Record<string, unknown>;
  images?: Array<{ data: string; mimeType: string }>;
  attachments?: AgentAttachment[];
  resolvedPrompt?: ResolvedAgentPrompt;
  labels: Record<string, string>;
  metadata?: CreateAgentOptions["metadata"];
  env?: Record<string, string>;
  provisionalTitle: string | null;
  firstAgentContext: FirstAgentContext;
}

export interface CreateAgentFromMcpInput {
  kind: "mcp";
  provider: string;
  title: string;
  initialPrompt?: string;
  config?: Partial<AgentSessionConfig>;
  cwd?: string;
  workspaceId?: string;
  thinking?: string;
  providerOptions?: ProviderOptions;
  labels?: Record<string, string>;
  mode?: string;
  unattended?: boolean;
  promptFailure?: CreateAgentPromptFailureMode;
  subscribe: boolean;
  internal?: boolean;
  /** Omitted with a caller, the caller agent's own background applies. */
  background?: boolean;
  detached?: boolean;
  owner?: AgentOwner;
  env?: Record<string, string>;
  onCreated?: (created: {
    agentId: string;
    createdWorktree: CreatePaseoWorktreeWorkflowResult | null;
  }) => void;
  onWorktreeCreated?: (createdWorktree: CreatePaseoWorktreeWorkflowResult) => void;
  callerAgentId?: string;
  caller?: DaemonCaller;
  callerContext?: {
    lockedCwd?: string;
    allowCustomCwd?: boolean;
    childAgentDefaultLabels?: Record<string, string>;
  } | null;

  worktree?: {
    worktreeName?: string;
    branchName?: string;
    baseBranch?: string;
    refName?: string;
    action?: "branch-off" | "checkout";
    githubPrNumber?: number;
  };
}

export type CreateAgentCommandInput = CreateAgentFromSessionInput | CreateAgentFromMcpInput;
export type CreateAgentPromptFailureMode = "throw" | "log" | "return-error";

export interface CreateAgentCommandResult {
  snapshot: ManagedAgent;
  liveSnapshot: ManagedAgent;
  initialPromptStarted: boolean;
  initialPromptError: unknown | null;
  createdWorktree?: CreatePaseoWorktreeWorkflowResult;
}

export type BoundCreateAgentCommand = (
  input: CreateAgentCommandInput,
) => Promise<CreateAgentCommandResult>;

function requireResolvedWorkspaceId(workspaceId: string | undefined): string {
  if (!workspaceId) {
    throw new Error("createAgentCommand requires a resolved workspaceId");
  }
  return workspaceId;
}

export function formatProviderModel(provider: string, model: string | null | undefined): string {
  if (!model || provider.includes("/")) {
    return provider;
  }
  return `${provider}/${model}`;
}

/**
 * Creation-only model fallback: when the requested model is no longer in the
 * provider's selectable catalog, substitute the first available entry of
 * `fallbackModels`, else the provider default. `fallbackModels` is stripped
 * from the returned config so it never persists into the agent's stored config.
 * Without a fallback chain the config passes through untouched and the catalog
 * is never consulted; an unloadable catalog keeps today's behavior (the
 * provider surfaces its own error) and only logs a warning.
 */
async function resolveCreateModel(
  dependencies: CreateAgentCommandDependencies,
  config: AgentSessionConfig,
): Promise<AgentSessionConfig> {
  const { fallbackModels, ...rest } = config;
  if (!fallbackModels || fallbackModels.length === 0) {
    return rest;
  }
  let models: AgentModelDefinition[];
  try {
    models = filterSelectableAgentModels(
      await dependencies.providerSnapshotManager.listModels({
        provider: config.provider,
        cwd: config.cwd,
        wait: true,
      }),
    );
  } catch (error) {
    dependencies.logger.warn(
      { err: error, provider: config.provider, requestedModel: config.model ?? null },
      "Failed to load provider models to resolve the fallback chain; creating with the requested model",
    );
    return rest;
  }
  if (models.length === 0) {
    return rest;
  }
  const byId = new Map(models.map((model) => [model.id, model]));
  const requested = config.model ? byId.get(config.model) : undefined;
  if (requested) {
    return rest;
  }
  const fallback = fallbackModels
    .map((modelId) => byId.get(modelId))
    .find((model): model is AgentModelDefinition => model !== undefined);
  const preferred = fallback ?? models.find((model) => model.isDefault) ?? models[0];
  if (!preferred) {
    return rest;
  }
  dependencies.logger.warn(
    {
      provider: config.provider,
      requestedModel: config.model ?? null,
      resolvedModel: preferred.id,
      source: fallback ? "fallback" : "default",
    },
    "Requested model is unavailable; creating the agent on a substitute model",
  );
  const keepThinkingOptionId =
    rest.thinkingOptionId &&
    preferred.thinkingOptions?.some((option) => option.id === rest.thinkingOptionId);
  const { thinkingOptionId: _droppedThinkingOptionId, ...withoutThinking } = rest;
  return {
    ...withoutThinking,
    model: preferred.id,
    ...(keepThinkingOptionId ? { thinkingOptionId: rest.thinkingOptionId } : {}),
  };
}

function resolveProviderModel(providerValue: string): ResolvedProviderModel {
  const providerInput = providerValue.trim();
  if (providerInput.includes("/")) {
    return resolveRequiredProviderModel(providerInput);
  }
  if (!providerInput) {
    throw new Error("provider is required");
  }
  return { provider: providerInput, model: undefined };
}

interface ResolvedCreateAgent {
  config: AgentSessionConfig;
  createOptions: CreateAgentOptions;
  prompt?: AgentPromptInput;
  uploadedImages?: readonly UploadedImage[];
  source?: AgentPromptSource;
  author?: UserMessageAuthor;
  caller?: DaemonCaller;
  runOptions?: AgentRunOptions;
  promptFailure: CreateAgentPromptFailureMode;
  promptLogger?: Logger;
  createdWorktree?: CreatePaseoWorktreeWorkflowResult;
}

export async function createAgentCommand(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentCommandInput,
): Promise<CreateAgentCommandResult> {
  const resolved =
    input.kind === "session"
      ? await resolveSessionCreateAgent(dependencies, input)
      : await resolveMcpCreateAgent(dependencies, input);

  const snapshot = await dependencies.agentManager.createAgent(
    resolved.config,
    input.kind === "session" ? input.agentId : undefined,
    resolved.createOptions,
  );

  if (input.kind === "session") await input.onAgentReady?.(snapshot);

  let liveSnapshot = snapshot;
  let initialPromptStarted = false;
  let initialPromptError: unknown | null = null;
  if (input.kind === "mcp") {
    input.onCreated?.({ agentId: snapshot.id, createdWorktree: resolved.createdWorktree ?? null });
  }
  const shouldSubscribe = input.kind === "mcp" && input.subscribe && Boolean(input.callerAgentId);
  if (shouldSubscribe && input.callerAgentId) {
    await requireAgentSubscriptions(dependencies).subscribe({
      subscriberAgentId: input.callerAgentId,
      targetAgentId: snapshot.id,
      boundToParent: !(input.detached ?? false),
      initialState: { kind: resolved.prompt === undefined ? "created" : "starting" },
    });
  }

  if (resolved.prompt !== undefined) {
    const sendResult = await sendInitialPrompt(dependencies, resolved, snapshot).catch(
      async (error) => {
        if (shouldSubscribe && input.callerAgentId) {
          await dependencies.agentSubscriptions?.unsubscribe({
            subscriberAgentId: input.callerAgentId,
            targetAgentId: snapshot.id,
          });
        }
        throw error;
      },
    );
    initialPromptStarted = sendResult.started;
    liveSnapshot = sendResult.liveSnapshot;
    initialPromptError = sendResult.error ?? null;
  }

  return {
    snapshot,
    liveSnapshot,
    initialPromptStarted,
    initialPromptError,
    ...(resolved.createdWorktree ? { createdWorktree: resolved.createdWorktree } : {}),
  };
}

async function resolveSessionCreateAgent(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentFromSessionInput,
): Promise<ResolvedCreateAgent> {
  const trimmedPrompt = input.initialPrompt?.trim();
  const builtSessionConfig = foldFeatureValues(input.config);
  const resolvedCreateConfig = await dependencies.providerSnapshotManager.resolveCreateConfig({
    cwd: builtSessionConfig.cwd,
    provider: builtSessionConfig.provider,
    requestedMode: builtSessionConfig.modeId,
    providerOptions: builtSessionConfig.providerOptions,
    parent: null,
    unattended: false,
  });
  const sessionConfig: AgentSessionConfig = await resolveCreateModel(dependencies, {
    ...builtSessionConfig,
    modeId: resolvedCreateConfig.modeId,
    providerOptions: resolvedCreateConfig.providerOptions,
  });
  const { prompt, uploadedImages } =
    input.resolvedPrompt ??
    (await resolveAgentPrompt({
      paseoHome: dependencies.paseoHome,
      text: trimmedPrompt ?? "",
      images: input.images,
      attachments: input.attachments,
      logger: dependencies.logger,
    }));
  const hasPromptContent = Array.isArray(prompt) ? prompt.length > 0 : prompt.length > 0;
  // The first message is recorded under its id, with its images. Clients that send none (the
  // CLI, plugins) get one here, as the app's own sends already carry one.
  const clientMessageId = resolveClientMessageId(input.clientMessageId);
  const runOptions: AgentRunOptions = {
    ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
    clientMessageId,
  };
  const workspaceId = input.workspaceId;

  return {
    config: sessionConfig,
    createOptions: {
      approveProjectResources: true,
      labels: input.labels,
      metadata: input.metadata,
      initialPrompt: trimmedPrompt,
      env: input.env,
      initialTitle: input.provisionalTitle,
      // Paseo never persists an internal agent, so nothing could resume its
      // provider session either. Same as the daemon's own ephemeral helpers.
      ...(sessionConfig.internal ? { persistSession: false } : {}),
      workspaceId: requireResolvedWorkspaceId(workspaceId),
      background: input.background,
      caller: input.caller,
    },
    prompt: hasPromptContent ? prompt : undefined,
    ...(uploadedImages.length > 0 ? { uploadedImages } : {}),
    source: input.source,
    ...(input.author ? { author: input.author } : {}),
    caller: input.caller,
    runOptions,
    // Registration commits creation. First-turn failures belong to the created agent.
    promptFailure: "return-error",
    promptLogger: dependencies.logger.child({ clientMessageId }),
  };
}

async function resolveMcpCreateAgent(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentFromMcpInput,
): Promise<ResolvedCreateAgent> {
  const resolvedProviderModel = resolveProviderModel(input.provider);
  const provider = resolvedProviderModel.provider;
  const parentAgent = input.callerAgentId
    ? requireParentAgent(dependencies.agentManager, input.callerAgentId)
    : null;
  const cwd = resolveMcpInitialCwd(input, parentAgent);
  const workspaceIntent = {
    background: inheritWorkspaceBackground(input.background, parentAgent),
    callerWorkspaceId: parentAgent?.workspaceId,
  };
  const { resolvedCwd, createdWorkspaceId, createdWorktree } = await resolveMcpCwd({
    dependencies,
    cwd,
    worktree: input.worktree,
    initialPrompt: input.initialPrompt ?? "",
    workspaceIntent,
  });
  if (createdWorktree) input.onWorktreeCreated?.(createdWorktree);
  const intent = await resolveCreateAgentIntent({
    explicitWorkspaceId: createdWorkspaceId ?? input.workspaceId,
    caller: parentAgent
      ? { id: parentAgent.id, cwd: parentAgent.cwd, workspaceId: parentAgent.workspaceId }
      : null,
    labels: input.labels,
    childAgentDefaultLabels: input.callerContext?.childAgentDefaultLabels,
    detached: input.detached ?? false,
    resolveWorkspace: async (workspaceId) => ({ workspaceId, cwd: resolvedCwd }),
    createWorkspace: async () => ({
      workspaceId: requireResolvedWorkspaceId(
        await ensureWorkspaceForMcpCreate(
          dependencies,
          resolvedCwd,
          input.initialPrompt ?? "",
          workspaceIntent,
        ),
      ),
      cwd: resolvedCwd,
    }),
  });
  const resolvedCreateConfig = await resolveMcpProviderCreateConfig({
    dependencies,
    input,
    provider,
    resolvedCwd,
    parentAgent,
  });

  const trimmedPrompt = input.initialPrompt?.trim() ?? "";
  return {
    config: await resolveCreateModel(
      dependencies,
      buildMcpSessionConfig({
        input,
        resolvedProviderModel,
        provider,
        resolvedCwd: intent.cwd,
        trimmedPrompt,
        resolvedMode: resolvedCreateConfig.modeId,
        resolvedProviderOptions: resolvedCreateConfig.providerOptions,
      }),
    ),
    createOptions: {
      ...(Object.keys(intent.labels).length > 0 ? { labels: intent.labels } : {}),
      workspaceId: intent.workspaceId,
      owner: input.owner,
      background: inheritAgentBackground(input.background, parentAgent),
      env: input.env,
      caller: input.caller,
    },
    prompt: trimmedPrompt ? trimmedPrompt : undefined,
    source: input.callerAgentId
      ? { kind: "agent-message", agentId: input.callerAgentId }
      : undefined,
    caller: input.caller,
    createdWorktree,
    promptFailure: input.promptFailure ?? "log",
  };
}

function resolveMcpInitialCwd(
  input: CreateAgentFromMcpInput,
  parentAgent: ManagedAgent | null,
): string {
  if (!parentAgent) {
    return expandUserPath(input.cwd ?? process.cwd());
  }
  return resolveChildAgentCwd({
    parentCwd: parentAgent.cwd,
    requestedCwd: input.cwd,
    lockedCwd: input.callerContext?.lockedCwd,
    allowCustomCwd: input.callerContext?.allowCustomCwd ?? true,
  });
}

async function resolveMcpProviderCreateConfig(params: {
  dependencies: CreateAgentCommandDependencies;
  input: CreateAgentFromMcpInput;
  provider: string;
  resolvedCwd: string;
  parentAgent: ManagedAgent | null;
}): Promise<{ modeId?: string; providerOptions?: ProviderOptions }> {
  const passthroughConfig = params.input.config;
  return params.dependencies.providerSnapshotManager.resolveCreateConfig({
    cwd: params.resolvedCwd,
    provider: params.provider,
    requestedMode: params.input.mode ?? passthroughConfig?.modeId,
    providerOptions: mergeMcpProviderOptions(params.input),
    parent: params.parentAgent,
    unattended: params.input.unattended ?? false,
  });
}

function mergeMcpProviderOptions(input: CreateAgentFromMcpInput): ProviderOptions | undefined {
  if (!input.providerOptions) return input.config?.providerOptions;
  return { ...input.config?.providerOptions, ...input.providerOptions };
}

function buildMcpSessionConfig(params: {
  input: CreateAgentFromMcpInput;
  resolvedProviderModel: ResolvedProviderModel;
  provider: string;
  resolvedCwd: string;
  trimmedPrompt: string;
  resolvedMode?: string;
  resolvedProviderOptions?: ProviderOptions;
}): AgentSessionConfig {
  const passthroughConfig = params.input.config;
  const { provisionalTitle } = resolveCreateAgentTitles({
    configTitle: passthroughConfig?.title ?? params.input.title,
    initialPrompt: params.trimmedPrompt,
  });
  const providerOptions = params.resolvedProviderOptions ?? mergeMcpProviderOptions(params.input);
  const config: AgentSessionConfig = {
    ...passthroughConfig,
    provider: params.provider,
    cwd: params.resolvedCwd,
    modeId: params.resolvedMode ?? passthroughConfig?.modeId,
    model: params.resolvedProviderModel.model ?? passthroughConfig?.model,
    thinkingOptionId: params.input.thinking ?? passthroughConfig?.thinkingOptionId,
    internal: params.input.internal ?? passthroughConfig?.internal,
  };
  if (provisionalTitle) {
    config.title = provisionalTitle;
  }
  if (providerOptions) {
    config.providerOptions = providerOptions;
  }
  return config;
}

async function ensureWorkspaceForMcpCreate(
  dependencies: CreateAgentCommandDependencies,
  cwd: string,
  initialPrompt: string,
  workspaceIntent: McpWorkspaceIntent,
): Promise<string | undefined> {
  if (!dependencies.ensureWorkspaceForCreate) {
    return undefined;
  }
  return dependencies.ensureWorkspaceForCreate(cwd, { prompt: initialPrompt }, workspaceIntent);
}

async function sendInitialPrompt(
  dependencies: CreateAgentCommandDependencies,
  resolved: ResolvedCreateAgent,
  snapshot: ManagedAgent,
): Promise<{ started: boolean; liveSnapshot: ManagedAgent; error?: unknown }> {
  try {
    const prompt = resolved.prompt;
    if (prompt === undefined) {
      return { started: false, liveSnapshot: snapshot };
    }
    const liveSnapshot = await startCreatedAgentInitialPrompt({
      agentStorage: dependencies.agentStorage,
      agentManager: dependencies.agentManager,
      agentId: snapshot.id,
      snapshot,
      prompt,
      ...(resolved.uploadedImages ? { uploadedImages: resolved.uploadedImages } : {}),
      source: resolved.source,
      author: resolved.author,
      caller: resolved.caller,
      runOptions: resolved.runOptions,
      logger: resolved.promptLogger ?? dependencies.logger,
    });
    return { started: true, liveSnapshot };
  } catch (error) {
    if (resolved.promptFailure === "throw") {
      throw error;
    }
    if (resolved.promptFailure === "return-error") {
      return {
        started: false,
        liveSnapshot: dependencies.agentManager.getAgent(snapshot.id) ?? snapshot,
        error,
      };
    }
    dependencies.logger.error({ err: error, agentId: snapshot.id }, "Failed to run initial prompt");
    return { started: false, liveSnapshot: snapshot };
  }
}

function requireParentAgent(agentManager: AgentManager, parentAgentId: string): ManagedAgent {
  const parentAgent = agentManager.getAgent(parentAgentId);
  if (!parentAgent) {
    throw new Error(`Parent agent ${parentAgentId} not found`);
  }
  return parentAgent;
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

interface CreateMcpWorktreeOptions {
  input: CreatePaseoWorktreeInput;
  createPaseoWorktree: CreatePaseoWorktreeWorkflowFn | undefined;
}

async function createMcpWorktree(
  options: CreateMcpWorktreeOptions,
): Promise<CreatePaseoWorktreeWorkflowResult> {
  try {
    if (!options.createPaseoWorktree) {
      throw new Error("Paseo worktree service is not configured");
    }
    return await options.createPaseoWorktree(options.input);
  } catch (error) {
    throw toWorktreeRequestError(error);
  }
}

async function resolveMcpCwd(params: {
  dependencies: CreateAgentCommandDependencies;
  cwd: string;
  initialPrompt: string;
  workspaceIntent: McpWorkspaceIntent;
  worktree: CreateAgentFromMcpInput["worktree"];
}): Promise<{
  resolvedCwd: string;
  createdWorkspaceId?: string;
  createdWorktree?: CreatePaseoWorktreeWorkflowResult;
}> {
  const { dependencies, worktree } = params;
  if (!worktree) {
    return { resolvedCwd: params.cwd };
  }
  const shouldCreateWorktree = Boolean(
    worktree.worktreeName || worktree.refName || worktree.action || worktree.githubPrNumber,
  );
  if (!shouldCreateWorktree) {
    return { resolvedCwd: params.cwd };
  }
  if (
    worktree.worktreeName &&
    !worktree.baseBranch &&
    !worktree.refName &&
    !worktree.action &&
    worktree.githubPrNumber === undefined
  ) {
    throw new Error("baseBranch is required when creating a worktree");
  }
  const createdWorktree = await createMcpWorktree({
    input: {
      cwd: params.cwd,
      ...params.workspaceIntent,
      worktreeSlug: worktree.worktreeName,
      branchName: worktree.branchName,
      refName: worktree.refName,
      baseBranch: worktree.baseBranch,
      action: worktree.action,
      githubPrNumber: worktree.githubPrNumber,
      firstAgentContext: { prompt: params.initialPrompt },

      paseoHome: dependencies.paseoHome,
      worktreesRoot: dependencies.worktreesRoot,
    },
    createPaseoWorktree: dependencies.createPaseoWorktree,
  });
  return {
    resolvedCwd: createdWorktree.workspace.cwd,
    createdWorkspaceId: createdWorktree.workspace.workspaceId,
    createdWorktree,
  };
}

function requireAgentSubscriptions(
  dependencies: CreateAgentCommandDependencies,
): AgentSubscriptions {
  if (!dependencies.agentSubscriptions) throw new Error("Agent subscriptions are not configured");
  return dependencies.agentSubscriptions;
}

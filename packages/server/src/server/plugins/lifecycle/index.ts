import { validateBranchSlug } from "@getpaseo/protocol/branch-slug";
import {
  createLifecycleRegistration,
  pluginHookRegistry,
} from "@getpaseo/plugin/internal/lifecycle";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  serializeAgentTool,
  agentToolMetadataSchema,
  type SessionOpenWireRequest,
  type PluginAgentTools,
} from "../agent-tools.js";
import type { AgentToolDefinition } from "@getpaseo/plugin/server";
import type { AgentStreamEvent } from "../../agent/agent-sdk-types.js";
import { z } from "zod";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { CreateAgentRequestMessageSchema } from "@getpaseo/protocol/messages";
import {
  applyAdmissionStateToRequest,
  combineAdmissionDecisions,
  decisionHookParsers,
  parseAccessAdmitDecision,
  toAdmissionState,
  type CombinedAdmissionDenied,
  type CombinedAdmissionResult,
  type CombinedPermissionDecisionResult,
  type CombinedPolicyGateResult,
  type PluginDecisionHookName,
} from "../access-policy.js";
import type {
  PluginAccessAdmitRequest,
  PluginAccessInvitationRequest,
  PluginAccessPolicyChangeRequest,
  PluginAccount,
  PluginAgentMessageBeforeRequest,
  PluginCallOrigin,
  PluginHookAgent,
  PluginHookPayload,
  PluginHookContext,
  PluginLifecycleRegistration,
} from "@getpaseo/plugin/server";
import { toDaemonCaller } from "../../authorization/index.js";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import type {
  PluginArchiveWarning,
  PluginHookRequests,
  PluginHookWorkspace,
  PluginHookEvents,
} from "@getpaseo/plugin/server";
import { WorkspaceCreateRequestSchema } from "@getpaseo/protocol/messages";
import type { PersistedWorkspaceRecord } from "../../workspace-registry.js";

export type PluginWireBeforeRequests = Omit<PluginHookRequests, "agent.open.before"> & {
  "agent.open.before": SessionOpenWireRequest;
};

/** Session opens run through the plugin runtime's session attachments, which record each plugin's contribution. */
export type PluginLifecycleBeforeName = Exclude<
  keyof PluginWireBeforeRequests,
  "agent.open.before"
>;

const worktreeRequestFields = {
  repoRoot: z.string(),
  sourceCheckout: z.string(),
  branch: z.string().min(1),
  slug: z.string().refine((value) => validateBranchSlug(value).valid, "Invalid worktree slug"),
  path: z.string().min(1),
};
const changeRequestFields = {
  headRef: z.string().min(1),
  headRepositoryOwner: z.string().optional(),
  checkoutRefs: z
    .array(z.object({ remoteName: z.string().optional(), remoteRef: z.string() }))
    .optional(),
  pushRemoteUrl: z.string().optional(),
  trackOriginHead: z.boolean().optional(),
};
const worktreeBranchOffSchema = z
  .object({
    ...worktreeRequestFields,
    kind: z.literal("branch-off"),
    baseRef: z.string().min(1),
    startPoint: z.string().min(1).optional(),
  })
  .strip();
const worktreeCheckoutBranchSchema = z
  .object({
    ...worktreeRequestFields,
    kind: z.literal("checkout-branch"),
  })
  .strip();
const worktreeCheckoutChangeRequestSchema = z
  .object({
    ...worktreeRequestFields,
    ...changeRequestFields,
    kind: z.literal("checkout-change-request"),
    baseRef: z.string().min(1),
    forge: z.string(),
    changeRequestNumber: z.number().int().positive(),
    headRepository: z.string().optional(),
  })
  .strip();
const worktreeCheckoutGithubPrSchema = z
  .object({
    ...worktreeRequestFields,
    ...changeRequestFields,
    kind: z.literal("checkout-github-pr"),
    baseRef: z.string().min(1),
    githubPrNumber: z.number().int().positive(),
  })
  .strip();

const worktreeRequestSchemasByKind = {
  "branch-off": worktreeBranchOffSchema,
  "checkout-branch": worktreeCheckoutBranchSchema,
  "checkout-change-request": worktreeCheckoutChangeRequestSchema,
  "checkout-github-pr": worktreeCheckoutGithubPrSchema,
} as const;

const worktreeRequestSchema = z.discriminatedUnion("kind", [
  worktreeBranchOffSchema,
  worktreeCheckoutBranchSchema,
  worktreeCheckoutChangeRequestSchema,
  worktreeCheckoutGithubPrSchema,
]);

const launchWrapSchema = z
  .tuple([z.string().refine(isAbsolute, "wrap executable must be an absolute path")], z.string())
  .optional();

const sessionOpenCapabilitiesSchema = z
  .object({
    tools: z.boolean().optional(),
    disabledTools: z.array(z.string()).optional(),
    appendSystemPrompt: z.boolean().optional(),
    mcpServers: z.boolean().optional(),
  })
  .strip();

const beforeSchemas = {
  "worktree.create.before": worktreeRequestSchema,
  "agent.create.before": CreateAgentRequestMessageSchema.pick({
    config: true,
    env: true,
    metadata: true,
  })
    // A plugin built before the field may omit it from its result; it can't change it.
    .extend({ workspaceId: z.string().nullable().optional() })
    .strip(),
  "agent.prompt.before": z
    .object({ agentId: z.string(), provider: z.string(), model: z.string().nullable() })
    .strict(),
  "agent.open.before": z
    .object({
      agentId: z.string(),
      workspaceId: z.string().nullable(),
      provider: z.string(),
      cwd: z.string(),
      reason: z.enum(["create", "resume", "refresh", "import"]),
      purpose: z.enum(["interactive", "history"]),
      title: z.string().nullable(),
      // Optional so a plugin that returns its own object keeps working; omitted means unchanged.
      background: z.boolean().optional(),
      labels: z.record(z.string(), z.string()),
      // Optional so a plugin that returns its own object keeps working; omitted means unchanged.
      metadata: z.record(z.string(), z.custom<JsonValue>()).optional(),
      // Optional so a plugin that returns its own object keeps working; omitted means unchanged.
      capabilities: sessionOpenCapabilitiesSchema.optional(),
      appendSystemPrompt: z.array(z.string()).optional(),
      tools: z.array(agentToolMetadataSchema),
      env: z.record(z.string(), z.string()),
      mcpServers: CreateAgentRequestMessageSchema.shape.config.shape.mcpServers.unwrap(),
      wrap: launchWrapSchema,
    })
    .strip(),
  "workspace.create.before": WorkspaceCreateRequestSchema.omit({
    type: true,
    requestId: true,
  }).strip(),
  "terminal.create.before": z
    .object({
      workspaceId: z.string(),
      cwd: z.string(),
      source: z.enum(["client", "agent", "script", "worktree"]),
      name: z.string().nullable(),
      command: z.string().nullable(),
      args: z.array(z.string()),
      input: z.string().nullable(),
      env: z.record(z.string(), z.string()),
      wrap: launchWrapSchema,
    })
    .strip(),
  "command.run.before": z
    .object({
      workspaceId: z.string().nullable(),
      cwd: z.string(),
      purpose: z.enum(["setup", "teardown", "port"]),
      command: z.string(),
      env: z.record(z.string(), z.string()),
      wrap: launchWrapSchema,
    })
    .strip(),
};

const WORKTREE_RESULT_KEYS_BY_KIND = Object.fromEntries(
  Object.entries(worktreeRequestSchemasByKind).map(([kind, schema]) => [
    kind,
    new Set(Object.keys(schema.shape)),
  ]),
);
const BEFORE_RESULT_KEYS = {
  "agent.create.before": new Set(Object.keys(beforeSchemas["agent.create.before"].shape)),
  "agent.prompt.before": new Set(Object.keys(beforeSchemas["agent.prompt.before"].shape)),
  "agent.open.before": new Set(Object.keys(beforeSchemas["agent.open.before"].shape)),
  "workspace.create.before": new Set(Object.keys(beforeSchemas["workspace.create.before"].shape)),
  "terminal.create.before": new Set(Object.keys(beforeSchemas["terminal.create.before"].shape)),
  "command.run.before": new Set(Object.keys(beforeSchemas["command.run.before"].shape)),
};
const CAPABILITY_RESULT_KEYS = new Set(Object.keys(sessionOpenCapabilitiesSchema.shape));
const LAUNCH_CONTROL_HOOK_FIELDS = new Set([
  "wrap",
  "env",
  "mcpServers",
  "appendSystemPrompt",
  "tools",
]);

function checkUnknownKeys(
  label: string,
  value: unknown,
  allowedKeys: ReadonlySet<string>,
  options: { rejectLaunchControl?: boolean } = {},
): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  const unknown = Object.keys(value).filter((key) => !allowedKeys.has(key));
  if (unknown.length === 0) return;
  if (options.rejectLaunchControl) {
    const unsupportedControl = unknown.filter((key) => LAUNCH_CONTROL_HOOK_FIELDS.has(key));
    if (unsupportedControl.length > 0) {
      throw new Error(`${label} does not support ${unsupportedControl.join(", ")}`);
    }
  }
  console.warn(`[Plugins] ${label} ignored unknown fields: ${unknown.join(", ")}`);
}

function warnUnknownBeforeResultKeys(name: keyof PluginWireBeforeRequests, value: unknown): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  if (name === "worktree.create.before") {
    const kind = Reflect.get(value, "kind");
    if (typeof kind === "string" && Object.hasOwn(WORKTREE_RESULT_KEYS_BY_KIND, kind)) {
      checkUnknownKeys(`${name} (${kind})`, value, WORKTREE_RESULT_KEYS_BY_KIND[kind], {
        rejectLaunchControl: true,
      });
    }
    return;
  }
  checkUnknownKeys(name, value, BEFORE_RESULT_KEYS[name], { rejectLaunchControl: true });
  if (name === "agent.open.before") {
    checkUnknownKeys(
      "agent.open.before capabilities",
      Reflect.get(value, "capabilities"),
      CAPABILITY_RESULT_KEYS,
    );
  }
}

// Request fields a hook reads but can't change, with the error a changed one gets.
const readOnlyRequestFields = {
  "agent.prompt.before": {
    fields: Object.keys(beforeSchemas["agent.prompt.before"].shape),
    message: "agent.prompt.before hooks cannot change the request",
  },
  "terminal.create.before": {
    fields: ["workspaceId", "cwd", "source", "name", "command", "args", "input"],
    message: "terminal.create.before hooks can only change env and wrap",
  },
  "command.run.before": {
    fields: ["workspaceId", "cwd", "purpose", "command"],
    message: "command.run.before hooks can only change env and wrap",
  },
} as const;

function assertReadOnlyFields(name: string, input: unknown, result: unknown): void {
  if (!Object.hasOwn(readOnlyRequestFields, name)) return;
  const { fields, message } = readOnlyRequestFields[name as keyof typeof readOnlyRequestFields];
  const previous = input as Record<string, unknown>;
  const next = result as Record<string, unknown>;
  if (fields.some((field) => !isDeepStrictEqual(previous[field], next[field])))
    throw new Error(message);
}

type LaunchWrap = z.infer<typeof launchWrapSchema>;

/**
 * One wrap per operation: the first hook that selects a wrap owns it. A later hook may omit it or
 * repeat it; a different wrap fails, so two sandboxes never silently stack or replace each other.
 */
function keepSelectedWrap(name: string, previous: LaunchWrap, next: LaunchWrap): LaunchWrap {
  if (previous && next && !isDeepStrictEqual(previous, next)) {
    throw new Error(`${name} hooks cannot change a wrap an earlier hook selected`);
  }
  return previous ?? next;
}

function withWrap<Result extends object>(result: Result, wrap: LaunchWrap): Result {
  const { wrap: _replaced, ...rest } = result as Result & { wrap?: LaunchWrap };
  return (wrap ? { ...rest, wrap } : rest) as Result;
}

const sessionOpenLocalResultSchema = beforeSchemas["agent.open.before"]
  .extend({
    tools: z.array(
      z.custom<AgentToolDefinition>(
        (tool) =>
          typeof tool === "object" &&
          tool !== null &&
          "input" in tool &&
          "execute" in tool &&
          typeof tool.execute === "function",
      ),
    ),
  })
  .strip();

export interface PluginLifecycleEmitContext {
  account?: PluginAccount;
  origin?: PluginCallOrigin;
}

export type { PluginDecisionHookName };

export interface PluginLifecycle {
  hasHook?(name: keyof PluginHookEvents | PluginDecisionHookName): boolean;
  wait(
    name: "worktree.create.after",
    payload: PluginHookPayload<"worktree.create.after">,
    context?: PluginLifecycleEmitContext,
  ): Promise<void>;
  emit<Name extends keyof PluginHookEvents>(
    name: Name,
    event: PluginHookEvents[Name],
    context?: PluginLifecycleEmitContext,
  ): void;
  before<Name extends PluginLifecycleBeforeName>(
    name: Name,
    request: PluginWireBeforeRequests[Name],
    context?: PluginLifecycleEmitContext,
  ): Promise<PluginWireBeforeRequests[Name]>;
  checkAccessAdmitBefore?(
    request: PluginAccessAdmitRequest,
    context?: PluginLifecycleEmitContext,
  ): Promise<CombinedAdmissionResult | CombinedAdmissionDenied>;
  checkAccessPolicyBefore?(
    request: PluginAccessPolicyChangeRequest,
    context?: PluginLifecycleEmitContext,
  ): Promise<CombinedPolicyGateResult>;
  checkAccessInvitationBefore?(
    request: PluginAccessInvitationRequest,
    context?: PluginLifecycleEmitContext,
  ): Promise<CombinedPolicyGateResult>;
  evaluatePermissionBefore?(
    payload: PluginHookPayload<"agent.permission.before">,
    context?: PluginLifecycleEmitContext,
  ): Promise<CombinedPermissionDecisionResult>;
  checkAgentMessageBefore?(
    request: PluginAgentMessageBeforeRequest,
    context?: PluginLifecycleEmitContext,
  ): Promise<CombinedPolicyGateResult>;
}

export function validateBeforeRequest<Name extends keyof PluginWireBeforeRequests>(
  name: Name,
  value: unknown,
): PluginWireBeforeRequests[Name] {
  return beforeSchemas[name].parse(value) as PluginWireBeforeRequests[Name];
}

const archiveCheckResultSchema = z
  .object({
    warnings: z.array(
      z
        .object({
          message: z.string().refine((message) => message.trim().length > 0, "Expected a message"),
          code: z.string().optional(),
        })
        // Paseo attributes each warning to its plugin; a plugin cannot set `plugin` itself.
        .strip(),
    ),
  })
  .strip();

/** Reads what a `workspace.archive.before` check returned. Throws when the shape is wrong. */
export function validateArchiveCheckResult(value: unknown): { warnings: PluginArchiveWarning[] } {
  const parsed = archiveCheckResultSchema.safeParse(value);
  if (parsed.success) {
    return parsed.data;
  }
  const issues = parsed.error.issues
    .map((issue) => `${issue.path.join(".") || "result"}: ${issue.message}`)
    .join("; ");
  throw new Error(`workspace.archive.before returned an invalid result (${issues})`);
}

export function describeHookWorkspace(workspace: PersistedWorkspaceRecord): PluginHookWorkspace {
  return {
    id: workspace.workspaceId,
    projectId: workspace.projectId,
    cwd: workspace.cwd,
    name: workspace.title,
    archivedAt: workspace.archivedAt,
    untrusted: Boolean(workspace.untrustedSource),
    metadata: workspace.metadata,
  };
}

export function describeHookAgent(agent: {
  id: string;
  workspaceId?: string;
  provider: string;
  cwd: string;
  title?: string | null;
  background?: boolean;
  labels: Record<string, string>;
  metadata: Record<string, JsonValue>;
}): PluginHookAgent {
  return {
    id: agent.id,
    workspaceId: agent.workspaceId ?? null,
    parentAgentId: agent.labels[PARENT_AGENT_ID_LABEL] ?? null,
    provider: agent.provider,
    cwd: agent.cwd,
    title: agent.title ?? null,
    background: agent.background === true,
    metadata: agent.metadata,
  };
}

export function publishAgentStream(
  lifecycle: PluginLifecycle,
  agent: PluginHookAgent,
  event: AgentStreamEvent,
  context?: PluginLifecycleEmitContext,
): void {
  if (event.type === "turn_started") {
    lifecycle.emit("agent.turn.before", { agent, turnId: event.turnId ?? null }, context);
  } else if (event.type === "turn_completed") {
    lifecycle.emit(
      "agent.turn.after",
      {
        agent,
        turnId: event.turnId ?? null,
        outcome: { kind: "completed" },
      },
      context,
    );
  } else if (event.type === "turn_failed") {
    lifecycle.emit(
      "agent.turn.after",
      {
        agent,
        turnId: event.turnId ?? null,
        outcome: { kind: "failed", error: { message: event.error, code: event.code } },
      },
      context,
    );
  } else if (event.type === "turn_canceled") {
    lifecycle.emit(
      "agent.turn.after",
      {
        agent,
        turnId: event.turnId ?? null,
        outcome: { kind: "canceled", reason: event.reason },
      },
      context,
    );
  } else if (event.type === "permission_resolved") {
    lifecycle.emit(
      "agent.permission.after",
      {
        agent,
        requestId: event.requestId,
        resolution: event.resolution,
      },
      context,
    );
  }
}

type SessionOpenRequest = z.infer<(typeof beforeSchemas)["agent.open.before"]>;

function capabilitiesChanged(
  previous: SessionOpenRequest["capabilities"],
  next: SessionOpenRequest["capabilities"],
): boolean {
  if (next === undefined) return false;
  if (previous === undefined) return true;
  if (next.tools !== undefined && next.tools !== previous.tools) return true;
  if (
    next.disabledTools !== undefined &&
    !isDeepStrictEqual(previous.disabledTools, next.disabledTools)
  ) {
    return true;
  }
  if (
    next.appendSystemPrompt !== undefined &&
    next.appendSystemPrompt !== previous.appendSystemPrompt
  ) {
    return true;
  }
  if (next.mcpServers !== undefined && next.mcpServers !== previous.mcpServers) return true;
  return false;
}

// Omitted `background`, `metadata`, and `capabilities` mean unchanged, so a hook returning its own object keeps working.
function changesSessionOpenTarget(previous: SessionOpenRequest, next: SessionOpenRequest): boolean {
  return (
    previous.agentId !== next.agentId ||
    previous.workspaceId !== next.workspaceId ||
    previous.provider !== next.provider ||
    previous.cwd !== next.cwd ||
    previous.reason !== next.reason ||
    previous.purpose !== next.purpose ||
    previous.title !== next.title ||
    (next.background !== undefined && previous.background !== next.background) ||
    !isDeepStrictEqual(previous.labels, next.labels) ||
    (next.metadata !== undefined && !isDeepStrictEqual(previous.metadata, next.metadata)) ||
    capabilitiesChanged(previous.capabilities, next.capabilities)
  );
}

type WorktreeBeforeRequest = z.infer<(typeof beforeSchemas)["worktree.create.before"]>;

function validateWorktreeBeforeResult(
  previous: WorktreeBeforeRequest,
  next: WorktreeBeforeRequest,
): WorktreeBeforeRequest {
  if (previous.repoRoot !== next.repoRoot || previous.sourceCheckout !== next.sourceCheckout) {
    throw new Error("worktree.create.before hooks cannot change repoRoot or sourceCheckout");
  }
  if (previous.kind === "branch-off" && next.kind === "branch-off") {
    if (next.startPoint !== undefined && next.startPoint !== previous.startPoint) {
      throw new Error("worktree.create.before hooks cannot change startPoint");
    }
    if (next.startPoint === undefined && previous.startPoint !== undefined) {
      return { ...next, startPoint: previous.startPoint };
    }
  } else if (next.kind === "branch-off" && next.startPoint !== undefined) {
    throw new Error("worktree.create.before hooks cannot change startPoint");
  }
  return next;
}

export async function validateBeforeResult<Name extends keyof PluginWireBeforeRequests>(
  name: Name,
  input: PluginWireBeforeRequests[Name],
  output: unknown,
): Promise<PluginWireBeforeRequests[Name]> {
  const result = validateBeforeRequest(name, output);
  warnUnknownBeforeResultKeys(name, output);
  assertReadOnlyFields(name, input, result);
  if (name === "agent.open.before") {
    const previous = beforeSchemas["agent.open.before"].parse(input);
    const next = beforeSchemas["agent.open.before"].parse(result);
    if (changesSessionOpenTarget(previous, next)) {
      throw new Error(
        "agent.open.before hooks can only change env, tools, mcpServers, appendSystemPrompt, and wrap",
      );
    }
    return {
      ...withWrap(result, keepSelectedWrap(name, previous.wrap, next.wrap)),
      background: previous.background,
      metadata: previous.metadata,
      ...(previous.capabilities !== undefined ? { capabilities: previous.capabilities } : {}),
      ...(next.appendSystemPrompt === undefined && previous.appendSystemPrompt !== undefined
        ? { appendSystemPrompt: previous.appendSystemPrompt }
        : {}),
    };
  }
  if (name === "agent.create.before") {
    const previous = beforeSchemas["agent.create.before"].parse(input);
    const next = beforeSchemas["agent.create.before"].parse(result);
    if (previous.config.cwd !== next.config.cwd) {
      throw new Error("agent.create.before hooks cannot change the workspace directory");
    }
    if ((next.workspaceId ?? previous.workspaceId ?? null) !== (previous.workspaceId ?? null)) {
      throw new Error("agent.create.before hooks cannot change the workspace");
    }
    // Omitted means unchanged: the next hook sees what this one was handed.
    return {
      ...result,
      metadata: next.metadata ?? previous.metadata,
      workspaceId: previous.workspaceId ?? null,
    };
  }
  if (name === "workspace.create.before") {
    const previous = beforeSchemas["workspace.create.before"].parse(input);
    const next = beforeSchemas["workspace.create.before"].parse(result);
    // Omitted means unchanged; an explicit {} still replaces.
    return { ...result, metadata: next.metadata ?? previous.metadata };
  }
  if (name === "terminal.create.before" || name === "command.run.before") {
    const schema = beforeSchemas[name as "terminal.create.before" | "command.run.before"];
    const previous = schema.parse(input);
    const next = schema.parse(result);
    return withWrap(result, keepSelectedWrap(name, previous.wrap, next.wrap));
  }
  if (name === "worktree.create.before") {
    const previous = beforeSchemas["worktree.create.before"].parse(input);
    const next = beforeSchemas["worktree.create.before"].parse(result);
    return validateWorktreeBeforeResult(previous, next) as PluginWireBeforeRequests[Name];
  }
  return result;
}

type Handler = (input: unknown, context: PluginHookContext) => unknown;

export class PluginHookHandlers implements PluginLifecycleRegistration {
  private readonly handlers = new Map<string, Set<Handler>>();
  private readonly active = new Map<string, AbortController>();

  private readonly changed: () => void;

  private readonly agentTools: PluginAgentTools | undefined;

  constructor(changed: () => void, agentTools?: PluginAgentTools) {
    this.agentTools = agentTools;
    this.changed = changed;
    const registration = createLifecycleRegistration((name, handler) =>
      this.register(name, handler as Handler),
    );
    this.addHook = registration.addHook;
    this.on = registration.on;
    this.before = registration.before;
  }

  readonly addHook: PluginLifecycleRegistration["addHook"];
  readonly on: PluginLifecycleRegistration["on"];
  readonly before: PluginLifecycleRegistration["before"];

  catalog(): string[] {
    return [...this.handlers.keys()];
  }

  private async runAdmitBeforeHandlers(
    input: unknown,
    context: PluginHookContext,
    signal: AbortSignal,
  ): Promise<unknown[]> {
    const initial = input as { request: PluginAccessAdmitRequest };
    let currentRequest = initial.request;
    let state = toAdmissionState(currentRequest);
    const decisions: unknown[] = [];
    for (const handler of this.handlers.get("access.admit.before") ?? []) {
      signal.throwIfAborted();
      const result = await handler(structuredClone({ request: currentRequest }), context);
      const parsed = parseAccessAdmitDecision(result);
      if (parsed === undefined) continue;
      decisions.push(parsed);
      const combined = combineAdmissionDecisions(state, [parsed]);
      if (combined.kind === "deny") return decisions;
      state = combined;
      currentRequest = applyAdmissionStateToRequest(initial.request, combined);
    }
    return decisions;
  }

  async invoke(
    id: string,
    name: string,
    input: unknown,
    paseo: PluginHookContext["paseo"],
    caller?: PluginLifecycleEmitContext,
  ): Promise<unknown> {
    const controller = new AbortController();
    this.active.set(id, controller);
    const context: PluginHookContext = {
      paseo,
      signal: controller.signal,
      ...toDaemonCaller(caller),
    };
    try {
      if (name === "workspace.archive.before") {
        return await this.checkArchive(input, context);
      }
      if (name === "access.admit.before") {
        return await this.runAdmitBeforeHandlers(input, context, controller.signal);
      }
      if (Object.hasOwn(decisionHookParsers, name)) {
        const parse = decisionHookParsers[name as PluginDecisionHookName];
        const decisions: unknown[] = [];
        for (const handler of this.handlers.get(name) ?? []) {
          controller.signal.throwIfAborted();
          const result = await handler(structuredClone(input), context);
          const parsed = parse(result);
          if (parsed !== undefined) {
            decisions.push(parsed);
          }
        }
        return decisions;
      }
      if (Object.hasOwn(beforeSchemas, name)) {
        const hookName = name as keyof PluginHookRequests;
        if (hookName === "agent.open.before") {
          return await this.openSession(input, context);
        }
        let request = validateBeforeRequest(hookName, input);
        for (const handler of this.handlers.get(name) ?? []) {
          controller.signal.throwIfAborted();
          const result = await handler({ request: structuredClone(request) }, context);
          if (hookName === "agent.prompt.before" && result !== undefined) {
            throw new Error("agent.prompt.before hooks must return undefined");
          }
          if (result !== undefined) request = await validateBeforeResult(hookName, request, result);
        }
        return request;
      }
      for (const handler of this.handlers.get(name) ?? []) {
        controller.signal.throwIfAborted();
        try {
          await handler(structuredClone(input), context);
        } catch (error) {
          if (
            Object.hasOwn(pluginHookRegistry, name) &&
            pluginHookRegistry[name as keyof typeof pluginHookRegistry].waits
          )
            throw error;
          console.error(`Lifecycle hook ${name} failed`, error);
        }
      }
      return null;
    } finally {
      this.active.delete(id);
    }
  }

  // Checks are independent and only add warnings, so they run together. One failure fails the
  // plugin's whole check, so it aborts the others and reports once they have all settled.
  private async checkArchive(
    input: unknown,
    context: PluginHookContext,
  ): Promise<{ warnings: PluginArchiveWarning[] }> {
    const handlers = [...(this.handlers.get("workspace.archive.before") ?? [])];
    const failed = new AbortController();
    const signal = AbortSignal.any([context.signal, failed.signal]);
    const results = await Promise.allSettled(
      handlers.map(async (handler) => {
        try {
          const result = await handler(structuredClone(input), { ...context, signal });
          return result === undefined ? [] : validateArchiveCheckResult(result).warnings;
        } catch (error) {
          failed.abort(error);
          throw error;
        }
      }),
    );
    const warnings: PluginArchiveWarning[] = [];
    for (const result of results) {
      if (result.status === "rejected") {
        throw failed.signal.reason;
      }
      warnings.push(...result.value);
    }
    return { warnings };
  }

  private async openSession(
    input: unknown,
    context: PluginHookContext,
  ): Promise<SessionOpenWireRequest> {
    let request = validateBeforeRequest("agent.open.before", input);
    // Attaching replaces the session's definitions for later calls; calls already running finish. The daemon detaches
    // the session before an open that replaces the provider session.
    let tools: AgentToolDefinition[] = [];
    for (const handler of this.handlers.get("agent.open.before") ?? []) {
      context.signal.throwIfAborted();
      const cloned = structuredClone(request);
      if (cloned.capabilities) {
        if (cloned.capabilities.disabledTools) {
          Object.freeze(cloned.capabilities.disabledTools);
        }
        Object.freeze(cloned.capabilities);
      }
      const result = await handler({ request: { ...cloned, tools: [...tools] } }, context);
      if (result === undefined) continue;
      const local = sessionOpenLocalResultSchema.parse(result);
      warnUnknownBeforeResultKeys("agent.open.before", result);
      const metadata = local.tools.map(serializeAgentTool);
      request = await validateBeforeResult("agent.open.before", request, {
        ...local,
        tools: metadata,
      });
      tools = local.tools;
    }
    context.signal.throwIfAborted();
    if (request.purpose === "history") {
      request.tools = [];
      request.mcpServers = {};
      delete request.appendSystemPrompt;
    } else this.agentTools?.attach(request.agentId, tools);
    return request;
  }

  cancel(id: string): void {
    this.active.get(id)?.abort();
  }

  close(): void {
    for (const controller of this.active.values()) {
      controller.abort();
    }
    this.handlers.clear();
  }

  private register(name: string, handler: Handler): () => void {
    let handlers = this.handlers.get(name);
    if (!handlers) {
      handlers = new Set();
      this.handlers.set(name, handlers);
    }
    handlers.add(handler);
    this.changed();
    return () => {
      if (!handlers.delete(handler)) {
        return;
      }
      if (handlers.size === 0) {
        this.handlers.delete(name);
      }
      this.changed();
    };
  }
}

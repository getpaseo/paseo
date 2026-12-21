import {
  getAgentStreamEventTurnId,
  hasNextTurnPending,
  isReportAffectingToolCallStreamEvent,
  isTerminalTurnStreamEvent,
  type AgentStreamEvent,
} from "../agent-sdk-types.js";
import { selectLastAssistantMessage } from "../assistant-message.js";
import {
  createLegacyRemoteAdapter,
  isLegacyRemoteToken,
  resolveRemoteSettledToken,
} from "./internal/legacy-remote-compat.js";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { parentAddressLabels } from "@getpaseo/protocol/agent-labels";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import type {
  AgentActiveTurnBehavior,
  AgentSnapshotPayload,
  DaemonPermission,
} from "@getpaseo/protocol/messages";
import { resolveWorkspaceIsolation } from "@getpaseo/protocol/workspace-isolation";
import { randomUUID } from "node:crypto";
import { posix, win32 } from "node:path";
import { z } from "zod";
import {
  DaemonClient,
  DaemonConnectionError,
  type FetchAgentsEntry,
  type FetchWorkspacesEntry,
} from "@getpaseo/client/internal/daemon-client";
import type { DaemonTransportFactory } from "@getpaseo/client/internal/daemon-client-transport-types";
import type { HostDirectory } from "@getpaseo/protocol/hosts";
import type { ConnectedHosts } from "../../connected-hosts/index.js";
import { resolveRequiredProviderModel } from "../mcp-shared.js";
import {
  selectCompatAgentMcpList,
  selectCompatWorkspaceMcpList,
  toAgentMcpListItem,
  toWorkspaceMcpInspectPayload,
  toWorkspaceMcpListItem,
} from "../discovery-projections.js";
import { summarizeAgentActivity } from "../activity-curator.js";
import {
  inheritAgentBackground,
  inheritWorkspaceBackground,
  type BackgroundCaller,
} from "../create-agent/intent.js";
import { applyRecordPatch } from "../../record-patch.js";
import {
  PaseoToolInputError,
  type PaseoToolExecutionContext,
  type PaseoToolResult,
} from "../tools/types.js";
import type { AgentCallerPolicy } from "../agent-caller-policy.js";
import {
  describeSubscribedUpdates,
  TOP_LEVEL_QUEUED_PROMPT_GUIDANCE,
} from "../agent-messages/guidance.js";

export class HostOperationRejectedError extends Error {
  readonly code: unknown;
  constructor(error: unknown) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
    this.name = "HostOperationRejectedError";
    this.code = error instanceof Error && "code" in error ? error.code : undefined;
  }
}
function isAmbiguousPromptFailure(error: unknown): boolean {
  if (error instanceof DaemonConnectionError) return true;
  return error instanceof Error && error.message.startsWith("Timeout waiting for message");
}
export interface HostOperationContext extends PaseoToolExecutionContext {
  /** The calling agent as the remote host cannot see it; absent for callers with no agent. */
  remoteCaller?: {
    canSteer: boolean;
    isSubscribed: (resolvedAgentId: string) => boolean;
  };
}
export type HostOperation = (
  input: Record<string, unknown>,
  context: HostOperationContext,
) => Promise<PaseoToolResult>;
export interface HostOperations {
  createAgent: HostOperation;
  createWorkspace: HostOperation;
  listWorkspaces: HostOperation;
  inspectWorkspace: HostOperation;
  updateWorkspace: HostOperation;
  sendPrompt: HostOperation;
  getStatus: HostOperation;
  getActivity: HostOperation;
  listAgents: HostOperation;
}
/** Connection authority at the host boundary, independent of child lifecycle. */
export class HostObservationError extends Error {
  constructor(
    readonly reason: "connecting" | "unreachable" | "removed",
    cause?: unknown,
  ) {
    super(`Host observation ${reason}`, { cause });
    this.name = "HostObservationError";
  }
}
export { isLegacyRemoteToken, resolveRemoteSettledToken };

export interface HostObservationHandle {
  current: AgentSnapshotPayload | null;
  /**
   * Reads the last assistant message for a specific settled turn strictly as enrichment.
   * Bound to this observation's adapter state and lifetime; never decides whether a turn settled.
   */
  readTurnReply(turnId: string | null, signal: AbortSignal): Promise<string | null>;
  release(): Promise<void>;
}

export interface HostObservation {
  /**
   * Subscribes to live frames and returns the current snapshot, a turn-scoped reply reader,
   * and a release handle. Frames reach `handler` in order; `current` is never older than a
   * frame already delivered.
   */
  observe(
    agentId: string,
    handler: (snapshot: AgentSnapshotPayload | null, event?: AgentStreamEvent) => void,
    signal: AbortSignal,
    onError: (error: unknown) => void,
  ): Promise<HostObservationHandle>;
}
export interface ToolHosts {
  directory(): Promise<HostDirectory>;
  use<T>(
    serverId: string,
    action: (client: DaemonClient) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
}

/**
 * Routes MCP tool calls to connected hosts with the caller's authority. The destination then
 * bounds it further by its admission of the link. Agent MCP holds every permission; MCP Server
 * passes the permissions of the caller's credential (or default permissions when auth is off).
 */
export function createToolHosts(
  hosts: Pick<ConnectedHosts, "list" | "openRoute">,
  permissions: readonly DaemonPermission[],
): ToolHosts {
  return {
    directory: () => hosts.list(),
    async use(serverId, action, signal) {
      const lifetime = new AbortController();
      let routeFailure: unknown;
      const transportFactory: DaemonTransportFactory = () => {
        const opens = new Set<() => void>();
        const closes = new Set<(event?: unknown) => void>();
        const errors = new Set<(event: unknown) => void>();
        const messages = new Set<(data: unknown, binary: boolean) => void>();
        let closed = false;
        let route: Awaited<ReturnType<ConnectedHosts["openRoute"]>> | undefined;
        void hosts
          .openRoute({
            serverId,
            scopeId: randomUUID(),
            sourceId: "mcp",
            originSessionId: "mcp",
            permissions,
            signal: signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal,
            frame: (data) => {
              for (const listener of messages) listener(data, typeof data !== "string");
            },
            ended: (code, message) => {
              for (const listener of errors)
                listener(Object.assign(new Error(message), { code, serverId }));
              for (const listener of closes) listener();
            },
          })
          .then((opened) => {
            route = opened;
            if (closed) opened.close();
            else for (const listener of opens) listener();
            return undefined;
          })
          .catch((error) => {
            routeFailure = error;
            for (const listener of errors) listener(error);
            for (const listener of closes) listener(error);
          });
        return {
          send: (data) => {
            if (!route) throw new Error("Host route is not open");
            route.send(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
          },
          close: () => {
            closed = true;
            route?.close();
          },
          onOpen: (listener) => {
            opens.add(listener);
            return () => opens.delete(listener);
          },
          onClose: (listener) => {
            closes.add(listener);
            return () => closes.delete(listener);
          },
          onError: (listener) => {
            errors.add(listener);
            return () => errors.delete(listener);
          },
          onMessage: (listener) => {
            messages.add(listener);
            return () => messages.delete(listener);
          },
        };
      };
      const client = new DaemonClient({
        url: "ws://host-route/ws",
        clientId: randomUUID(),
        capabilities: { [CLIENT_CAPS.projectlessWorkspaces]: true },
        transportFactory,
        reconnect: { enabled: false },
      });
      const stop = () => void client.close();
      signal?.addEventListener("abort", stop, { once: true });
      try {
        signal?.throwIfAborted();
        await client.connect().catch((error) => {
          // The action has not run; no application request could have been transmitted.
          throw new HostOperationRejectedError(routeFailure ?? error);
        });
        return await action(client);
      } finally {
        signal?.removeEventListener("abort", stop);
        lifetime.abort();
        await client.close();
      }
    },
  };
}

const remoteCreate = z
  .object({
    provider: z.string().min(1),
    title: z.string().trim().min(1).max(60),
    initialPrompt: z.string().min(1),
    workspaceId: z.string().min(1),
    labels: z.record(z.string(), z.string()).optional(),
    detached: z.boolean().optional(),
    subscribe: z.boolean().optional(),
    background: z.boolean().optional(),
    idempotencyKey: z.string().optional(),
    settings: z
      .object({
        modeId: z.string().optional(),
        thinkingOptionId: z.string().optional(),
        features: z.record(z.string(), z.unknown()).optional(),
      })
      .optional(),
  })
  .strict();
const result = (structuredContent: unknown): PaseoToolResult => ({
  content: [],
  structuredContent,
});

interface ParsedListAgentsArgs {
  query?: string;
  workspaceId?: string;
  cwd?: string;
  statuses?: AgentSnapshotPayload["status"][];
  labels?: Record<string, string>;
  hasLabels: boolean;
  includeArchived: boolean;
  includeBackground: boolean;
  limit: number;
}

interface ParsedListWorkspacesArgs {
  query?: string;
  projectId?: string;
  cwd?: string;
  includeBackground: boolean;
  limit: number;
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseListAgentsArgs(args: Record<string, unknown>): ParsedListAgentsArgs {
  const labels = args.labels as Record<string, string> | undefined;
  return {
    query: normalizeOptionalString(args.query),
    workspaceId: normalizeOptionalString(args.workspaceId),
    cwd: normalizeOptionalString(args.cwd),
    statuses: args.statuses as AgentSnapshotPayload["status"][] | undefined,
    labels,
    hasLabels: Boolean(labels && Object.keys(labels).length > 0),
    includeArchived: args.includeArchived === true,
    includeBackground: args.includeBackground === true,
    limit: typeof args.limit === "number" ? args.limit : 20,
  };
}

function parseListWorkspacesArgs(args: Record<string, unknown>): ParsedListWorkspacesArgs {
  return {
    query: normalizeOptionalString(args.query),
    projectId: normalizeOptionalString(args.projectId),
    cwd: normalizeOptionalString(args.cwd),
    includeBackground: args.includeBackground === true,
    limit: typeof args.limit === "number" ? args.limit : 20,
  };
}

async function fetchRemoteAgentsDirect(client: DaemonClient, parsed: ParsedListAgentsArgs) {
  const filter: Record<string, unknown> = { includeArchived: parsed.includeArchived };
  if (parsed.query) filter.query = parsed.query;
  if (parsed.workspaceId) filter.workspaceId = parsed.workspaceId;
  if (parsed.cwd) filter.cwd = parsed.cwd;
  if (parsed.statuses?.length) filter.statuses = parsed.statuses;
  if (parsed.hasLabels && parsed.labels) filter.labels = parsed.labels;
  if (parsed.includeBackground) filter.includeBackground = true;

  const response = await client.fetchAgents({
    ...(parsed.includeBackground ? { includeBackground: true } : {}),
    order: "attention",
    filter,
    page: { limit: parsed.limit },
  });
  return {
    agents: response.entries.map((entry) => toAgentMcpListItem(entry.agent)),
    totalCount: response.pageInfo.totalCount ?? response.entries.length,
    hasMore: response.pageInfo.hasMore,
  };
}

function assertCompatRemoteCwdFilter(cwd: string | undefined): void {
  if (!cwd) return;
  if (!posix.isAbsolute(cwd) && !win32.isAbsolute(cwd)) {
    throw new PaseoToolInputError(
      "Home-relative or relative cwd filters require a destination daemon with discoveryQuery support; pass an absolute path on the target host.",
    );
  }
}

async function fetchAllCompatAgents(
  client: DaemonClient,
  parsed: ParsedListAgentsArgs,
): Promise<FetchAgentsEntry[]> {
  assertCompatRemoteCwdFilter(parsed.cwd);
  const filter: Record<string, unknown> = { includeArchived: parsed.includeArchived };
  if (parsed.statuses?.length) filter.statuses = parsed.statuses;
  if (parsed.hasLabels && parsed.labels) filter.labels = parsed.labels;
  if (parsed.includeBackground) filter.includeBackground = true;

  const collected: FetchAgentsEntry[] = [];
  let cursor: string | undefined;
  do {
    const response = await client.fetchAgents({
      ...(parsed.includeBackground ? { includeBackground: true } : {}),
      filter,
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    collected.push(...response.entries);
    cursor = response.pageInfo.hasMore ? (response.pageInfo.nextCursor ?? undefined) : undefined;
  } while (cursor);
  return collected;
}

async function fetchRemoteWorkspacesDirect(client: DaemonClient, parsed: ParsedListWorkspacesArgs) {
  const filter: Record<string, unknown> = {};
  if (parsed.query) filter.query = parsed.query;
  if (parsed.projectId) filter.projectId = parsed.projectId;
  if (parsed.cwd) filter.cwd = parsed.cwd;
  if (parsed.includeBackground) filter.includeBackground = true;

  const response = await client.fetchWorkspaces({
    ...(parsed.includeBackground ? { includeBackground: true } : {}),
    filter,
    page: { limit: parsed.limit },
  });
  return {
    workspaces: response.entries.map(toWorkspaceMcpListItem),
    totalCount: response.pageInfo.totalCount ?? response.entries.length,
    hasMore: response.pageInfo.hasMore,
  };
}

async function fetchAllCompatWorkspaces(
  client: DaemonClient,
  parsed: ParsedListWorkspacesArgs,
): Promise<FetchWorkspacesEntry[]> {
  assertCompatRemoteCwdFilter(parsed.cwd);
  // Request background workspaces when searching by query on hosts that support them so exact ID
  // lookups can match background rows before client-side visibility filtering runs.
  const requestBackground =
    parsed.includeBackground || (Boolean(parsed.query) && client.supportsBackgroundWorkspaces());
  const filter: Record<string, unknown> = {};
  if (parsed.projectId) filter.projectId = parsed.projectId;
  if (requestBackground) filter.includeBackground = true;

  const collected: FetchWorkspacesEntry[] = [];
  let cursor: string | undefined;
  do {
    const response = await client.fetchWorkspaces({
      ...(requestBackground ? { includeBackground: true } : {}),
      filter,
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    collected.push(...response.entries);
    cursor = response.pageInfo.hasMore ? (response.pageInfo.nextCursor ?? undefined) : undefined;
  } while (cursor);
  return collected;
}

export function createHostResolver(input: {
  serverId: string;
  local: HostOperations;
  hosts: () => ToolHosts;
  callerAgentId?: string;
  /** The destination can't see the caller, so its background and mode defaults resolve before routing. */
  caller: () => (BackgroundCaller & { provider: string; currentModeId: string | null }) | null;
  callerPolicy: Pick<AgentCallerPolicy, "assertMutableLabels">;
  lockedCwd?: string;
}) {
  return {
    directory: () => input.hosts().directory(),
    async use<T>(
      serverId: string | undefined,
      action: (host: HostOperations) => Promise<T>,
    ): Promise<T> {
      const destination = serverId ?? input.serverId;
      if (destination === input.serverId) return action(input.local);
      if (input.lockedCwd)
        throw new Error("This caller is restricted to its local working directory");
      return input.hosts().use(destination, async (client) =>
        action({
          async createAgent(args) {
            const parsed = remoteCreate.parse(args);
            const { provider, model } = resolveRequiredProviderModel(parsed.provider);
            input.callerPolicy.assertMutableLabels(parsed.labels);
            const caller = input.caller();
            // Same-provider children inherit the caller's mode, as they would on the same host.
            const modeId =
              parsed.settings?.modeId ??
              (caller?.provider === provider ? (caller.currentModeId ?? undefined) : undefined);
            const workspace = await client.findWorkspace(parsed.workspaceId);
            if (!workspace) throw new Error(`Workspace ${parsed.workspaceId} not found`);
            const detached = parsed.detached === true;
            const labels = {
              ...parsed.labels,
              ...(input.callerAgentId && !detached
                ? parentAddressLabels({ agentId: input.callerAgentId, serverId: input.serverId })
                : {}),
            };
            const snapshot = await client.createAgent({
              config: {
                provider,
                model,
                cwd: workspace.workspaceDirectory,
                title: parsed.title,
                modeId,
                thinkingOptionId: parsed.settings?.thinkingOptionId,
                featureValues: parsed.settings?.features,
              },
              workspaceId: parsed.workspaceId,
              // Older hosts reject any background with a workspaceId, so a visible create omits it.
              ...(inheritAgentBackground(parsed.background, caller) ? { background: true } : {}),
              labels,
              initialPrompt: parsed.initialPrompt,
              idempotencyKey: parsed.idempotencyKey,
            });
            return result({
              agentId: snapshot.id,
              type: snapshot.provider,
              status: snapshot.status,
              cwd: snapshot.cwd,
              workspaceId: snapshot.workspaceId,
              currentModeId: snapshot.currentModeId,
              availableModes: snapshot.availableModes,
              detached,
            });
          },
          async sendPrompt(args, context) {
            const requestedId = args.agentId as string;
            const agent = (
              await client.fetchAgent(requestedId).catch((error) => {
                // Snapshot preflight precedes sendMessage, so failure is definitely unsent.
                throw new HostOperationRejectedError(error);
              })
            )?.agent;
            if (!agent)
              throw new HostOperationRejectedError(new Error(`Agent ${requestedId} not found`));
            const agentId = agent.id;
            // Human sends retain the established mode RPC on older connected hosts.
            // Agent sends apply their requested mode when the recipient dispatches the batch.
            if (!input.callerAgentId && args.sessionMode !== undefined) {
              await client.setAgentMode(agentId, args.sessionMode as string);
            }
            const receipt = await client
              .sendMessage(agentId, args.prompt as string, {
                sessionMode: input.callerAgentId
                  ? (args.sessionMode as string | undefined)
                  : undefined,
                sourceAgentId: input.callerAgentId,
                sourceAgentServerId: input.callerAgentId ? input.serverId : undefined,
                activeTurnBehavior: args.activeTurnBehavior as AgentActiveTurnBehavior | undefined,
              })
              .catch((error) => {
                if (isAmbiguousPromptFailure(error)) throw error;
                throw new HostOperationRejectedError(error);
              });
            const remoteCaller = input.callerAgentId ? context.remoteCaller : undefined;
            const subscribed = remoteCaller?.isSubscribed(agentId) ?? false;
            const subscriptionGuidance =
              remoteCaller && subscribed
                ? `You are subscribed to this agent and will be notified when it settles, errors, needs input, or closes while active. ${describeSubscribedUpdates(remoteCaller.canSteer)}`
                : "You are not subscribed to this agent and will not be notified automatically. Call subscribe_agent if you want lifecycle updates.";
            // COMPAT(agentActiveTurnBehaviors): added in v0.17.2, remove after
            // 2027-05-22 once connected-host floor >= v0.17.2. Older hosts return no guidance.
            const queuedGuidance = input.callerAgentId
              ? `${receipt.guidance ?? "Queued for delivery after the current turn ends."} ${subscriptionGuidance}`
              : TOP_LEVEL_QUEUED_PROMPT_GUIDANCE;
            const dispatchedGuidance = input.callerAgentId
              ? `Dispatch acknowledged. ${subscriptionGuidance}`
              : "Dispatch acknowledged. Observe completion using get_agent_status/get_agent_activity or SDK/RPC subscriptions and wait APIs.";
            return result({
              success: true,
              ...receipt,
              status: agent.status,
              subscribed,
              guidance: receipt.deliveryStatus === "queued" ? queuedGuidance : dispatchedGuidance,
            });
          },
          async getStatus(args) {
            const agent = (await client.fetchAgent(args.agentId as string))?.agent;
            if (!agent) throw new Error(`Agent ${args.agentId} not found`);
            return result({ status: agent.status, snapshot: agent });
          },
          async getActivity(args) {
            const requestedId = args.agentId as string;
            const limit = args.limit as number | undefined;
            const agent = (await client.fetchAgent(requestedId))?.agent;
            if (!agent) throw new Error(`Agent ${requestedId} not found`);
            const timeline = await client.fetchAgentTimeline(agent.id, {
              direction: "tail",
              limit: limit ?? 0,
            });
            return result({
              agentId: agent.id,
              ...summarizeAgentActivity(
                timeline.entries.map((entry) => entry.item),
                limit,
              ),
              currentModeId: agent.currentModeId,
            });
          },
          async listAgents(args) {
            const parsed = parseListAgentsArgs(args);

            if (client.getLastServerInfoMessage()?.features?.discoveryQuery === true) {
              return result(await fetchRemoteAgentsDirect(client, parsed));
            }

            // COMPAT(discoveryQuery): added in v0.20.x, remove fallback after 2027-06-06.
            const collected = await fetchAllCompatAgents(client, parsed);
            return result(selectCompatAgentMcpList(collected, parsed));
          },
          async listWorkspaces(args) {
            const parsed = parseListWorkspacesArgs(args);

            if (client.getLastServerInfoMessage()?.features?.discoveryQuery === true) {
              return result(await fetchRemoteWorkspacesDirect(client, parsed));
            }

            // COMPAT(discoveryQuery): added in v0.20.x, remove fallback after 2027-06-06.
            const collected = await fetchAllCompatWorkspaces(client, parsed);
            return result(selectCompatWorkspaceMcpList(collected, parsed));
          },
          async inspectWorkspace(args) {
            const workspaceId = typeof args.workspaceId === "string" ? args.workspaceId.trim() : "";
            if (!workspaceId) {
              throw new PaseoToolInputError("workspaceId is required when targeting a remote host");
            }
            const workspace =
              client.getLastServerInfoMessage()?.features?.discoveryQuery === true
                ? await client.fetchWorkspace(workspaceId)
                : // COMPAT(discoveryQuery): added in v0.20.x, remove fallback after 2027-06-06.
                  await client.findWorkspace(workspaceId);
            if (!workspace) {
              throw new PaseoToolInputError(`Workspace ${workspaceId} not found`);
            }
            return result(toWorkspaceMcpInspectPayload(workspace));
          },
          async createWorkspace(args) {
            const response = await client.createWorkspace({
              source: buildRemoteWorkspaceSource(args),
              title: args.title as string | undefined,
              ...(args.metadata !== undefined
                ? {
                    metadata: applyRecordPatch<JsonValue>(
                      {},
                      args.metadata as Record<string, JsonValue>,
                    ),
                  }
                : {}),
              background: inheritWorkspaceBackground(
                args.background as boolean | undefined,
                input.caller(),
              ),
            });
            if (response.error || !response.workspace)
              throw new Error(response.error ?? "Workspace creation failed");
            return result(workspaceSummary(response.workspace));
          },
          async updateWorkspace(args) {
            const workspaceId = typeof args.workspaceId === "string" ? args.workspaceId.trim() : "";
            if (!workspaceId) {
              throw new PaseoToolInputError("workspaceId is required when targeting a remote host");
            }
            const title = args.title as string | null | undefined;
            const metadata = args.metadata as Record<string, JsonValue> | undefined;
            if (title === undefined && metadata === undefined) {
              throw new PaseoToolInputError(
                "Specify at least one field to update: title or metadata",
              );
            }
            // Apply metadata first so a host without entityMetadata fails before touching title.
            if (metadata !== undefined) {
              await client.setWorkspaceMetadata(workspaceId, metadata);
            }
            if (title !== undefined) {
              await client.setWorkspaceTitle(workspaceId, title);
            }
            const updated = await client.findWorkspace(workspaceId);
            if (!updated) throw new PaseoToolInputError(`Workspace ${workspaceId} not found`);
            return result(workspaceSummary(updated));
          },
        }),
      );
    },
  };
}
function buildRemoteWorkspaceSource(args: Record<string, unknown>) {
  const isolation = z.enum(["local", "worktree", "managed"]).parse(args.isolation);
  if (isolation === "managed") {
    if (args.path !== undefined) {
      throw new PaseoToolInputError("path cannot be set when isolation is managed");
    }
    if (args.projectId !== undefined) {
      throw new PaseoToolInputError("projectId cannot be set when isolation is managed");
    }
    if (
      args.mode !== undefined ||
      args.worktreeSlug !== undefined ||
      args.branchName !== undefined ||
      args.baseBranch !== undefined ||
      args.branch !== undefined ||
      args.prNumber !== undefined ||
      args.forge !== undefined
    ) {
      throw new PaseoToolInputError("Worktree options require isolation worktree");
    }
    return { kind: "managed_directory" as const };
  }
  const path = z.string().min(1).parse(args.path);
  if (isolation === "local") {
    return {
      kind: "directory" as const,
      path,
      projectId: args.projectId as string | undefined,
    };
  }
  if (args.mode === "branch-off" && args.prNumber !== undefined) {
    // As on the local host: branching off a pull request is the app's, not this tool's.
    throw new Error("branch, prNumber, and forge require a checkout mode");
  }
  return {
    kind: "worktree" as const,
    cwd: path,
    projectId: args.projectId as string | undefined,
    // A pull request with no mode is checked out, as it was before a pull request could be branched off.
    action:
      args.mode === "branch-off" || (args.mode === undefined && args.prNumber === undefined)
        ? ("branch-off" as const)
        : ("checkout" as const),
    baseBranch: args.baseBranch as string | undefined,
    branchName: args.branchName as string | undefined,
    refName: args.branch as string | undefined,
    githubPrNumber: args.prNumber as number | undefined,
    worktreeSlug: args.worktreeSlug as string | undefined,
  };
}

function workspaceSummary(workspace: FetchWorkspacesEntry) {
  return {
    workspaceId: workspace.id,
    projectId: workspace.projectId,
    cwd: workspace.workspaceDirectory,
    isolation: resolveWorkspaceIsolation(workspace),
    kind: workspace.workspaceKind === "checkout" ? "local_checkout" : workspace.workspaceKind,
    title: workspace.title,
    background: workspace.background,
    metadata: workspace.metadata ?? {},
  };
}

function remoteSnapshotWaitingOn(snapshot: AgentSnapshotPayload): number {
  // COMPAT(localWaitingOn): added in v0.22.0, remove after 2027-06-14 once connected-host floor >= v0.22.0.
  return snapshot.localWaitingOn ?? snapshot.waitingOn ?? 0;
}

export function isRemoteSnapshotActive(snapshot: AgentSnapshotPayload): boolean {
  return (
    snapshot.status === "running" ||
    snapshot.status === "initializing" ||
    remoteSnapshotWaitingOn(snapshot) > 0 ||
    snapshot.pendingPermissions.length > 0
  );
}

function shouldForwardRemoteUpsert(
  prev: AgentSnapshotPayload | null,
  snapshot: AgentSnapshotPayload,
): boolean {
  const parentLabelsChanged =
    prev !== null &&
    (prev.labels["paseo.parent-agent-id"] !== snapshot.labels["paseo.parent-agent-id"] ||
      prev.labels["paseo.parent-server-id"] !== snapshot.labels["paseo.parent-server-id"]);
  const activityChanged =
    isRemoteSnapshotActive(snapshot) || (prev !== null && isRemoteSnapshotActive(prev));
  const settledTurnChanged =
    typeof snapshot.lastSettledTurnId === "string" &&
    snapshot.lastSettledTurnId !== prev?.lastSettledTurnId;
  return Boolean(
    snapshot.archivedAt ||
    parentLabelsChanged ||
    snapshot.status === "error" ||
    activityChanged ||
    settledTurnChanged,
  );
}

const REMOTE_LAST_MESSAGE_PAGE_LIMIT = 20;
const REMOTE_LAST_MESSAGE_MAX_PAGES = 10;

function resolveScopedTurnId(
  entries: readonly { turnId?: string }[],
  turnId: string | undefined,
): string | undefined {
  if (!turnId) return undefined;
  // Older destinations without turnId stamps on rows use an unscoped lookup.
  if (entries.length > 0 && !entries.some((entry) => entry.turnId !== undefined)) {
    return undefined;
  }
  return turnId;
}

function passedScopedTurn(
  entries: readonly { turnId?: string }[],
  scopedTurnId: string | undefined,
  seenRequestedTurn: boolean,
): boolean {
  return Boolean(
    scopedTurnId && seenRequestedTurn && entries.length > 0 && entries[0]?.turnId !== scopedTurnId,
  );
}

async function readRemoteTurnReply(
  client: DaemonClient,
  agentId: string,
  turnId: string | null,
  signal: AbortSignal,
): Promise<string | null> {
  signal.throwIfAborted();
  try {
    let page = await client.fetchAgentTimeline(agentId, {
      direction: "tail",
      limit: REMOTE_LAST_MESSAGE_PAGE_LIMIT,
    });
    const collected = [...page.entries];
    const scopedTurnId = resolveScopedTurnId(page.entries, turnId ?? undefined);
    let seenRequestedTurn =
      scopedTurnId !== undefined && page.entries.some((entry) => entry.turnId === scopedTurnId);

    let selected = selectLastAssistantMessage(collected, scopedTurnId);
    let pages = 1;
    while (
      !selected.complete &&
      page.hasOlder &&
      page.startCursor &&
      pages < REMOTE_LAST_MESSAGE_MAX_PAGES &&
      !passedScopedTurn(page.entries, scopedTurnId, seenRequestedTurn)
    ) {
      signal.throwIfAborted();
      page = await client.fetchAgentTimeline(agentId, {
        direction: "before",
        cursor: page.startCursor,
        limit: REMOTE_LAST_MESSAGE_PAGE_LIMIT,
      });
      collected.unshift(...page.entries);
      seenRequestedTurn ||=
        scopedTurnId !== undefined && page.entries.some((entry) => entry.turnId === scopedTurnId);
      selected = selectLastAssistantMessage(collected, scopedTurnId);
      pages++;
    }

    return selected.text;
  } catch (error) {
    if (signal.aborted || error instanceof DaemonConnectionError) throw error;
    // If the remote agent was deleted between settlement and enrichment read, return null cleanly.
    const recheck = await client.fetchAgent(agentId);
    if (!recheck?.agent) {
      return null;
    }
    throw error;
  }
}

function createAbortPromise(signal: AbortSignal): { promise: Promise<never>; cleanup: () => void } {
  let onAbort!: () => void;
  const promise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  void promise.catch(() => undefined);
  return {
    promise,
    cleanup: () => signal.removeEventListener("abort", onAbort),
  };
}

function remoteObservation(client: DaemonClient): HostObservation {
  return {
    async observe(agentId, handler, signal, onError) {
      signal.throwIfAborted();
      let ready = false;
      let disconnectError: DaemonConnectionError | null = null;
      let rejectBootstrap!: (error: DaemonConnectionError) => void;
      const disconnected = new Promise<never>((_resolve, reject) => {
        rejectBootstrap = reject;
      });
      void disconnected.catch(() => undefined);
      const aborted = createAbortPromise(signal);
      const raceBootstrap = <T>(operation: Promise<T>): Promise<T> =>
        Promise.race([operation, disconnected, aborted.promise]);

      // Routed clients disable reconnect, so OwnedSubscriptions.disconnected() clears
      // remote IDs without calling observer.error() or rejecting pending ready promises.
      const unsubscribeConnectionStatus = client.subscribeConnectionStatus((state) => {
        if (signal.aborted || disconnectError) return;
        if (state.status !== "disconnected" && state.status !== "disposed") return;
        const reason =
          state.status === "disconnected"
            ? (state.reason ?? "Remote host observation connection closed")
            : "Remote host observation client disposed";
        disconnectError = new DaemonConnectionError(reason, "DAEMON_CONNECTION_LOST");
        rejectBootstrap(disconnectError);
        if (ready) onError(disconnectError);
      });

      let observation: ReturnType<DaemonClient["observeTimeline"]> | undefined;
      let agentsObservation: ReturnType<DaemonClient["observeAgents"]> | undefined;
      let unsubscribe: (() => void) | undefined;
      let unsubscribeAgentUpdates: (() => void) | undefined;

      const release = async () => {
        aborted.cleanup();
        unsubscribeConnectionStatus();
        unsubscribe?.();
        unsubscribeAgentUpdates?.();
        await Promise.allSettled([
          ...(observation ? [observation.release()] : []),
          ...(agentsObservation ? [agentsObservation.release()] : []),
        ]);
      };

      try {
        // 1. Detect modern vs legacy destination before subscribing so mode is known up front.
        const initialProbe = (await raceBootstrap(client.fetchAgent(agentId)))?.agent ?? null;
        if (disconnectError) throw disconnectError;
        signal.throwIfAborted();
        const legacy =
          initialProbe !== null && initialProbe.lastSettledTurnId === undefined
            ? createLegacyRemoteAdapter()
            : null;

        const adaptSnapshot = (snapshot: AgentSnapshotPayload | null) =>
          legacy ? legacy.adaptSnapshot(snapshot, isRemoteSnapshotActive) : snapshot;
        const adaptEvent = (
          event: AgentStreamEvent | undefined,
          snapshot: AgentSnapshotPayload | null,
        ) => (legacy ? legacy.adaptEvent(event, snapshot) : event);

        // 2. Subscribe and forward frames in ingress order so report attribution keeps exact timing.
        let lastAgentSnapshot: AgentSnapshotPayload | null = null;
        let upsertVersion = 0;
        const pendingPermissionFetches = new Set<string>();
        let pendingDispatches = 0;
        let dispatchChain: Promise<void> = Promise.resolve();
        const dispatchOrdered = (task: () => void | Promise<void>) => {
          if (pendingDispatches === 0) {
            const pending = task();
            if (!pending) return;
            pendingDispatches += 1;
            dispatchChain = pending.finally(() => {
              pendingDispatches -= 1;
            });
            return;
          }
          pendingDispatches += 1;
          dispatchChain = dispatchChain
            .then(() => {
              if (signal.aborted || disconnectError) return undefined;
              return task();
            })
            .finally(() => {
              pendingDispatches -= 1;
            });
        };

        const fetchAndForward = (event: AgentStreamEvent) => {
          const permissionRequestId =
            event.type === "permission_requested" ? event.request.id : undefined;
          if (permissionRequestId) pendingPermissionFetches.add(permissionRequestId);
          // Start fetch immediately on ingress, but serialize delivery on dispatchChain to preserve order.
          const fetchResult = client.fetchAgent(agentId).then(
            (response) => ({ ok: true as const, response }),
            (error: unknown) => ({ ok: false as const, error }),
          );
          dispatchOrdered(async () => {
            const outcome = await fetchResult;
            if (signal.aborted || disconnectError) {
              if (permissionRequestId) pendingPermissionFetches.delete(permissionRequestId);
              return;
            }
            if (!outcome.ok) {
              if (permissionRequestId) pendingPermissionFetches.delete(permissionRequestId);
              onError(outcome.error);
              return;
            }
            const snapshot = adaptSnapshot(outcome.response?.agent ?? null);
            lastAgentSnapshot = snapshot;
            if (permissionRequestId) {
              const stillPendingInStream = pendingPermissionFetches.delete(permissionRequestId);
              const stillPendingInSnapshot =
                snapshot?.pendingPermissions.some((req) => req.id === permissionRequestId) ?? false;
              if (!stillPendingInStream || !stillPendingInSnapshot) return;
            }
            handler(snapshot, adaptEvent(event, snapshot));
          });
        };

        observation = client.observeTimeline([agentId], { signal });
        agentsObservation = client.observeAgents({
          ...(client.supportsBackgroundWorkspaces() ? { includeBackground: true } : {}),
          signal,
        });

        unsubscribeAgentUpdates = client.on("agent_update", (message) => {
          if (message.payload.kind === "remove") {
            if (message.payload.agentId === agentId) {
              dispatchOrdered(() => {
                upsertVersion += 1;
                lastAgentSnapshot = null;
                handler(null, undefined);
              });
            }
            return;
          }
          if (message.payload.kind === "upsert" && message.payload.agent.id === agentId) {
            const rawAgent = message.payload.agent;
            dispatchOrdered(() => {
              const prev = lastAgentSnapshot;
              const snapshot = adaptSnapshot(rawAgent);
              upsertVersion += 1;
              lastAgentSnapshot = snapshot;
              if (snapshot && shouldForwardRemoteUpsert(prev, snapshot)) {
                handler(snapshot, undefined);
              }
            });
          }
        });

        unsubscribe = observation.subscribe({
          snapshot: () => {},
          update: (message) => {
            if (message.type !== "agent_stream" || message.payload.agentId !== agentId) return;
            const event = message.payload.event;
            if (isReportAffectingToolCallStreamEvent(event) || event.type === "turn_started") {
              dispatchOrdered(() => handler(null, adaptEvent(event, null)));
              return;
            }
            if (event.type === "permission_resolved") {
              pendingPermissionFetches.delete(event.requestId);
              dispatchOrdered(() => handler(null, event));
              return;
            }
            if (event.type === "permission_requested") {
              if (pendingDispatches === 0 && lastAgentSnapshot) {
                handler(lastAgentSnapshot, event);
              } else {
                fetchAndForward(event);
              }
              return;
            }
            if (isTerminalTurnStreamEvent(event)) {
              const eventTurnId = getAgentStreamEventTurnId(event);
              if (hasNextTurnPending(event)) {
                dispatchOrdered(() =>
                  handler(lastAgentSnapshot, adaptEvent(event, lastAgentSnapshot)),
                );
                return;
              }
              if (
                pendingDispatches === 0 &&
                !legacy &&
                lastAgentSnapshot !== null &&
                eventTurnId !== undefined &&
                lastAgentSnapshot.lastSettledTurnId === eventTurnId
              ) {
                handler(lastAgentSnapshot, adaptEvent(event, lastAgentSnapshot));
                return;
              }
              fetchAndForward(event);
            }
          },
          error: onError,
        });

        await raceBootstrap(
          Promise.all([observation.ready, agentsObservation.ready.catch(() => undefined)]),
        );
        if (disconnectError) throw disconnectError;
        signal.throwIfAborted();

        // 3. Read current: use cached upsert if one already arrived; otherwise fetch once.
        let current: AgentSnapshotPayload | null;
        if (upsertVersion > 0) {
          current = lastAgentSnapshot;
        } else {
          const versionBeforeFetch = upsertVersion;
          const fetched = (await raceBootstrap(client.fetchAgent(agentId)))?.agent ?? null;
          if (disconnectError) throw disconnectError;
          signal.throwIfAborted();
          if (upsertVersion !== versionBeforeFetch) {
            current = lastAgentSnapshot;
          } else {
            current = adaptSnapshot(fetched);
            lastAgentSnapshot = current;
          }
        }

        // On legacy v0.22 hosts, confirm a quiet current snapshot so queued prompts do not look idle.
        if (legacy && current && !current.archivedAt && !isRemoteSnapshotActive(current)) {
          const versionBeforeConfirm = upsertVersion;
          const confirmed = await raceBootstrap(
            legacy.confirmQuietCurrent(client, agentId, current, isRemoteSnapshotActive, signal),
          );
          if (disconnectError) throw disconnectError;
          signal.throwIfAborted();
          if (upsertVersion !== versionBeforeConfirm) {
            current = lastAgentSnapshot;
          } else {
            current = confirmed;
            lastAgentSnapshot = current;
          }
        }

        aborted.cleanup();
        ready = true;
        return {
          current,
          readTurnReply: (turnId, readSignal) =>
            readRemoteTurnReply(
              client,
              agentId,
              legacy ? legacy.resolveReplyTurnId(turnId) : turnId,
              AbortSignal.any([signal, readSignal]),
            ),
          release,
        };
      } catch (error) {
        await release();
        throw error;
      }
    },
  };
}

/** Shares routed status observation with daemon services independently of MCP execution. */
export function createHostObservationResolver(input: {
  serverId: string;
  local: HostObservation;
  hosts(): ToolHosts;
}) {
  return {
    async use<T>(
      serverId: string | undefined,
      action: (host: HostObservation) => Promise<T>,
      signal?: AbortSignal,
    ): Promise<T> {
      if (!serverId || serverId === input.serverId) return action(input.local);
      const hosts = input.hosts();
      async function classify(error: unknown): Promise<HostObservationError> {
        // This is the origin's authoritative registration directory, not a destination RPC error.
        const row = (await hosts.directory()).hosts.find((host) => host.serverId === serverId);
        if (!row) return new HostObservationError("removed", error);
        if (row.status === "connecting") return new HostObservationError("connecting", error);
        return new HostObservationError("unreachable", error);
      }
      async function fail(error: unknown): Promise<never> {
        throw await classify(error);
      }
      try {
        return await hosts.use(
          serverId,
          (client) => {
            const remote = remoteObservation(client);
            return action({
              observe(agentId, handler, lifetime, onError) {
                async function report(error: unknown): Promise<void> {
                  try {
                    onError(await classify(error));
                  } catch (failure) {
                    onError(failure);
                  }
                }
                return remote
                  .observe(agentId, handler, lifetime, report)
                  .then((handle) => ({
                    ...handle,
                    readTurnReply: (turnId, readSignal) =>
                      handle.readTurnReply(turnId, readSignal).catch(fail),
                  }))
                  .catch(fail);
              },
            });
          },
          signal,
        );
      } catch (error) {
        if (error instanceof HostObservationError) throw error;
        return fail(error);
      }
    },
  };
}

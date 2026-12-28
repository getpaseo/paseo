import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { getParentAddressFromLabels, parentAddressLabels } from "@getpaseo/protocol/agent-labels";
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
import {
  CreateAgentSettingsInputSchema,
  normalizeSystemPrompt,
  resolveRequiredProviderModel,
} from "../mcp-shared.js";
import {
  selectCompatAgentMcpList,
  selectCompatWorkspaceMcpList,
  toAgentMcpListItem,
  toWorkspaceMcpInspectPayload,
  toWorkspaceMcpListItem,
} from "../discovery-projections.js";
import { formatRecentAgentActivity, normalizeAgentActivityLimit } from "../activity-curator.js";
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
import { withoutPermissionActionPreview } from "../agent-projections.js";
import {
  describeSubscribedUpdates,
  TOP_LEVEL_QUEUED_PROMPT_GUIDANCE,
} from "../agent-messages/guidance.js";
import type { AgentFrame, ObservedAgent } from "./internal/agent-frame.js";
import { remoteObservation } from "./internal/remote-observation.js";

export {
  type AgentFrame,
  type ObservedAgent,
  observeAgent,
  streamEventFrame,
} from "./internal/agent-frame.js";
export {
  isLegacySettledToken,
  remoteSettledToken,
  type SettledAgent,
} from "./internal/legacy-settlement.js";
export { isRemoteSnapshotActive } from "./internal/remote-observation.js";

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
export interface AgentObservation {
  /**
   * The agent when the observation began, or null when it does not exist. Work that is queued but
   * not started counts as running. Every frame given to the handler is newer.
   */
  current: ObservedAgent | null;
  /** The agent's last message in that turn, or its latest message when no turn is given. */
  readTurnReply(turnId?: string): Promise<string | null>;
  release(): Promise<void>;
}
export interface HostObservation {
  observe(
    agentId: string,
    handler: (frame: AgentFrame) => void,
    signal: AbortSignal,
    onError: (error: unknown) => void,
  ): Promise<AgentObservation>;
}
export interface ToolHosts {
  directory(): Promise<HostDirectory>;
  use<T>(
    serverId: string,
    action: (client: DaemonClient) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
}

// A creation normally survives a disconnect until the client reconnects.
// MCP routes are single-use and replaying a creation could duplicate it.
class RoutedToolClient extends DaemonClient {
  private resolveLoss!: (error: DaemonConnectionError) => void;
  private readonly loss = new Promise<DaemonConnectionError>((resolve) => {
    this.resolveLoss = resolve;
  });

  disconnectRoute(message: string) {
    this.resolveLoss(new DaemonConnectionError(message, "DAEMON_CONNECTION_LOST"));
  }

  private async untilDisconnected<T>(creation: Promise<T>): Promise<T> {
    const result = await Promise.race([creation, this.loss]);
    if (result instanceof DaemonConnectionError) throw result;
    return result;
  }

  override createAgent(...args: Parameters<DaemonClient["createAgent"]>) {
    return this.untilDisconnected(super.createAgent(...args));
  }

  override createWorkspace(...args: Parameters<DaemonClient["createWorkspace"]>) {
    return this.untilDisconnected(super.createWorkspace(...args));
  }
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
              client.disconnectRoute(message);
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
            try {
              route.send(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
            } catch (error) {
              if (
                error instanceof Error &&
                "code" in error &&
                (error.code === "DAEMON_CONNECTION_LOST" || error.code === "host_offline")
              ) {
                client.disconnectRoute(error.message);
              }
              throw error;
            }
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
      const client = new RoutedToolClient({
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
    settings: CreateAgentSettingsInputSchema.optional(),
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
                systemPrompt: normalizeSystemPrompt(parsed.settings?.systemPrompt),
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
              ? `${receipt.guidance ?? "Dispatch acknowledged."} ${subscriptionGuidance}`
              : (receipt.guidance ??
                "Dispatch acknowledged. Observe completion using get_agent_status/get_agent_activity or SDK/RPC subscriptions and wait APIs.");
            const status =
              receipt.disposition === "turn_started" || receipt.disposition === "steered"
                ? "running"
                : agent.status;
            return result({
              success: true,
              ...receipt,
              status,
              subscribed,
              guidance: receipt.deliveryStatus === "queued" ? queuedGuidance : dispatchedGuidance,
            });
          },
          async getStatus(args) {
            const agent = (await client.fetchAgent(args.agentId as string))?.agent;
            if (!agent) throw new Error(`Agent ${args.agentId} not found`);
            const parent = getParentAddressFromLabels(agent.labels, destination);
            const maySeePreview =
              !input.callerAgentId ||
              (parent?.agentId === input.callerAgentId && parent.serverId === input.serverId);
            return result({
              status: agent.status,
              snapshot: maySeePreview
                ? agent
                : {
                    ...agent,
                    pendingPermissions: agent.pendingPermissions.map(
                      withoutPermissionActionPreview,
                    ),
                  },
            });
          },
          async getActivity(args) {
            const requestedId = args.agentId as string;
            const effectiveLimit = normalizeAgentActivityLimit(args.limit as number | undefined);
            const agent = (await client.fetchAgent(requestedId))?.agent;
            if (!agent) throw new Error(`Agent ${requestedId} not found`);
            const history = await client.fetchAllAgentTimeline(agent.id, {
              maxEntries: effectiveLimit,
              projection: "projected",
            });
            return result({
              agentId: agent.id,
              ...formatRecentAgentActivity({
                items: history.entries.map((entry) => entry.item),
                hasOlder: history.hasOlder,
                totalProjected: history.totalCount,
                limit: effectiveLimit,
              }),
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
                return remote.observe(agentId, handler, lifetime, report).catch(fail);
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

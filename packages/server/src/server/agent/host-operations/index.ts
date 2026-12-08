import type { AgentStreamEvent } from "../agent-sdk-types.js";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { parentAddressLabels } from "@getpaseo/protocol/agent-labels";
import type { AgentActiveTurnBehavior, AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  DaemonClient,
  DaemonConnectionError,
  type FetchWorkspacesEntry,
  type WaitForFinishResult,
} from "@getpaseo/client/internal/daemon-client";
import type { DaemonTransportFactory } from "@getpaseo/client/internal/daemon-client-transport-types";
import type { HostDirectory } from "@getpaseo/protocol/hosts";
import { OWNER_PERMISSIONS } from "../../authorization/index.js";
import type { ConnectedHosts } from "../../connected-hosts/index.js";
import { resolveRequiredProviderModel } from "../mcp-shared.js";
import { selectAgentListItems } from "../agent-projections.js";
import { summarizeAgentActivity } from "../activity-curator.js";
import {
  inheritAgentBackground,
  inheritWorkspaceBackground,
  type BackgroundCaller,
} from "../create-agent/intent.js";
import { expandUserPath } from "../../path-utils.js";
import { applyRecordPatch } from "../../record-patch.js";
import {
  PaseoToolInputError,
  type PaseoToolExecutionContext,
  type PaseoToolResult,
} from "../tools/types.js";
import type { AgentCallerPolicy } from "../agent-caller-policy.js";
import { TOP_LEVEL_QUEUED_PROMPT_GUIDANCE } from "../agent-messages/guidance.js";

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
  beforeRemotePromptSend?: (resolvedAgentId: string) => Promise<void>;
}
export type HostOperation = (
  input: Record<string, unknown>,
  context: HostOperationContext,
) => Promise<PaseoToolResult>;
export interface HostOperations {
  createAgent: HostOperation;
  createWorkspace: HostOperation;
  listWorkspaces: HostOperation;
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
export interface HostObservation {
  wait(agentId: string, signal: AbortSignal): Promise<WaitForFinishResult>;
  observe(
    agentId: string,
    handler: (
      snapshot: AgentSnapshotPayload | null,
      event?: AgentStreamEvent,
      lastMessage?: string | null,
    ) => void,
    signal: AbortSignal,
    onError: (error: unknown) => void,
  ): Promise<() => Promise<void>>;
}
export interface ToolHosts {
  directory(): Promise<HostDirectory>;
  use<T>(
    serverId: string,
    action: (client: DaemonClient) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
}

/** Daemon MCP has the daemon's authority, bounded by the destination's admission of its link. */
export function createToolHosts(hosts: ConnectedHosts): ToolHosts {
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
            permissions: OWNER_PERMISSIONS,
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
    notifyOnFinish: z.boolean().optional(),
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

export function createHostResolver(input: {
  serverId: string;
  local: HostOperations;
  hosts: () => ToolHosts;
  callerAgentId?: string;
  /** The destination can't see the caller, so its background and mode defaults resolve before routing. */
  caller: () => (BackgroundCaller & { provider: string; currentModeId: string | null }) | null;
  callerPolicy: Pick<
    AgentCallerPolicy,
    "assertMutableLabels" | "assertLineage" | "assertWithinCeiling"
  >;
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
            await input.callerPolicy.assertWithinCeiling({
              provider,
              modeId: parsed.settings?.modeId,
              providerOptions: parsed.settings?.features,
              inheritFromSameProvider: true,
              isRemote: true,
            });
            const caller = input.caller();
            // Same-provider children inherit the caller's mode, as they would on the same host.
            const modeId =
              parsed.settings?.modeId ??
              (caller?.provider === provider ? (caller.currentModeId ?? undefined) : undefined);
            const workspace = await client.findWorkspace(parsed.workspaceId);
            if (!workspace) throw new Error(`Workspace ${parsed.workspaceId} not found`);
            const labels = {
              ...parsed.labels,
              ...(input.callerAgentId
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
            if (input.callerAgentId && args.sessionMode !== undefined) {
              await input.callerPolicy.assertLineage(
                {
                  agentId: agent.id,
                  serverId: destination,
                  labels: agent.labels,
                  lookupLabels: async ({ serverId: parentServerId, agentId: id }) => {
                    if (parentServerId === destination) {
                      return (await client.fetchAgent(id))?.agent.labels;
                    }
                    return input
                      .hosts()
                      .use(
                        parentServerId,
                        async (other) => (await other.fetchAgent(id))?.agent.labels,
                      )
                      .catch(() => undefined);
                  },
                },
                "descendant",
                "change the mode of",
              );
              await input.callerPolicy.assertWithinCeiling({
                provider: agent.provider,
                cwd: agent.cwd,
                modeId: args.sessionMode as string,
                availableModes: agent.availableModes,
                isRemote: true,
              });
            }
            const agentId = agent.id;
            // Human sends retain the established mode RPC on older connected hosts.
            // Agent sends apply their requested mode when the recipient dispatches the batch.
            if (!input.callerAgentId && args.sessionMode !== undefined) {
              await client.setAgentMode(agentId, args.sessionMode as string);
            }
            await context.beforeRemotePromptSend?.(agentId).catch((error) => {
              throw new HostOperationRejectedError(error);
            });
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
            // COMPAT(agentActiveTurnBehaviors): added in v0.17.2, remove after
            // 2027-05-22 once connected-host floor >= v0.17.2. Older hosts return no guidance.
            const queuedGuidance = input.callerAgentId
              ? `${receipt.guidance ?? "Queued for delivery after the current turn ends."} You will get notified when the prompted agent finishes, errors, or needs permission unless notifyOnFinish is false.`
              : TOP_LEVEL_QUEUED_PROMPT_GUIDANCE;
            return result({
              success: true,
              ...receipt,
              status: agent.status,
              guidance:
                receipt.deliveryStatus === "queued"
                  ? queuedGuidance
                  : "Dispatch acknowledged. Observe completion using get_agent_status/get_agent_activity or SDK/RPC subscriptions and wait APIs.",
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
            const { entries } = await client.fetchAgents({
              includeBackground: args.includeBackground === true,
              filter: { includeArchived: args.includeArchived === true },
            });
            return result({
              agents: selectAgentListItems(
                entries.map((entry) => entry.agent),
                {
                  cwd: (args.cwd as string | undefined)?.trim()
                    ? expandUserPath(args.cwd as string)
                    : undefined,
                  statuses: args.statuses as AgentSnapshotPayload["status"][] | undefined,
                  sinceHours: args.sinceHours as number | undefined,
                  limit: args.limit as number | undefined,
                },
              ),
            });
          },
          async listWorkspaces(args) {
            const { entries } = await client.fetchWorkspaces({
              includeBackground: args.includeBackground === true,
            });
            return result({ workspaces: entries.map(workspaceSummary) });
          },
          async createWorkspace(args) {
            const isolation = z.enum(["local", "worktree"]).parse(args.isolation);
            const path = z.string().min(1).parse(args.path);
            if (args.mode === "branch-off" && args.prNumber !== undefined) {
              // As on the local host: branching off a pull request is the app's, not this tool's.
              throw new Error("branch, prNumber, and forge require a checkout mode");
            }
            const response = await client.createWorkspace({
              source:
                isolation === "local"
                  ? { kind: "directory", path, projectId: args.projectId as string | undefined }
                  : {
                      kind: "worktree",
                      cwd: path,
                      projectId: args.projectId as string | undefined,
                      // A pull request with no mode is checked out, as it was before a pull request could be branched off.
                      action:
                        args.mode === "branch-off" ||
                        (args.mode === undefined && args.prNumber === undefined)
                          ? "branch-off"
                          : "checkout",
                      baseBranch: args.baseBranch as string | undefined,
                      branchName: args.branchName as string | undefined,
                      refName: args.branch as string | undefined,
                      githubPrNumber: args.prNumber as number | undefined,
                      worktreeSlug: args.worktreeSlug as string | undefined,
                    },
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
function workspaceSummary(workspace: FetchWorkspacesEntry) {
  return {
    workspaceId: workspace.id,
    projectId: workspace.projectId,
    cwd: workspace.workspaceDirectory,
    isolation: workspace.workspaceKind === "worktree" ? "worktree" : "local",
    kind: workspace.workspaceKind === "checkout" ? "local_checkout" : workspace.workspaceKind,
    title: workspace.title,
    background: workspace.background,
    metadata: workspace.metadata ?? {},
  };
}

function remoteObservation(client: DaemonClient): HostObservation {
  return {
    async observe(agentId, handler, signal, onError) {
      const observation = client.observeTimeline([agentId], { signal });
      const refresh = async (event?: AgentStreamEvent) => {
        let snapshot = (await client.fetchAgent(agentId))?.agent ?? null;
        let lastMessage: string | null = null;
        if (
          snapshot &&
          (snapshot.status === "idle" ||
            snapshot.status === "closed" ||
            snapshot.status === "error" ||
            snapshot.pendingPermissions.length > 0)
        ) {
          // A new turn may start between the snapshot and the current-response read.
          // Bound that wait and refresh state instead of attributing the old event to it.
          const current = await client.waitForFinish(agentId, 100);
          if (current.status === "timeout") {
            // Queued delivery can leave a closed/error snapshot visible before the new turn.
            // A timed-out wait has not established an outcome for that queued work.
            if (event?.type === "permission_resolved") handler(snapshot, event);
            return;
          }
          if (!current.final && current.error && current.error !== `Agent not found: ${agentId}`)
            throw new Error(current.error);
          snapshot = current.final;
          lastMessage = current.lastMessage;
        }
        handler(snapshot, event, lastMessage);
      };
      let updates = Promise.resolve();
      const unsubscribe = observation.subscribe({
        snapshot: () => {},
        update: (message) => {
          if (message.type !== "agent_stream" || message.payload.agentId !== agentId) return;
          const event = message.payload.event;
          if (
            event.type === "timeline" &&
            event.item.type === "tool_call" &&
            !event.item.agentMessage
          ) {
            handler(null, event);
            return;
          }
          if (event.type === "turn_started") {
            updates = updates.then(() => handler(null, event)).catch(onError);
            return;
          }
          if (
            event.type === "permission_requested" ||
            event.type === "permission_resolved" ||
            event.type === "turn_completed" ||
            event.type === "turn_canceled" ||
            event.type === "turn_failed"
          )
            updates = updates.then(() => refresh(event)).catch(onError);
        },
        error: onError,
      });
      try {
        await observation.ready;
        await refresh();
      } catch (error) {
        unsubscribe();
        await observation.release();
        throw error;
      }
      return async () => {
        unsubscribe();
        await observation.release();
      };
    },
    wait: (agentId, signal) => {
      const close = () => void client.close();
      signal.addEventListener("abort", close, { once: true });
      return client
        .waitForFinish(agentId, 0)
        .then((outcome) => {
          if (!outcome.final && outcome.error && outcome.error !== `Agent not found: ${agentId}`)
            throw new Error(outcome.error);
          return outcome;
        })
        .finally(() => signal.removeEventListener("abort", close));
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
              wait: (agentId, lifetime) => remote.wait(agentId, lifetime).catch(fail),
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

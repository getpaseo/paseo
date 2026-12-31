import type { Command } from "commander";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { connectToDaemon } from "../../utils/client.js";
import { listAcrossHosts } from "../../utils/list-hosts.js";
import { fetchAllAgents } from "../../utils/agent-directory.js";
import type { CommandOptions, ListResult, OutputSchema, CommandError } from "../../output/index.js";
import { collectMultiple } from "../../utils/command-options.js";
import { isSameOrDescendantPath, shortenHomePath } from "../../utils/paths.js";
import { resolveDisplayModel } from "./display-model.js";

type FetchAgentsOptions = NonNullable<
  Parameters<Awaited<ReturnType<typeof connectToDaemon>>["fetchAgents"]>[0]
>;

export function addLsOptions(cmd: Command): Command {
  return cmd
    .description("List agents. By default excludes archived agents.")
    .option("-a, --all", "Include archived and background agents")
    .option("-g, --global", "List agents across all directories")
    .option("--attention", "Only agents with pending requests or unread results")
    .option(
      "--all-hosts",
      "List across all directories on this host and its online connected hosts",
    )
    .option("--background", "Include background agents and agents in background workspaces")
    .option(
      "--label <key=value>",
      "Filter by label (can be used multiple times)",
      collectMultiple,
      [],
    )
    .option("--thinking <id>", "Filter by thinking option ID");
}

/** Agent list item for structured output and table display. */
export interface AgentListItem extends Pick<
  AgentSnapshotPayload,
  | "createdAt"
  | "updatedAt"
  | "lastUserMessageAt"
  | "archivedAt"
  | "backgroundWork"
  | "waitingOn"
  | "requiresAttention"
  | "attentionReason"
  | "attentionTimestamp"
> {
  id: string;
  serverId?: string;
  pendingRequestIds: string[];
  shortId: string;
  name: string;
  provider: string;
  thinking: string;
  status: string;
  cwd: string;
  created: string;
  background: boolean;
  labels: Record<string, string>;
  workspaceId: string | null;
}

/** Helper to get relative time string */
function relativeTime(date: Date | string): string {
  const now = Date.now();
  const then = new Date(date).getTime();
  const seconds = Math.floor((now - then) / 1000);

  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} minutes ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} hours ago`;
  return `${Math.floor(seconds / 86400)} days ago`;
}

/** Schema for agent ls output */
export const agentLsSchema: OutputSchema<AgentListItem> = {
  idField: "shortId",
  columns: [
    { header: "AGENT ID", field: "shortId", width: 12 },
    { header: "NAME", field: "name", width: 20 },
    { header: "PROVIDER", field: "provider", width: 15 },
    { header: "THINKING", field: "thinking", width: 12 },
    {
      header: "STATUS",
      field: "status",
      width: 10,
      color: (value) => {
        if (value === "running") return "green";
        if (value === "idle") return "yellow";
        if (value === "error") return "red";
        return undefined;
      },
    },
    { header: "CWD", field: "cwd", width: 30 },
    { header: "CREATED", field: "created", width: 15 },
  ],
};

const agentLsInclusiveSchema: OutputSchema<AgentListItem> = {
  ...agentLsSchema,
  columns: [
    ...agentLsSchema.columns,
    { header: "BACKGROUND", field: (item) => (item.background ? "yes" : "-"), width: 10 },
    { header: "ARCHIVED", field: (item) => (item.archivedAt ? "yes" : "-"), width: 8 },
  ],
};

/** Transform agent snapshot to AgentListItem */
function toListItem(agent: AgentSnapshotPayload): AgentListItem {
  const model = resolveDisplayModel(agent);
  return {
    id: agent.id,
    requiresAttention: agent.requiresAttention,
    attentionReason: agent.attentionReason,
    attentionTimestamp: agent.attentionTimestamp,
    pendingRequestIds: agent.pendingPermissions.map((request) => request.id),
    shortId: agent.id.slice(0, 7),
    name: agent.title ?? "-",
    provider: model ? `${agent.provider}/${model}` : agent.provider,
    thinking: agent.effectiveThinkingOptionId ?? "auto",
    status: agent.status,
    cwd: shortenHomePath(agent.cwd),
    created: relativeTime(agent.createdAt),
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    lastUserMessageAt: agent.lastUserMessageAt,
    archivedAt: agent.archivedAt,
    backgroundWork: agent.backgroundWork,
    waitingOn: agent.waitingOn,
    background: agent.background === true,
    labels: agent.labels,
    workspaceId: agent.workspaceId ?? null,
  };
}

export type AgentLsResult = ListResult<AgentListItem>;

export interface AgentLsOptions extends CommandOptions {
  /** -a: Include archived agents */
  all?: boolean;
  attention?: boolean;
  allHosts?: boolean;
  /** -g: List agents across all directories */
  global?: boolean;
  /** --background: Include background workspace agents */
  background?: boolean;
  /** Filter by specific status */
  status?: string;
  /** Filter by specific cwd */
  cwd?: string;
  /** Filter by labels (key=value format) */
  label?: string[];
  /** Filter by thinking option ID */
  thinking?: string;
}

function parseLabelFilters(labels: string[] | undefined): Record<string, string> {
  return Object.fromEntries(
    (labels ?? []).map((label) => {
      const separator = label.indexOf("=");
      const key = label.slice(0, separator);
      if (separator === -1 || !key.trim()) {
        throw {
          code: "INVALID_LABEL",
          message: `Invalid label format: ${label}`,
          details: "Labels must include a non-empty key in key=value format",
        } satisfies CommandError;
      }
      return [key, label.slice(separator + 1)];
    }),
  );
}

export function buildAgentLsFetchOptions(
  options: Pick<AgentLsOptions, "all" | "global" | "background" | "label" | "thinking">,
): FetchAgentsOptions {
  const labelFilters = parseLabelFilters(options.label);
  const normalizedThinkingOptionId = options.thinking?.trim();
  const daemonFilter: NonNullable<FetchAgentsOptions["filter"]> = {};

  if (options.all) {
    daemonFilter.includeArchived = true;
  }
  if (options.background || options.all) {
    daemonFilter.includeBackground = true;
  }
  if (Object.keys(labelFilters).length > 0) {
    daemonFilter.labels = labelFilters;
  }
  if (normalizedThinkingOptionId) {
    daemonFilter.thinkingOptionId = normalizedThinkingOptionId;
  }

  const fetchOptions: FetchAgentsOptions = {};
  if (!options.global && !options.all) {
    fetchOptions.scope = "active";
  }
  if (Object.keys(daemonFilter).length > 0) {
    fetchOptions.filter = daemonFilter;
  }
  return fetchOptions;
}

interface AgentLsClient {
  fetchAgents(options?: FetchAgentsOptions): Promise<{
    entries: { agent: AgentSnapshotPayload }[];
    pageInfo: { nextCursor: string | null };
  }>;
  close(): Promise<void>;
}

/**
 * Agent ls command semantics:
 * - `paseo agent ls`    → active non-archived agents
 * - `paseo agent ls -g` → global non-archived agents
 * - `paseo agent ls -a` → all agents, including archived and background
 * - `paseo agent ls -ag` → global agents, including archived
 */
export async function runLsCommand(
  options: AgentLsOptions,
  _command: Command,
): Promise<AgentLsResult> {
  if (options.allHosts) {
    const fetchOptions = buildAgentLsFetchOptions({ ...options, global: true });
    return listAcrossHosts(options, (client) => readAgents(client, options, fetchOptions));
  }
  return listAgents(options);
}

export async function listAgents(
  options: AgentLsOptions,
  connect: (
    options: Parameters<typeof connectToDaemon>[0],
  ) => Promise<AgentLsClient> = connectToDaemon,
): Promise<AgentLsResult> {
  const fetchOptions = buildAgentLsFetchOptions(options);
  const client = await connect({ target: options.daemonTarget });

  try {
    return await readAgents(client, options, fetchOptions);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const error: CommandError = {
      code: "LIST_AGENTS_FAILED",
      message: `Failed to list agents: ${message}`,
    };
    throw error;
  } finally {
    await client.close();
  }
}

async function readAgents(
  client: AgentLsClient,
  options: AgentLsOptions,
  fetchOptions: FetchAgentsOptions,
): Promise<AgentLsResult> {
  const normalizedThinkingOptionId = options.thinking?.trim();
  if (options.thinking !== undefined && !normalizedThinkingOptionId) {
    const error: CommandError = {
      code: "INVALID_THINKING_OPTION",
      message: "--thinking cannot be empty",
    };
    throw error;
  }

  let agents = await fetchAllAgents(client, fetchOptions);

  // By default, exclude archived agents. `-a` includes them.
  if (!options.all) {
    agents = agents.filter((a) => !a.archivedAt);
  }

  // If explicit status filter is provided, apply it.
  if (options.status) {
    agents = agents.filter((a) => a.status === options.status);
  }

  // Optional cwd filter.
  if (options.cwd) {
    agents = agents.filter((a) => isSameOrDescendantPath(options.cwd!, a.cwd));
  }

  // Apply label filtering only when explicitly requested.
  const labelFilters = fetchOptions.filter?.labels;
  if (labelFilters) {
    agents = agents.filter((a) => {
      const agentLabels = a.labels;
      for (const [key, value] of Object.entries(labelFilters)) {
        if (agentLabels[key] !== value) {
          return false;
        }
      }
      return true;
    });
  }

  if (options.attention) {
    agents = agents.filter(
      (agent) => agent.requiresAttention || agent.pendingPermissions.length > 0,
    );
  }

  // Sort agents: running first, then idle, then others; within each group, most recent first
  const statusOrder = { running: 0, idle: 1 } as Record<string, number>;
  agents.sort((a, b) => {
    // Primary sort: by status
    const aOrder = statusOrder[a.status] ?? 999;
    const bOrder = statusOrder[b.status] ?? 999;
    if (aOrder !== bOrder) return aOrder - bOrder;

    // Secondary sort: by creation time (most recent first)
    const aTime = new Date(a.createdAt).getTime();
    const bTime = new Date(b.createdAt).getTime();
    return bTime - aTime;
  });

  const items = agents.map(toListItem);

  const schema = options.all || options.background ? agentLsInclusiveSchema : agentLsSchema;
  return {
    type: "list",
    data: items,
    schema: options.attention
      ? {
          ...schema,
          columns: [
            ...schema.columns,
            {
              header: "ATTENTION",
              field: (item) =>
                item.pendingRequestIds.length ? "permission" : (item.attentionReason ?? "-"),
            },
          ],
        }
      : schema,
  };
}

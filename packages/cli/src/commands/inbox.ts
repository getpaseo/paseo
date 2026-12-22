import { randomUUID } from "node:crypto";
import { Command, Option } from "commander";
import { createHostChannelTransport } from "@getpaseo/client/node";
import { createLeanHostClient, type DaemonClientCore } from "@getpaseo/client/node/lean";
import { buildAgentDeepLink } from "@getpaseo/protocol/agent-deep-link";
import { isDelegatedAgent } from "@getpaseo/protocol/agent-labels";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import type { WorkspaceDescriptorPayload } from "@getpaseo/protocol/messages";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import type { HostDirectory } from "@getpaseo/protocol/hosts";
import type { CommandError, CommandOptions, OutputSchema, SingleResult } from "../output/index.js";
import { renderTable } from "../output/table.js";
import { addJsonAndDaemonHostOptions } from "../utils/command-options.js";
import { connectToDaemon } from "../utils/client.js";
import { resolveCliVersion } from "../version.js";
import { withOutput } from "../output/with-output.js";

const AGENT_PAGE_SIZE = 200;
const DEFAULT_RESULT_LIMIT = 100;
const MAX_RESULT_LIMIT = 1_000;
const SAFE_TEXT_LIMIT = 500;
// The daemon admits 32 routed sessions per caller. Leave headroom and close each route before a
// worker takes its next host so large registries cannot turn healthy hosts into scan failures.
const MAX_CONCURRENT_INBOX_SCANS = 16;

export type InboxState = "pending" | "historical";
export type InboxKind = "question" | "approval" | "attention" | "failed" | "review";

type InboxClient = Pick<
  DaemonClientCore,
  "fetchAgents" | "fetchWorkspaces" | "listHosts" | "close"
>;
type AgentDirectoryEntry = Awaited<ReturnType<InboxClient["fetchAgents"]>>["entries"][number];

interface HostTarget {
  serverId: string;
  label: string;
  registrationId: string | null;
  status: "self" | "online" | "offline" | "error" | "disabled" | "connecting";
}

interface InboxScanResult {
  target: HostTarget;
  matchedWorkspace: boolean;
  scan: InboxHostScan;
  items: InboxItem[];
}

export interface InboxItem {
  id: string;
  state: InboxState;
  kind: InboxKind;
  summary: string;
  serverId: string;
  host: string;
  workspaceId: string | null;
  workspaceName: string | null;
  projectName: string | null;
  agentId: string;
  agentTitle: string;
  provider: string;
  isSubagent: boolean;
  requestId?: string;
  createdAt: string;
  updatedAt: string;
  deepLink: string;
}

export interface InboxHostScan {
  serverId: string;
  host: string;
  agentPagesRead: number;
  agentsScanned: number;
}

export interface InboxUnavailableHost {
  serverId: string | null;
  host: string;
  status: HostTarget["status"];
  error?: string;
}

export interface InboxOutput {
  readOnly: true;
  source: "paseo-agent-state";
  observedAt: string;
  filter: {
    server: string | null;
    workspace: string | null;
    state: InboxState | null;
  };
  counts: {
    total: number;
    pending: number;
    historical: number;
  };
  pageInfo: {
    limit: number;
    cursor: string | null;
    nextCursor: string | null;
    hasMore: boolean;
    returned: number;
  };
  hosts: InboxHostScan[];
  unavailableHosts: InboxUnavailableHost[];
  items: InboxItem[];
}

export interface InboxOptions extends CommandOptions {
  server?: string;
  workspace?: string;
  state?: InboxState;
  limit?: string | number;
  cursor?: string;
}

type ConnectOrigin = (options: Parameters<typeof connectToDaemon>[0]) => Promise<DaemonClientCore>;
type ConnectRouted = (origin: DaemonClientCore, target: HostTarget) => Promise<InboxClient>;

function optionalText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Structured CLI output must not turn provider payloads into a credential exfiltration path. */
export function safeInboxText(value: unknown, fallback: string): string {
  const text = optionalText(value) ?? fallback;
  const redacted = text
    .replace(/(authorization\s*[:=]\s*(?:Bearer|Basic)\s+)[^\s,;"']+/gi, "$1[redacted]")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,})\b/g, "[redacted]")
    .replace(
      /\b([A-Z0-9_]*(?:TOKEN|PASSWORD|SECRET|API_KEY)[A-Z0-9_]*\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/g,
      "$1[redacted]",
    )
    .replace(
      /(--(?:api[-_]?key|password|secret|token)(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1[redacted]",
    )
    .replace(
      /(["']?(?:api[_-]?key|password|secret|token)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi,
      "$1[redacted]",
    )
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[redacted]@");
  return redacted.length <= SAFE_TEXT_LIMIT
    ? redacted
    : `${redacted.slice(0, SAFE_TEXT_LIMIT - 3).trimEnd()}...`;
}

function questionSummary(permission: AgentPermissionRequest): string {
  const questions = Array.isArray(permission.input?.questions) ? permission.input.questions : [];
  const prompts = questions
    .map((question) =>
      question && typeof question === "object" && "question" in question
        ? optionalText(question.question)
        : null,
    )
    .filter((value): value is string => value !== null);
  return safeInboxText(
    prompts.join(" ") || permission.description || permission.title,
    "The agent has a question.",
  );
}

function approvalSummary(permission: AgentPermissionRequest): string {
  return safeInboxText(
    permission.description || permission.title || permission.name,
    "The agent needs approval.",
  );
}

function baseItem(
  target: HostTarget,
  entry: AgentDirectoryEntry,
  kind: InboxKind,
): Omit<InboxItem, "id" | "state" | "summary"> {
  const { agent, project } = entry;
  return {
    kind,
    serverId: target.serverId,
    host: target.label,
    workspaceId: agent.workspaceId ?? null,
    workspaceName: optionalText(project?.workspaceName),
    projectName: optionalText(project?.projectName),
    agentId: agent.id,
    agentTitle: safeInboxText(agent.title || agent.provider, "Paseo agent"),
    provider: agent.provider,
    isSubagent: isDelegatedAgent(agent),
    createdAt: agent.createdAt,
    updatedAt: agent.attentionTimestamp ?? agent.updatedAt,
    deepLink: buildAgentDeepLink({ serverId: target.serverId, agentId: agent.id }),
  };
}

/** A pending request takes precedence over the agent's aggregate attention flag. */
export function inboxItemsForAgent(target: HostTarget, entry: AgentDirectoryEntry): InboxItem[] {
  const { agent } = entry;
  if (agent.archivedAt || agent.background) return [];

  if (agent.pendingPermissions.length > 0) {
    return agent.pendingPermissions.map((permission) => {
      const kind: InboxKind = permission.kind === "question" ? "question" : "approval";
      return {
        ...baseItem(target, entry, kind),
        id: `${target.serverId}:${agent.id}:${permission.id}`,
        state: "pending",
        summary: kind === "question" ? questionSummary(permission) : approvalSummary(permission),
        requestId: permission.id,
      };
    });
  }

  if (agent.requiresAttention && agent.attentionReason === "permission") {
    return [
      {
        ...baseItem(target, entry, "attention"),
        id: `${target.serverId}:${agent.id}:attention`,
        state: "pending",
        summary: "The agent is waiting for input. Open it to review the current request.",
      },
    ];
  }
  if (agent.requiresAttention && agent.attentionReason === "error") {
    return [
      {
        ...baseItem(target, entry, "failed"),
        id: `${target.serverId}:${agent.id}:failed`,
        state: "historical",
        summary: "The agent finished with an error. Open it to inspect the run.",
      },
    ];
  }
  if (agent.requiresAttention && agent.attentionReason === "finished") {
    return [
      {
        ...baseItem(target, entry, "review"),
        id: `${target.serverId}:${agent.id}:review`,
        state: "historical",
        summary: "The agent finished and marked its work ready for review.",
      },
    ];
  }
  return [];
}

const kindPriority: Record<InboxKind, number> = {
  question: 0,
  approval: 1,
  attention: 2,
  failed: 3,
  review: 4,
};

function sortItems(items: InboxItem[]): InboxItem[] {
  return items.sort(
    (left, right) =>
      kindPriority[left.kind] - kindPriority[right.kind] ||
      right.updatedAt.localeCompare(left.updatedAt) ||
      left.id.localeCompare(right.id),
  );
}

async function fetchAgentEntries(client: InboxClient) {
  const entries: AgentDirectoryEntry[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  do {
    const payload = await client.fetchAgents({
      filter: { includeArchived: false },
      sort: [{ key: "created_at", direction: "desc" }],
      page: { limit: AGENT_PAGE_SIZE, ...(cursor ? { cursor } : {}) },
    });
    pages += 1;
    entries.push(...payload.entries);
    const next = payload.pageInfo.nextCursor ?? undefined;
    if (next && cursors.has(next))
      throw {
        code: "INVALID_AGENT_PAGINATION",
        message: "The daemon returned a repeated agent cursor.",
      } satisfies CommandError;
    if (next) cursors.add(next);
    cursor = next;
  } while (cursor);
  return { entries, pages };
}

async function fetchWorkspaces(client: InboxClient): Promise<WorkspaceDescriptorPayload[]> {
  const workspaces: WorkspaceDescriptorPayload[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const payload = await client.fetchWorkspaces({
      page: { limit: AGENT_PAGE_SIZE, ...(cursor ? { cursor } : {}) },
    });
    workspaces.push(...payload.entries);
    const next = payload.pageInfo.nextCursor ?? undefined;
    if (next && cursors.has(next))
      throw {
        code: "INVALID_WORKSPACE_PAGINATION",
        message: "The daemon returned a repeated workspace cursor.",
      } satisfies CommandError;
    if (next) cursors.add(next);
    cursor = next;
  } while (cursor);
  return workspaces;
}

function matchesReference(value: string, reference: string): boolean {
  return value.localeCompare(reference, undefined, { sensitivity: "accent" }) === 0;
}

function selectTargets(
  directory: HostDirectory,
  server?: string,
): {
  selected: HostTarget[];
  unavailable: InboxUnavailableHost[];
} {
  const targets: HostTarget[] = [
    {
      serverId: directory.self.serverId,
      label: directory.self.label,
      registrationId: null,
      status: "self",
    },
    ...directory.hosts
      .filter((host): host is typeof host & { serverId: string } => Boolean(host.serverId))
      .map((host) => ({
        serverId: host.serverId,
        label: optionalText(host.label) ?? host.serverId,
        registrationId: host.registrationId,
        status: host.status,
      })),
  ];
  const unidentified = directory.hosts
    .filter(
      (host) =>
        !host.serverId &&
        (!server ||
          matchesReference(optionalText(host.label) ?? host.registrationId, server) ||
          matchesReference(host.registrationId, server)),
    )
    .map((host) => ({
      serverId: null,
      host: optionalText(host.label) ?? host.registrationId,
      status: host.status,
    }));
  const matched = server
    ? targets.filter(
        (target) =>
          matchesReference(target.serverId, server) ||
          matchesReference(target.label, server) ||
          (target.registrationId !== null && matchesReference(target.registrationId, server)),
      )
    : targets;
  if (matched.length === 0 && unidentified.length === 0) {
    throw {
      code: "INBOX_HOST_NOT_FOUND",
      message: `No host matches ${JSON.stringify(server)}.`,
    } satisfies CommandError;
  }
  const selected = matched.filter(
    (target) => target.status === "self" || target.status === "online",
  );
  const unavailable: InboxUnavailableHost[] = [
    ...matched
      .filter((target) => target.status !== "self" && target.status !== "online")
      .map((target) => ({
        serverId: target.serverId,
        host: target.label,
        status: target.status,
      })),
    ...unidentified,
  ];
  if (server && selected.length === 0) {
    throw {
      code: "INBOX_HOST_UNAVAILABLE",
      message: `Host ${JSON.stringify(server)} is not online.`,
      details: unavailable,
    } satisfies CommandError;
  }
  return { selected, unavailable };
}

export async function connectRoutedHost(
  origin: DaemonClientCore,
  target: HostTarget,
): Promise<InboxClient> {
  const scopeId = `cli_inbox_${randomUUID()}`;
  const client = createLeanHostClient("localhost:1", {
    clientId: scopeId,
    clientType: "cli",
    appVersion: resolveCliVersion(),
    capabilities: {
      // COMPAT(projectlessWorkspaces): added in v0.22.0, remove after 2027-06-10.
      // Match the direct CLI connection so both paths include agents in projectless workspaces.
      [CLIENT_CAPS.projectlessWorkspaces]: true,
    },
    reconnect: { enabled: false },
    transportFactory: createHostChannelTransport(origin, target.serverId, scopeId, null),
  });
  try {
    await client.connect();
    return client;
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

function resultLimit(raw: string | number | undefined): number {
  const limit = raw === undefined ? DEFAULT_RESULT_LIMIT : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RESULT_LIMIT) {
    throw {
      code: "INVALID_INBOX_LIMIT",
      message: `--limit must be an integer from 1 to ${MAX_RESULT_LIMIT}.`,
    } satisfies CommandError;
  }
  return limit;
}

async function allSettledWithConcurrency<Input, Output>(
  inputs: readonly Input[],
  concurrency: number,
  operation: (input: Input) => Promise<Output>,
): Promise<PromiseSettledResult<Output>[]> {
  const results: PromiseSettledResult<Output>[] = [];
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, inputs.length) }, async () => {
    while (nextIndex < inputs.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = { status: "fulfilled", value: await operation(inputs[index]!) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  });
  await Promise.all(workers);
  return results;
}

export async function listInbox(
  options: InboxOptions,
  connectOrigin: ConnectOrigin = connectToDaemon,
  connectRouted: ConnectRouted = connectRoutedHost,
): Promise<SingleResult<InboxOutput>> {
  const origin = await connectOrigin({ target: options.daemonTarget });
  try {
    const directory = await origin.listHosts();
    const { selected, unavailable: unavailableTargets } = selectTargets(
      directory,
      optionalText(options.server) ?? undefined,
    );
    const unavailable = [...unavailableTargets];
    const workspaceReference = optionalText(options.workspace);
    const settledScans = await allSettledWithConcurrency(
      selected,
      MAX_CONCURRENT_INBOX_SCANS,
      async (target) => {
        const client = target.status === "self" ? origin : await connectRouted(origin, target);
        try {
          const [agents, workspaces] = await Promise.all([
            fetchAgentEntries(client),
            workspaceReference ? fetchWorkspaces(client) : Promise.resolve([]),
          ]);
          const workspaceIds = workspaceReference
            ? new Set(
                workspaces
                  .filter(
                    (workspace) =>
                      matchesReference(workspace.id, workspaceReference) ||
                      matchesReference(workspace.name, workspaceReference),
                  )
                  .map((workspace) => workspace.id),
              )
            : null;
          return {
            target,
            matchedWorkspace: workspaceIds === null ? true : workspaceIds.size > 0,
            scan: {
              serverId: target.serverId,
              host: target.label,
              agentPagesRead: agents.pages,
              agentsScanned: agents.entries.length,
            } satisfies InboxHostScan,
            items: agents.entries
              .filter(
                (entry) =>
                  !workspaceIds ||
                  Boolean(entry.agent.workspaceId && workspaceIds.has(entry.agent.workspaceId)),
              )
              .flatMap((entry) => inboxItemsForAgent(target, entry)),
          };
        } finally {
          if (client !== origin) await client.close().catch(() => undefined);
        }
      },
    );
    const scans: InboxScanResult[] = [];
    for (let index = 0; index < settledScans.length; index += 1) {
      const result = settledScans[index]!;
      const target = selected[index]!;
      if (result.status === "fulfilled") {
        scans.push(result.value);
        continue;
      }
      if (target.status === "self" || options.server) throw result.reason;
      unavailable.push({
        serverId: target.serverId,
        host: target.label,
        status: "error",
        error: safeInboxText(
          result.reason instanceof Error ? result.reason.message : String(result.reason),
          "Unable to read this host.",
        ),
      });
    }

    if (
      workspaceReference &&
      !scans.some((scan) => scan.matchedWorkspace) &&
      unavailable.length === 0
    ) {
      throw {
        code: "INBOX_WORKSPACE_NOT_FOUND",
        message: `No workspace matches ${JSON.stringify(workspaceReference)}.`,
      } satisfies CommandError;
    }

    const allItems = sortItems(
      scans
        .flatMap((scan) => scan.items)
        .filter((item) => !options.state || item.state === options.state),
    );
    const limit = resultLimit(options.limit);
    const cursor = optionalText(options.cursor);
    let start = 0;
    if (cursor) {
      const index = allItems.findIndex((item) => item.id === cursor);
      if (index === -1) {
        throw {
          code: "INVALID_INBOX_CURSOR",
          message: "The inbox cursor is no longer present. Start a fresh read without --cursor.",
        } satisfies CommandError;
      }
      start = index + 1;
    }
    const items = allItems.slice(start, start + limit);
    const hasMore = start + items.length < allItems.length;
    const output: InboxOutput = {
      readOnly: true,
      source: "paseo-agent-state",
      observedAt: new Date().toISOString(),
      filter: {
        server: optionalText(options.server),
        workspace: workspaceReference,
        state: options.state ?? null,
      },
      counts: {
        total: allItems.length,
        pending: allItems.filter((item) => item.state === "pending").length,
        historical: allItems.filter((item) => item.state === "historical").length,
      },
      pageInfo: {
        limit,
        cursor,
        nextCursor: hasMore ? (items.at(-1)?.id ?? null) : null,
        hasMore,
        returned: items.length,
      },
      hosts: scans.map((scan) => scan.scan),
      unavailableHosts: unavailable,
      items,
    };
    return { type: "single", data: output, schema: inboxSchema };
  } finally {
    await origin.close().catch(() => undefined);
  }
}

const inboxItemSchema: OutputSchema<InboxItem> = {
  idField: "id",
  columns: [
    { header: "STATE", field: "state", width: 10 },
    { header: "KIND", field: "kind", width: 10 },
    { header: "HOST", field: "host", width: 14 },
    {
      header: "WORKSPACE",
      field: (item) => item.workspaceName ?? item.workspaceId ?? "-",
      width: 20,
    },
    { header: "AGENT", field: "agentTitle", width: 24 },
    { header: "SUMMARY", field: "summary", width: 40 },
  ],
};

export const inboxSchema: OutputSchema<InboxOutput> = {
  idField: (output) => output.items.map((item) => item.id).join("\n"),
  columns: [],
  renderHuman(result, options) {
    const outputs = result.type === "single" ? [result.data] : result.data;
    const output = outputs[0];
    if (!output) return "No agents need attention.";
    const lines = output.items.length
      ? [renderTable({ type: "list", data: output.items, schema: inboxItemSchema }, options)]
      : ["No agents need attention."];
    if (output.pageInfo.nextCursor)
      lines.push(`More items: rerun with --cursor ${output.pageInfo.nextCursor}`);
    if (output.unavailableHosts.length)
      lines.push(
        `Unavailable hosts: ${output.unavailableHosts.map((host) => host.host).join(", ")}`,
      );
    return lines.join("\n");
  },
};

export function createInboxCommand(): Command {
  return addJsonAndDaemonHostOptions(
    new Command("inbox")
      .description("List agent requests and unread results across hosts")
      .option("--workspace <name-or-id>", "Filter by exact workspace name or ID")
      .option("--server <id-or-label>", "Filter by exact server ID, registration ID, or host label")
      .addOption(
        new Option(
          "--state <state>",
          "Show pending requests or unread results (historical)",
        ).choices(["pending", "historical"]),
      )
      .option(
        "--limit <n>",
        `Maximum items to return (default ${DEFAULT_RESULT_LIMIT}, max ${MAX_RESULT_LIMIT})`,
      )
      .option("--cursor <item-id>", "Continue after an item ID returned as pageInfo.nextCursor"),
  ).action(withOutput(runInboxCommand));
}

export async function runInboxCommand(
  options: InboxOptions,
  _command: Command,
): Promise<SingleResult<InboxOutput>> {
  return listInbox(options);
}

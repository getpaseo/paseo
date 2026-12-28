import type {
  AgentSnapshotPayload,
  RecentProviderSessionDescriptorPayload,
} from "@getpaseo/protocol/messages";
import type { DaemonClient } from "../daemon-client.js";
import { requireHostFeature } from "../host-features/index.js";
import type { PaseoAgentProvider } from "../index.js";
import { toRequestOptions, type PaseoRequestOptions } from "../request-options/index.js";

/** A session a provider saved that no agent holds. */
export type PaseoRecentProviderSession = RecentProviderSessionDescriptorPayload;

export interface PaseoRecentProviderSessionsOptions extends PaseoRequestOptions {
  /** Only sessions of this directory. */
  cwd?: string;
  providers?: PaseoAgentProvider[];
  /** Only sessions active at or after this ISO 8601 time. */
  since?: string;
  /** At most 200. Defaults to 20. */
  limit?: number;
  /** Search text. Needs a host with `importSessionSearch`. */
  query?: string;
}

export interface PaseoRecentProviderSessionsResult {
  /** Latest activity first. */
  entries: PaseoRecentProviderSession[];
  /** Sessions left out because an agent holds them. */
  filteredAlreadyImportedCount?: number;
  /** Providers that could not list their sessions. */
  providerErrors?: Array<{ provider: string; message: string }>;
}

interface PaseoAgentImportBaseOptions extends PaseoRequestOptions {
  providerId: string;
  providerHandleId: string;
  /** Required by the daemon. */
  cwd: string;
  labels?: Record<string, string>;
}

/**
 * A session to import and where to put it. With neither target, the agent joins the workspace open
 * on `cwd`, or the host creates one. `workspaceId` needs a host with
 * `importSessionWorkspaceTarget`; a host that predates `newWorkspace` ignores it.
 */
export type PaseoAgentImportOptions = PaseoAgentImportBaseOptions &
  ({ workspaceId?: string; newWorkspace?: never } | { workspaceId?: never; newWorkspace?: true });

/** @package */
export async function listRecentProviderSessions(
  client: DaemonClient,
  options: PaseoRecentProviderSessionsOptions = {},
): Promise<PaseoRecentProviderSessionsResult> {
  const { cwd, providers, since, limit } = options;
  const query = options.query?.trim();
  if (query) {
    // COMPAT(importSessionSearch): added in v0.8.0, remove gate after 2027-03-02.
    // An older host ignores the query and would return every session.
    requireHostFeature(client, "importSessionSearch", "Update the host to search sessions.");
  }
  const { entries, filteredAlreadyImportedCount, providerErrors } =
    await client.fetchRecentProviderSessions({
      ...toRequestOptions(options),
      cwd,
      providers,
      since,
      limit,
      query: query || undefined,
    });
  return {
    entries,
    ...(filteredAlreadyImportedCount === undefined ? {} : { filteredAlreadyImportedCount }),
    ...(providerErrors === undefined ? {} : { providerErrors }),
  };
}

/** @package */
export async function importAgentSession(
  client: DaemonClient,
  options: PaseoAgentImportOptions,
): Promise<AgentSnapshotPayload> {
  const { providerId, providerHandleId, cwd, labels, workspaceId, newWorkspace } = options;
  if (workspaceId !== undefined && newWorkspace === true) {
    throw new Error("Pass workspaceId or newWorkspace, not both");
  }
  if (workspaceId !== undefined) {
    // COMPAT(importSessionWorkspaceTarget): added in v0.1.110, remove gate after 2027-01-16.
    // An older host ignores the target and would import into another workspace.
    requireHostFeature(
      client,
      "importSessionWorkspaceTarget",
      "Update the host to import into a chosen workspace.",
    );
  }
  return client.importAgent({
    ...toRequestOptions(options),
    providerId,
    providerHandleId,
    cwd,
    labels,
    workspaceId,
    newWorkspace,
  });
}

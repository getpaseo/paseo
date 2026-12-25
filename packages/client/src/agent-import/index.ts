import type { AgentProvider } from "@getpaseo/protocol/agent-types";
import type {
  AgentSnapshotPayload,
  RecentProviderSessionDescriptorPayload,
} from "@getpaseo/protocol/messages";
import type { DaemonClient } from "../daemon-client.js";
import { requireHostFeature } from "../host-features/index.js";
import { toRequestOptions, type PaseoRequestOptions } from "../request-options/index.js";

/** A session a provider holds on the host that can be imported as an agent. */
export type PaseoRecentProviderSession = RecentProviderSessionDescriptorPayload;

export interface PaseoRecentProviderSessionsOptions extends PaseoRequestOptions {
  /** Only sessions that ran in this directory. */
  cwd?: string;
  providers?: AgentProvider[];
  /** ISO timestamp; only sessions active since then. */
  since?: string;
  limit?: number;
  query?: string;
}

export interface PaseoRecentProviderSessionsResult {
  entries: PaseoRecentProviderSession[];
  filteredAlreadyImportedCount?: number;
  /** Providers that could not be asked; `entries` holds what the others returned. */
  providerErrors?: Array<{ provider: string; message: string }>;
}

export interface PaseoAgentImportOptions extends PaseoRequestOptions {
  providerId: string;
  providerHandleId: string;
  /** The session's directory. */
  cwd: string;
  /** Import into this workspace, whose directory is `cwd`, instead of the one opened for `cwd`. */
  workspaceId?: string;
  /**
   * Import into a new workspace for `cwd`. Excludes `workspaceId`. An older host ignores this and
   * reuses the workspace already open for `cwd`.
   */
  newWorkspace?: boolean;
  labels?: Record<string, string>;
}

export async function listRecentProviderSessions(
  client: Pick<DaemonClient, "hostFeatures" | "fetchRecentProviderSessions">,
  options: PaseoRecentProviderSessionsOptions | undefined,
): Promise<PaseoRecentProviderSessionsResult> {
  const { requestId, timeoutMs, ...filter } = options ?? {};
  if (filter.query) {
    // COMPAT(importSessionSearch): added in v0.8.0, remove gate after 2027-03-02.
    requireHostFeature(client, "importSessionSearch", "Update the host to search sessions.");
  }
  const { requestId: _requestId, ...result } = await client.fetchRecentProviderSessions({
    ...filter,
    ...toRequestOptions({ requestId, timeoutMs }),
  });
  return result;
}

export async function importProviderSession(
  client: Pick<DaemonClient, "hostFeatures" | "importAgent">,
  options: PaseoAgentImportOptions,
): Promise<AgentSnapshotPayload> {
  const { requestId, timeoutMs, ...session } = options;
  if (session.workspaceId) {
    // COMPAT(importSessionWorkspaceTarget): added in v0.1.110, remove gate after 2027-01-16.
    requireHostFeature(
      client,
      "importSessionWorkspaceTarget",
      "Update the host to import into a workspace.",
    );
  }
  return client.importAgent(session, toRequestOptions({ requestId, timeoutMs }));
}

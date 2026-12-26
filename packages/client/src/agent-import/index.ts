import type {
  AgentSnapshotPayload,
  RecentProviderSessionDescriptorPayload,
} from "@getpaseo/protocol/messages";
import type { DaemonClient } from "../daemon-client.js";
import { requireHostFeature } from "../host-features/index.js";
import type { PaseoAgentProvider } from "../index.js";
import { toRequestOptions, type PaseoRequestOptions } from "../request-options/index.js";

/** A provider session on the host that Paseo can import. */
export type PaseoRecentProviderSession = RecentProviderSessionDescriptorPayload;

export interface PaseoRecentProviderSessionsOptions extends PaseoRequestOptions {
  cwd?: string;
  providers?: PaseoAgentProvider[];
  /** ISO 8601 timestamp. Leaves out sessions idle since before it. */
  since?: string;
  limit?: number;
  query?: string;
}

export interface PaseoRecentProviderSessionsResult {
  entries: PaseoRecentProviderSession[];
  filteredAlreadyImportedCount?: number;
  /** Providers that could not be listed. The others' sessions are still in `entries`. */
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
 * The imported agent lands in `workspaceId`, in a new workspace with `newWorkspace`, or in the
 * workspace already open on `cwd`.
 */
export type PaseoAgentImportOptions = PaseoAgentImportBaseOptions &
  ({ workspaceId?: string; newWorkspace?: never } | { workspaceId?: never; newWorkspace?: true });

/** @package */
export async function listRecentProviderSessions(
  client: DaemonClient,
  options: PaseoRecentProviderSessionsOptions = {},
): Promise<PaseoRecentProviderSessionsResult> {
  const { requestId, timeoutMs, ...filters } = options;
  // An older host ignores `query` and lists everything. The host trims it, so blank means unset.
  if (filters.query?.trim()) {
    // COMPAT(importSessionSearch): added in v0.8.0, remove gate after 2027-03-02.
    requireHostFeature(client, "importSessionSearch", "Update the host to search sessions.");
  }
  const { entries, filteredAlreadyImportedCount, providerErrors } =
    await client.fetchRecentProviderSessions({
      ...filters,
      ...toRequestOptions({ requestId, timeoutMs }),
    });
  return { entries, filteredAlreadyImportedCount, providerErrors };
}

/** @package */
export async function importProviderSession(
  client: DaemonClient,
  options: PaseoAgentImportOptions,
): Promise<AgentSnapshotPayload> {
  const { providerId, providerHandleId, cwd, labels, workspaceId, newWorkspace } = options;
  // The types refuse this; a JavaScript caller can still write it.
  if (workspaceId !== undefined && newWorkspace) {
    throw new Error("Import targets either workspaceId or a new workspace, not both");
  }
  return client.importAgent({
    providerId,
    providerHandleId,
    cwd,
    labels,
    workspaceId,
    newWorkspace,
    ...toRequestOptions(options),
  });
}

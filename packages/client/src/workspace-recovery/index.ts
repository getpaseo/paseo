import type { ArchivedWorkspacePayload, WorkspaceRecoveryState } from "@getpaseo/protocol/messages";
import type { DaemonClient } from "../daemon-client.js";
import { requireHostFeature } from "../host-features/index.js";
import { toRequestOptions, type PaseoRequestOptions } from "../request-options/index.js";

/** Whether an archived workspace can be restored, and what restoring it does. */
export type PaseoWorkspaceRecoveryState = WorkspaceRecoveryState;
export type PaseoArchivedWorkspace = ArchivedWorkspacePayload;

export interface PaseoWorkspaceArchivedListOptions extends PaseoRequestOptions {
  /** Page size, at most 200. Defaults to 50. */
  limit?: number;
  query?: string;
  workspaceId?: string;
  includeBackground?: boolean;
  /** Returns rows archived before this one. Pass the last row of the previous page. */
  before?: { archivedAt: string; workspaceId: string };
  signal?: AbortSignal;
}

export interface PaseoWorkspaceArchivedListResult {
  /** Latest archive first. */
  workspaces: PaseoArchivedWorkspace[];
  hasMore: boolean;
}

const DEFAULT_ARCHIVED_PAGE_SIZE = 50;

export async function listArchivedWorkspaces(
  client: DaemonClient,
  options: PaseoWorkspaceArchivedListOptions = {},
): Promise<PaseoWorkspaceArchivedListResult> {
  const { requestId, timeoutMs, limit = DEFAULT_ARCHIVED_PAGE_SIZE, ...query } = options;
  // COMPAT(workspaceArchiveList): added in v0.21.0, remove gate after 2027-06-07.
  requireHostFeature(
    client,
    "workspaceArchiveList",
    "Update the host to list archived workspaces.",
  );
  if (query.before) {
    // COMPAT(archiveHeads): added in v0.21.3, remove gate after 2027-06-13.
    // An older host ignores the cursor and would return the first page forever.
    requireHostFeature(client, "archiveHeads", "Update the host to page archived workspaces.");
  }
  return client.listArchivedWorkspaces({ ...query, limit, timeout: timeoutMs }, requestId);
}

export async function inspectWorkspaceRecovery(
  client: DaemonClient,
  workspaceId: string,
  options?: PaseoRequestOptions,
): Promise<PaseoWorkspaceRecoveryState> {
  requireWorkspaceRecovery(client);
  const { requestId, timeout } = toRequestOptions(options);
  return client.inspectWorkspaceRecovery(workspaceId, requestId, timeout);
}

export async function restoreWorkspace(
  client: DaemonClient,
  workspaceId: string,
  options?: PaseoRequestOptions,
): Promise<void> {
  requireWorkspaceRecovery(client);
  const { requestId, timeout } = toRequestOptions(options);
  await client.restoreWorkspace(workspaceId, requestId, timeout);
}

function requireWorkspaceRecovery(client: DaemonClient): void {
  // COMPAT(workspaceRecovery): added in v0.1.105, remove gate after 2027-01-11.
  requireHostFeature(client, "workspaceRecovery", "Update the host to restore workspaces.");
}

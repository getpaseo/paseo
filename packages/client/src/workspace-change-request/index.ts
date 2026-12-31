import type { WorkspaceChangeRequest } from "@getpaseo/protocol/messages";
import type { DaemonClient } from "../daemon-client.js";
import { requireHostFeature } from "../host-features/index.js";
import { toRequestOptions, type PaseoRequestOptions } from "../request-options/index.js";

export type {
  ChangeRequest,
  ChangeRequestCheck,
  WorkspaceChangeRequest,
} from "@getpaseo/protocol/messages";

export async function refreshWorkspaceChangeRequest(
  client: DaemonClient,
  workspaceId: string,
  options?: PaseoRequestOptions,
): Promise<WorkspaceChangeRequest> {
  // COMPAT(workspaceChangeRequest): added in v0.23.0, remove gate after 2027-06-28.
  requireHostFeature(
    client,
    "workspaceChangeRequest",
    "Update the host to refresh a workspace's change request.",
  );
  const { requestId, timeout } = toRequestOptions(options);
  return client.refreshWorkspaceChangeRequest(workspaceId, requestId, timeout);
}

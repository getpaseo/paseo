import type { WorkspaceProjectDescriptorPayload } from "@getpaseo/protocol/messages";
import type { DaemonClient } from "../daemon-client.js";
import { requireHostFeature } from "../host-features/index.js";
import { toRequestOptions, type PaseoRequestOptions } from "../request-options/index.js";

export interface PaseoProjectRemoveOptions extends PaseoRequestOptions {
  /** Remove even when a workspace has archive warnings. */
  force?: boolean;
}

export async function addProject(
  client: Pick<DaemonClient, "hostFeatures" | "addProject">,
  cwd: string,
  options: PaseoRequestOptions | undefined,
): Promise<WorkspaceProjectDescriptorPayload> {
  // COMPAT(projectAdd): added in v0.1.97, drop the gate when floor >= v0.1.97.
  requireHostFeature(client, "projectAdd", "Update the host to add projects.");
  const { requestId, timeout } = toRequestOptions(options);
  const { project, error } = await client.addProject(cwd, requestId, timeout);
  if (error !== null || !project) {
    throw new Error(error ?? `The daemon did not add a project for ${cwd}`);
  }
  return project;
}

export async function renameProject(
  client: Pick<DaemonClient, "renameProject">,
  projectId: string,
  customName: string | null,
  options: PaseoRequestOptions | undefined,
): Promise<{ customName: string | null }> {
  const { requestId, timeout } = toRequestOptions(options);
  return client.renameProject(projectId, customName, requestId, timeout);
}

export async function removeProject(
  client: Pick<DaemonClient, "hostFeatures" | "removeProject">,
  projectId: string,
  options: PaseoProjectRemoveOptions | undefined,
): Promise<{ removedWorkspaceIds: string[] }> {
  // COMPAT(projectRemove): added in v0.1.97, drop the gate when floor >= v0.1.97.
  requireHostFeature(client, "projectRemove", "Update the host to remove projects.");
  return client.removeProject(projectId, { force: options?.force, ...toRequestOptions(options) });
}

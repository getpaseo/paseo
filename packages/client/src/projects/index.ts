import type {
  ProjectListRequestMessage,
  ProjectListResponseMessage,
  ProjectRemoveBlockedWorkspace,
  SessionOutboundMessage,
  WorkspaceProjectDescriptorPayload,
} from "@getpaseo/protocol/messages";
// The core module, not `daemon-client.js`: that one carries the strict codec, which lean entry
// points must not load.
import { ProjectRemoveBlockedError } from "../daemon-client-core.js";
import type { DaemonClient } from "../daemon-client.js";
import { requireHostFeature } from "../host-features/index.js";
import { toRequestOptions, type PaseoRequestOptions } from "../request-options/index.js";

export type { ProjectRemoveBlockedWorkspace };
export type PaseoProject = WorkspaceProjectDescriptorPayload;
export type PaseoProjectListOptions = Omit<ProjectListRequestMessage, "type" | "requestId"> & {
  requestId?: string;
};
export type PaseoProjectListResult = ProjectListResponseMessage["payload"];
export type PaseoProjectUpdate = Extract<
  SessionOutboundMessage,
  { type: "project.update" }
>["payload"];
export type PaseoProjectUpdateHandler = (update: PaseoProjectUpdate) => void;

export type PaseoProjectRemoveResult =
  | { readonly status: "removed"; readonly removedWorkspaceIds: string[] }
  /** The project was kept. `blocked` says which workspaces warned; `force` removes it anyway. */
  | { readonly status: "blocked"; readonly blocked: ProjectRemoveBlockedWorkspace[] };

export interface PaseoProjectActions {
  list(options?: PaseoProjectListOptions): Promise<PaseoProjectListResult>;
  subscribe(handler: PaseoProjectUpdateHandler): () => void;
  /** Registers a directory on the host as a project. */
  add(cwd: string, options?: PaseoRequestOptions): Promise<PaseoProject>;
  /** `null` returns to the name Paseo derives. */
  rename(
    projectId: string,
    customName: string | null,
    options?: PaseoRequestOptions,
  ): Promise<{ customName: string | null }>;
  /**
   * Removes the project and archives its workspaces. Resolves to `blocked` when Paseo or a plugin
   * warns about a workspace. Waits without a deadline unless `timeoutMs` is set.
   */
  remove(
    projectId: string,
    options?: PaseoRequestOptions & { force?: boolean },
  ): Promise<PaseoProjectRemoveResult>;
}

/** @package */
export function createProjectActions(input: {
  client: DaemonClient;
  subscribeEvent: (
    event: "project.update",
    update: (message: SessionOutboundMessage) => void,
  ) => () => void;
}): PaseoProjectActions {
  const { client, subscribeEvent } = input;
  return {
    list: (options) => client.listProjects(options),
    subscribe: (handler) =>
      subscribeEvent("project.update", (message) => {
        if (message.type === "project.update") handler(message.payload);
      }),
    add: async (cwd, options) => {
      // COMPAT(projectAdd): added in v0.1.97, drop the gate when floor >= v0.1.97.
      requireHostFeature(client, "projectAdd", "Update the host to add projects.");
      const { requestId, timeout } = toRequestOptions(options);
      const { project, error } = await client.addProject(cwd, requestId, timeout);
      if (!project) throw new Error(error ?? "The host did not add the project");
      return project;
    },
    rename: async (projectId, customName, options) => {
      const { requestId, timeout } = toRequestOptions(options);
      return client.renameProject(projectId, customName, requestId, timeout);
    },
    remove: async (projectId, options) => {
      // COMPAT(projectRemove): added in v0.1.97, drop the gate when floor >= v0.1.97.
      requireHostFeature(client, "projectRemove", "Update the host to remove projects.");
      try {
        const { removedWorkspaceIds } = await client.removeProject(projectId, {
          force: options?.force,
          ...toRequestOptions(options),
        });
        return { status: "removed", removedWorkspaceIds };
      } catch (error) {
        // A blocked removal is an answer, not a failure, and plugins cannot name the error class.
        if (error instanceof ProjectRemoveBlockedError) {
          return { status: "blocked", blocked: error.blocked };
        }
        throw error;
      }
    },
  };
}

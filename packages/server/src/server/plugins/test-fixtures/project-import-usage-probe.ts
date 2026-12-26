import type { PluginServerContext } from "@getpaseo/plugin/server";

/**
 * Calls `paseo.projects` writes, session listing and import, and `paseo.usage`, and reports each
 * outcome. Runs unchanged in a test and inside a server plugin, so every plugin context is held
 * to the same calls. It adds `newProjectDirectory` as a project and removes it again; when adding
 * is refused it aims the other project writes at `projectId`.
 */
export async function probeProjectImportUsage(
  paseo: Pick<PluginServerContext["paseo"], "projects" | "agents" | "usage">,
  input: {
    newProjectDirectory: string;
    projectId: string;
    workspaceId: string;
    workspaceDirectory: string;
    providerHandleId: string;
  },
) {
  let { projectId } = input;
  async function outcome(call: () => Promise<unknown>): Promise<string> {
    try {
      await call();
      return "ok";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  return {
    addProject: await outcome(async () => {
      projectId = (await paseo.projects.add(input.newProjectDirectory)).projectId;
    }),
    renameProject: await outcome(() => paseo.projects.rename(projectId, "probed")),
    removeProject: await outcome(() => paseo.projects.remove(projectId)),
    listSessions: await outcome(() =>
      paseo.agents.listRecentProviderSessions({ providers: ["claude"] }),
    ),
    importSession: await outcome(() =>
      paseo.agents.import({
        providerId: "claude",
        providerHandleId: input.providerHandleId,
        cwd: input.workspaceDirectory,
        workspaceId: input.workspaceId,
      }),
    ),
    usage: await outcome(() => paseo.usage.list()),
  };
}

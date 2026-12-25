import type { PluginServerContext } from "@getpaseo/plugin/server";

/**
 * Calls the project, agent import and usage methods and reports each outcome. Runs unchanged in a
 * test and inside a server plugin, so every plugin context is held to the same calls.
 *
 * Project changes target the project `add` registered. When `add` fails they target
 * `existingProjectId`, so a denied context is still asked to change a real project.
 */
export async function probeHostSetup(
  paseo: Pick<PluginServerContext["paseo"], "projects" | "agents" | "usage">,
  input: { sessionDir: string; projectDir: string; existingProjectId: string; handle: string },
) {
  async function outcome(call: () => Promise<unknown>): Promise<string> {
    try {
      await call();
      return "ok";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  let projectId = input.existingProjectId;
  return {
    usage: await outcome(() => paseo.usage.list()),
    listSessions: await outcome(() =>
      // Only the fake provider: the built-in ones read this machine's real session history.
      paseo.agents.listRecentProviderSessions({ providers: ["claude"], cwd: input.sessionDir }),
    ),
    importSession: await outcome(() =>
      paseo.agents.import({
        providerId: "claude",
        providerHandleId: input.handle,
        cwd: input.sessionDir,
      }),
    ),
    addProject: await outcome(async () => {
      projectId = (await paseo.projects.add(input.projectDir)).projectId;
    }),
    renameProject: await outcome(() => paseo.projects.rename(projectId, "Probed")),
    removeProject: await outcome(() => paseo.projects.remove(projectId)),
  };
}

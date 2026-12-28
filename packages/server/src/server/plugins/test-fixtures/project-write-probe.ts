import type { PluginServerContext } from "@getpaseo/plugin/server";

/**
 * Calls every `paseo.projects` write and reports each outcome. Runs unchanged in a test and inside
 * a server plugin, so every plugin context is held to the same calls. It adds `directory`, then
 * renames and removes that project; when adding is refused it aims both at `projectId`.
 */
export async function probeProjectWrites(
  paseo: Pick<PluginServerContext["paseo"], "projects">,
  input: { directory: string; projectId: string },
) {
  let { projectId } = input;
  async function outcome(call: () => Promise<string>): Promise<string> {
    try {
      return await call();
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  return {
    add: await outcome(async () => {
      projectId = (await paseo.projects.add(input.directory)).projectId;
      return "ok";
    }),
    rename: await outcome(async () => {
      await paseo.projects.rename(projectId, "Probed");
      return "ok";
    }),
    remove: await outcome(async () => {
      const result = await paseo.projects.remove(projectId);
      if (result.status === "removed") return "removed";
      const codes = result.blocked.flatMap((entry) =>
        entry.warnings.map((warning) => warning.code),
      );
      return `blocked by ${codes.join()}, ${result.removedWorkspaceIds.length} archived`;
    }),
  };
}

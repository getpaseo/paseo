import type { PluginServerContext } from "@getpaseo/plugin/server";

/**
 * Lists the sessions a directory holds, then imports one. Runs unchanged in a test and inside a
 * server plugin, so every plugin context is held to the same calls.
 */
export async function probeSessionImport(
  paseo: Pick<PluginServerContext["paseo"], "agents">,
  input: { cwd: string; providerHandleId: string; workspaceId: string },
) {
  const { cwd, providerHandleId, workspaceId } = input;
  async function outcome(call: () => Promise<string>): Promise<string> {
    try {
      return await call();
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  return {
    list: await outcome(async () => {
      const { entries } = await paseo.agents.listRecentProviderSessions({
        cwd,
        providers: ["pi"],
      });
      return entries
        .map((entry) => entry.providerHandleId)
        .sort()
        .join(",");
    }),
    import: await outcome(async () => {
      await paseo.agents.import({
        providerId: "pi",
        providerHandleId,
        cwd,
        workspaceId,
        // A reply the host drops must fail here rather than after the default minute.
        timeoutMs: 15_000,
      });
      return "ok";
    }),
  };
}

import type { PluginServerContext } from "@getpaseo/plugin/server";

/**
 * Calls a representative spread of agent handle methods and reports each outcome. Runs unchanged in
 * a test and inside a server plugin, so every plugin context is held to the same calls.
 */
export async function probeAgentControl(
  paseo: Pick<PluginServerContext["paseo"], "agents">,
  agentId: string,
) {
  const agent = paseo.agents.ref(agentId);
  async function outcome(call: () => Promise<unknown>): Promise<string> {
    try {
      await call();
      return "ok";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  return {
    search: await outcome(() => agent.timeline.search("Initial")),
    listPrompts: await outcome(() => agent.timeline.listPrompts()),
    buildForkContext: await outcome(() => agent.buildForkContext()),
    update: await outcome(() => agent.update({ labels: { probed: "yes" } })),
    applyConfig: await outcome(() => agent.applyConfig({ model: "test" })),
    clearAttention: await outcome(() => agent.clearAttention()),
    listSubagents: await outcome(() => agent.providerSubagents.list({ includeArchived: true })),
    subagentTimeline: await outcome(() => agent.providerSubagents.timeline("missing")),
    archiveSubagents: await outcome(() => agent.providerSubagents.archive()),
    cancel: await outcome(() => agent.cancel()),
    delete: await outcome(() => agent.delete()),
  };
}

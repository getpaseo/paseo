import type { FetchAgentsEntry } from "@getpaseo/client/internal/daemon-client";
import type { AgentDirectoryDelta } from "./agent-directory-sync";
import { acceptAgentDirectoryUpdate } from "./agent-directory-update-policy";
import { resolveProjectPlacement } from "./project-placement";

export function reconcileAgentDirectory(input: {
  snapshot: FetchAgentsEntry[];
  deltas: readonly AgentDirectoryDelta[];
}): FetchAgentsEntry[] {
  const entries = new Map(input.snapshot.map((entry) => [entry.agent.id, entry]));

  for (const delta of input.deltas) {
    if (delta.kind === "remove") {
      entries.delete(delta.agentId);
      continue;
    }
    const previousEntry = entries.get(delta.agent.id);
    const acceptedAgent = acceptAgentDirectoryUpdate(previousEntry?.agent, delta.agent);
    // An upsert without a project keeps the one already known; null means no project.
    const deltaProject =
      acceptedAgent === delta.agent && delta.project !== undefined ? delta.project : undefined;
    entries.set(delta.agent.id, {
      agent: acceptedAgent,
      project: resolveProjectPlacement({
        projectPlacement: deltaProject === undefined ? previousEntry?.project : deltaProject,
        cwd: delta.agent.cwd,
      }),
    });
  }

  return Array.from(entries.values());
}

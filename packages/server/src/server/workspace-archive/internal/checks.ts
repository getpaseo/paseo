import type { WorkspaceArchiveWarning } from "@getpaseo/protocol/messages";

import type { AgentManager } from "../../agent/agent-manager.js";
import type { WorkspaceBacking } from "./backing.js";
import type { PluginLifecycleEmitContext } from "../../plugins/lifecycle/index.js";

export interface WorkspaceArchiveCheckTarget {
  readonly workspaceIds: readonly string[];
  readonly backing: WorkspaceBacking | null;
  readonly willDispose: boolean;
  readonly actorAgentId?: string;
  readonly caller?: PluginLifecycleEmitContext;
}

export interface WorkspaceArchiveCheck {
  readonly name: string;
  readonly kind: "built-in" | "plugin";
  /** Side-effect free. A throw is reported as a `check_failed` warning. */
  check(
    target: WorkspaceArchiveCheckTarget,
    options: { signal: AbortSignal },
  ): Promise<WorkspaceArchiveWarning[]>;
}

function isAgentRunningForArchive(agent: {
  lifecycle?: string;
  activeTurnId?: string | null;
  pendingTurnClaim?: string | null;
}): boolean {
  return (
    agent.lifecycle === "running" || Boolean(agent.activeTurnId) || Boolean(agent.pendingTurnClaim)
  );
}

export function createRunningAgentsCheck(
  agentManager: Pick<AgentManager, "listAgents">,
): WorkspaceArchiveCheck {
  return {
    name: "agents.running",
    kind: "built-in",
    async check(target) {
      if (target.workspaceIds.length === 0) {
        return [];
      }
      const workspaceIdSet = new Set(target.workspaceIds);
      const runningAgents = agentManager
        .listAgents()
        .filter(
          (agent) =>
            agent.workspaceId !== undefined &&
            workspaceIdSet.has(agent.workspaceId) &&
            agent.id !== target.actorAgentId &&
            isAgentRunningForArchive(agent),
        );
      const count = runningAgents.length;
      if (count === 0) {
        return [];
      }
      return [
        {
          code: "agents.running",
          params: { count },
          message:
            count === 1
              ? "1 agent is still running and will be stopped."
              : `${count} agents are still running and will be stopped.`,
        },
      ];
    },
  };
}

export function createBackingDisposalCheck(options?: {
  inspectDisposalCache?: Map<string, Promise<WorkspaceArchiveWarning[]>>;
}): WorkspaceArchiveCheck {
  return {
    name: "backing.disposal",
    kind: "built-in",
    async check(target, { signal }) {
      if (!target.willDispose || !target.backing) {
        return [];
      }
      const cache = options?.inspectDisposalCache;
      if (cache) {
        let pending = cache.get(target.backing.key);
        if (!pending) {
          pending = target.backing.inspectDisposal({ signal });
          cache.set(target.backing.key, pending);
        }
        return pending;
      }
      return target.backing.inspectDisposal({ signal });
    },
  };
}

export async function runArchiveChecks(
  checks: readonly WorkspaceArchiveCheck[],
  target: WorkspaceArchiveCheckTarget,
  options: {
    signal: AbortSignal;
    skipBuiltInChecks?: boolean;
  },
): Promise<WorkspaceArchiveWarning[]> {
  // Plugin checks may take seconds, so the built-in checks read live state, such as running
  // agents, after them and as close to the mutation as possible.
  const pluginWarnings = await runCheckGroup(
    checks.filter((check) => check.kind === "plugin"),
    target,
    options.signal,
  );
  const builtInWarnings = options.skipBuiltInChecks
    ? []
    : await runCheckGroup(
        checks.filter((check) => check.kind === "built-in"),
        target,
        options.signal,
      );
  return [...builtInWarnings, ...pluginWarnings];
}

async function runCheckGroup(
  checks: readonly WorkspaceArchiveCheck[],
  target: WorkspaceArchiveCheckTarget,
  signal: AbortSignal,
): Promise<WorkspaceArchiveWarning[]> {
  const results = await Promise.all(
    checks.map(async (check): Promise<WorkspaceArchiveWarning[]> => {
      if (signal.aborted) {
        return [];
      }
      try {
        return await check.check(target, { signal });
      } catch (error) {
        if (signal.aborted) {
          return [];
        }
        const message =
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : `Archive check "${check.name}" failed.`;
        return [{ code: "check_failed", message }];
      }
    }),
  );

  return results.flat();
}

/** One line for a client that shows only `error`. A plugin's warning names the plugin. */
export function formatArchiveWarningsSummary(warnings: readonly WorkspaceArchiveWarning[]): string {
  const [first] = warnings;
  if (!first) {
    return "Workspace archive was blocked.";
  }
  const firstLine = first.plugin ? `${first.plugin.name}: ${first.message}` : first.message;
  const more = warnings.length - 1;
  if (more === 0) {
    return firstLine;
  }
  return `${firstLine} (+${more} more warning${more === 1 ? "" : "s"})`;
}

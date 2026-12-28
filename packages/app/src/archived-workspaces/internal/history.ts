import type { Agent } from "@/stores/session-store";
import { latestArchiveFirst, type ArchivedWorkspace } from "./hosts";

// COMPAT(workspaceArchiveList): added in v0.21.0, remove after 2027-06-07. A host without the
// capability cannot list archived workspaces, so search infers them from its agent history.

/** What an agent says about the workspace it ran in. */
type HistoryAgent = Pick<
  Agent,
  | "id"
  | "serverId"
  | "workspaceId"
  | "title"
  | "provider"
  | "cwd"
  | "lastActivityAt"
  | "archivedAt"
  | "projectPlacement"
>;

/** Which workspaces each host still lists as active. */
export type ActiveWorkspaceIdsByServer = ReadonlyMap<string, ReadonlySet<string>>;

function lastPathSegment(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function checkoutBranch(agent: HistoryAgent): string | null {
  const checkout = agent.projectPlacement?.checkout;
  return checkout?.isGit ? checkout.currentBranch : null;
}

/**
 * Folds agent history into one entry per archived workspace, newest archive first. A
 * workspace its host still lists is active, so it is left out. So is an inactive workspace
 * with no archived agent: the user never put it away (a background workspace, for example).
 */
export function groupArchivedWorkspaces(input: {
  agents: readonly HistoryAgent[];
  activeIds: ActiveWorkspaceIdsByServer;
}): ArchivedWorkspace[] {
  const byKey = new Map<string, ArchivedWorkspace & { archivedAtOrNull: Date | null }>();
  const newestFirst = [...input.agents].sort(
    (left, right) => right.lastActivityAt.getTime() - left.lastActivityAt.getTime(),
  );
  for (const agent of newestFirst) {
    const workspaceId = agent.workspaceId;
    if (!workspaceId || input.activeIds.get(agent.serverId)?.has(workspaceId)) continue;
    const key = `${agent.serverId}:${workspaceId}`;
    const archivedAt = agent.archivedAt ? new Date(agent.archivedAt) : null;
    const summary = { id: agent.id, title: agent.title ?? null, provider: agent.provider };
    const existing = byKey.get(key);
    if (existing) {
      existing.agents.push(summary);
      if (archivedAt && (!existing.archivedAtOrNull || archivedAt > existing.archivedAtOrNull)) {
        existing.archivedAtOrNull = archivedAt;
      }
      continue;
    }
    // The most recent agent describes the workspace: it saw its latest name and branch.
    const placement = agent.projectPlacement;
    byKey.set(key, {
      key,
      serverId: agent.serverId,
      workspaceId,
      name: placement?.workspaceName || lastPathSegment(agent.cwd),
      projectName: placement?.projectName ?? null,
      projectKey: placement?.projectKey ?? null,
      branch: checkoutBranch(agent),
      archivedAt: archivedAt ?? new Date(0),
      archivedAtOrNull: archivedAt,
      agents: [summary],
    });
  }

  const archived: ArchivedWorkspace[] = [];
  for (const { archivedAtOrNull, ...workspace } of byKey.values()) {
    if (archivedAtOrNull) archived.push({ ...workspace, archivedAt: archivedAtOrNull });
  }
  return archived.sort(latestArchiveFirst);
}

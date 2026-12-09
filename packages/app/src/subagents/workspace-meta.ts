import type { MetaRowItem, WorkspaceMetaFacts } from "@/components/sidebar/workspace-meta-row";
import { selectCheckSummary } from "@/components/sidebar/workspace-meta-row/check-summary";

/**
 * Whether a subagent lives somewhere other than the pane that lists it, so opening it leaves
 * this workspace. A daemon that sends no workspace id cannot say, and the row stays here.
 */
export function isInOtherWorkspace(input: {
  serverId: string;
  workspaceId: string;
  rowServerId: string;
  rowWorkspaceId: string | null | undefined;
}): boolean {
  return (
    input.rowServerId !== input.serverId ||
    (input.rowWorkspaceId != null && input.rowWorkspaceId !== input.workspaceId)
  );
}

/**
 * What a subagent row says about the workspace it runs in, when that is not this one: where it
 * lives, then the branch and its change request, CI and diff.
 *
 * A fixed set rather than the sidebar's display preferences. The sidebar hides the branch by
 * default because a row there already sits under its project; a subagent row has no such
 * context, so the branch is the thing that says which worktree this is.
 *
 * `null` means the workspace is unknown to this client — archived, not yet loaded, or an older
 * daemon — and the row keeps the layout it had before it knew about workspaces.
 *
 * On compact a row has about 244pt for text. CI drops its word, and the diff gives way once a
 * change request is there to say what the work is, so the branch stays readable.
 */
export function selectSubagentMetaItems(input: {
  facts: WorkspaceMetaFacts | null;
  currentProjectId: string | null;
  crossHost: boolean;
  hasHostBadge: boolean;
  compact: boolean;
}): MetaRowItem[] | null {
  const { facts, currentProjectId, crossHost, hasHostBadge, compact } = input;
  if (!facts) return null;

  const items: MetaRowItem[] = [];
  const otherProject = crossHost || facts.projectId !== currentProjectId;

  if (crossHost && hasHostBadge) {
    items.push({ kind: "host" });
  }
  if (otherProject) {
    items.push({ kind: "project", name: facts.projectName });
  }
  if (facts.currentBranch) {
    items.push({ kind: "branch", name: facts.currentBranch });
  } else if (!otherProject) {
    // A folder that is not a git repository has no branch, so its name is all there is to say.
    items.push({ kind: "project", name: facts.workspaceName });
  }
  if (facts.prHint) {
    items.push({ kind: "changeRequest", hint: facts.prHint });
    const summary = selectCheckSummary(facts.prHint);
    if (summary) {
      items.push({ kind: "checks", summary, label: !compact });
    }
  }
  if (facts.diffStat && !(compact && facts.prHint)) {
    items.push({ kind: "diff", ...facts.diffStat });
  }
  return items;
}

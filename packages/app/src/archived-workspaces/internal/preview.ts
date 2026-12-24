import { useSessionStore } from "@/stores/session-store";
import { readWorkspaceHead } from "./head";
import { connectedArchiveHosts, isWorkspaceActive } from "./host-search";
import { latestArchiveFirst, type ArchivedWorkspace } from "./hosts";

export interface HeldArchivedWorkspaces {
  /** Latest archive first. The same array until a workspace leaves. */
  get(): readonly ArchivedWorkspace[];
  release(): void;
}

function stillArchived(workspaces: readonly ArchivedWorkspace[]): readonly ArchivedWorkspace[] {
  return workspaces.filter(
    (workspace) => !isWorkspaceActive(workspace.serverId, workspace.workspaceId),
  );
}

/**
 * The latest archived workspaces in the connected hosts' synced heads, taken now and held. A
 * workspace archived later does not enter, so a list built on them never grows under the user.
 * A workspace unarchived since leaves, and the next older one moves up. A host that keeps no head
 * adds none.
 */
export function holdLatestArchivedWorkspaces(input: {
  includeBackground: boolean;
  serverId?: string;
  onChange(): void;
}): HeldArchivedWorkspaces {
  const taken: ArchivedWorkspace[] = [];
  for (const host of connectedArchiveHosts().listing) {
    if (input.serverId && host.serverId !== input.serverId) continue;
    const head = host.head ? readWorkspaceHead(host.serverId, host.head) : null;
    for (const row of head?.rows ?? []) {
      if (input.includeBackground || !row.background) taken.push(row.workspace);
    }
  }
  taken.sort(latestArchiveFirst);
  let current = stillArchived(taken);
  const stop = useSessionStore.subscribe((state, previous) => {
    if (state.sessions === previous.sessions) return;
    const next = stillArchived(taken);
    if (next.length === current.length && next.every((row, index) => row === current[index])) {
      return;
    }
    current = next;
    input.onChange();
  });
  return { get: () => current, release: stop };
}

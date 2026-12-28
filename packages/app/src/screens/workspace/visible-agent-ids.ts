import { useRef } from "react";
import {
  collectAllPanes,
  findPaneById,
  type WorkspaceLayout,
} from "@/stores/workspace-layout-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { deriveWorkspacePaneState } from "./workspace-pane-state";

export function selectVisibleAgentIds(input: {
  layout: WorkspaceLayout | null;
  tabs: WorkspaceTab[];
  routeFocused: boolean;
  focusedPaneOnly: boolean;
  explorerPaneId?: string | null;
  explorerVisible?: boolean;
}): string[] {
  if (!input.routeFocused || !input.layout) {
    return [];
  }
  const mainPanes = collectAllPanes(input.layout.root).filter(
    (pane) =>
      pane.id !== input.explorerPaneId &&
      (!input.focusedPaneOnly || pane.id === input.layout?.focusedPaneId),
  );
  // A phone's Explorer is an overlay over a pane that stays hidden in the layout, so
  // `explorerVisible`, not the pane, says whether it is on screen.
  const explorer = findPaneById(input.layout.root, input.explorerPaneId);
  const explorerShown = input.explorerVisible ?? explorer?.hidden !== true;
  const panes = explorer && explorerShown ? [...mainPanes, explorer] : mainPanes;

  const targets = panes.flatMap((pane) => {
    const target = deriveWorkspacePaneState({ pane, tabs: input.tabs }).activeTab?.descriptor
      .target;
    return target ? [target] : [];
  });
  return [
    ...new Set(targets.flatMap((target) => (target.kind === "agent" ? [target.agentId] : []))),
  ].sort();
}

export function useVisibleAgentIds(input: {
  layout: WorkspaceLayout | null;
  tabs: WorkspaceTab[];
  routeFocused: boolean;
  focusedPaneOnly: boolean;
  explorerPaneId?: string | null;
  explorerVisible?: boolean;
}): string[] {
  const nextAgentIds = selectVisibleAgentIds(input);
  const stableAgentIds = useRef<string[]>([]);
  if (
    stableAgentIds.current.length !== nextAgentIds.length ||
    stableAgentIds.current.some((agentId, index) => agentId !== nextAgentIds[index])
  ) {
    stableAgentIds.current = nextAgentIds;
  }
  return stableAgentIds.current;
}

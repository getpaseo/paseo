import { useCallback, useLayoutEffect, useState } from "react";
import { resolveSidebarGroupVisibility } from "@/components/sidebar/sidebar-group-visibility";
import { useRetainedPanelActive } from "@/components/retained-panel";
import {
  matchesSidebarJumpProject,
  takeSidebarJump,
  useSidebarJump,
  type SidebarJump,
} from "@/components/sidebar/sidebar-jump";
import { createSidebarRowRevealStore } from "@/components/sidebar/sidebar-list-scroll";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { expandSidebarFold } from "./actions";
import { useIsSidebarRowSelected } from "./model-provider";
import type { SidebarProjection, SidebarSection } from "./types";

function findJumpPath(
  sections: readonly SidebarSection[],
  jump: SidebarJump,
): readonly SidebarSection[] | null {
  for (const section of sections) {
    const header = section.header;
    if (
      jump.kind === "project" &&
      header?.menu &&
      !header.collapsed &&
      matchesSidebarJumpProject(jump, header.menu)
    ) {
      return [section];
    }
    if (jump.kind === "workspace") {
      const visible = resolveSidebarGroupVisibility(section.rows, jump.key);
      if (visible.leading?.key === jump.key || visible.items.some((row) => row.key === jump.key)) {
        return [section];
      }
    }
    for (const block of section.body) {
      if (block.kind === "sections") {
        const path = findJumpPath(block.items, jump);
        if (path) return [section, ...path];
      }
    }
  }
  return null;
}

export function useSidebarWorkspaceReveal(
  projection: SidebarProjection,
  getSnapshot: () => { projection: SidebarProjection },
) {
  const active = useRetainedPanelActive();
  const pending = useSidebarJump((state) => (active ? state.pending : null));
  const workspaceSelected = useIsSidebarRowSelected(
    pending?.kind === "workspace" ? pending.key : "",
  );
  const [store] = useState(createSidebarRowRevealStore);
  const expandIfClipped = useCallback(() => {
    if (pending?.kind !== "workspace") return false;
    // Opening Workspaces can move the peek into a still-folded child group.
    const path = findJumpPath(getSnapshot().projection.sections, pending);
    let expanded = false;
    for (const section of path ?? []) {
      if (section.header?.collapsed && expandSidebarFold(section.header.fold)) expanded = true;
    }
    return expanded;
  }, [getSnapshot, pending]);

  useLayoutEffect(() => {
    if (!active) {
      store.setState({ request: null });
      return;
    }
    if (!pending) return;
    const path =
      pending.kind === "project" || workspaceSelected
        ? findJumpPath(projection.sections, pending)
        : null;
    takeSidebarJump(pending, store, {
      groupMode: useSidebarViewStore.getState().groupMode,
      visibleWorkspaceKey: path && pending.kind === "workspace" ? pending.key : null,
      projectKey: path?.at(-1)?.orderKey ?? undefined,
      ancestorKeys: path?.map((section) => `project:${section.orderKey ?? section.key}`),
      expandIfClipped: pending.kind === "workspace" ? expandIfClipped : undefined,
    });
  }, [active, expandIfClipped, pending, projection, store, workspaceSelected]);

  return store;
}

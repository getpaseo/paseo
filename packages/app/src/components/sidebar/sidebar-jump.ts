import { create } from "zustand";
import type { createSidebarRowRevealStore } from "./sidebar-list-scroll";
import type { SidebarGroupMode } from "@/stores/sidebar-view-store";

export interface SidebarJump {
  kind: "workspace" | "project";
  key: string;
}
export const useSidebarJump = create<{ pending: SidebarJump | null }>(() => ({ pending: null }));

/** A jump supersedes the previous measurement even while the list waits for its destination. */
export function takeSidebarJump(
  pending: SidebarJump,
  rows: ReturnType<typeof createSidebarRowRevealStore>,
  target: {
    groupMode: SidebarGroupMode;
    visibleWorkspaceKey: string | null;
    projectKey?: string;
    expandIfClipped?: () => boolean;
  },
): boolean {
  if (useSidebarJump.getState().pending !== pending) return false;
  const isProject = pending.kind === "project";
  if (
    isProject
      ? target.groupMode !== "project" || target.projectKey !== pending.key
      : target.visibleWorkspaceKey !== pending.key
  ) {
    rows.setState({ request: null });
    return false;
  }
  const previous = rows.getState().request;
  if (
    previous?.jump === pending &&
    previous.projectKey === target.projectKey &&
    previous.expandIfClipped === target.expandIfClipped
  )
    return true;
  rows.setState({
    request: {
      jump: pending,
      expandIfClipped: target.expandIfClipped,
      key: `${pending.kind}:${pending.key}`,
      projectKey: isProject ? pending.key : target.projectKey,
      complete: false,
    },
  });
  return true;
}

export function finishSidebarJump(jump?: SidebarJump) {
  if (jump && useSidebarJump.getState().pending === jump)
    useSidebarJump.setState({ pending: null });
}

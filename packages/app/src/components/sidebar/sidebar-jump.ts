import { create } from "zustand";
import type { createSidebarRowRevealStore } from "./sidebar-list-scroll";
import type { SidebarGroupMode } from "@/stores/sidebar-view-store";

interface SidebarJump {
  kind: "workspace" | "project";
  key: string;
}
export const useSidebarJump = create<{ pending: SidebarJump | null }>(() => ({ pending: null }));

/** A jump supersedes the previous measurement even while the list waits for its destination. */
export function takeSidebarJump(
  pending: SidebarJump,
  rows: ReturnType<typeof createSidebarRowRevealStore>,
  target: { groupMode: SidebarGroupMode; visibleWorkspaceKey: string | null; projectKey?: string },
): boolean {
  if (useSidebarJump.getState().pending !== pending) return false;
  const isProject = pending.kind === "project";
  if (isProject ? target.groupMode !== "project" : target.visibleWorkspaceKey !== pending.key) {
    rows.setState({ request: null });
    return false;
  }
  rows.setState({
    request: {
      key: `${pending.kind}:${pending.key}`,
      projectKey: isProject ? pending.key : target.projectKey,
      complete: false,
    },
  });
  useSidebarJump.setState({ pending: null });
  return true;
}

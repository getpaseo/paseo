import type { SidebarProjectEntry } from "@/hooks/sidebar-workspaces-view-model";
import { create } from "zustand";
import type { createSidebarRowRevealStore } from "./sidebar-list-scroll";
import type { SidebarGroupMode } from "@/stores/sidebar-view-store";

type ProjectPlacement = Pick<SidebarProjectEntry["hosts"][number], "serverId" | "projectId">;
interface ProjectJump {
  kind: "project";
  hosts: readonly ProjectPlacement[];
}
export type SidebarJump = { kind: "workspace"; key: string } | ProjectJump;

export function matchesSidebarJumpProject(
  jump: ProjectJump,
  project: { hosts: readonly ProjectPlacement[] },
): boolean {
  return project.hosts.some((host) =>
    jump.hosts.some(
      (placement) => placement.serverId === host.serverId && placement.projectId === host.projectId,
    ),
  );
}

export function resolveSidebarJumpProject<T extends { hosts: readonly ProjectPlacement[] }>(
  jump: ProjectJump,
  catalog: readonly T[],
): T | undefined {
  return catalog.find((project) => matchesSidebarJumpProject(jump, project));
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
    ancestorKeys?: readonly string[];
    expandIfClipped?: () => boolean;
  },
): boolean {
  if (useSidebarJump.getState().pending !== pending) return false;
  const isProject = pending.kind === "project";
  if (
    isProject
      ? target.groupMode !== "project" || !target.projectKey
      : target.visibleWorkspaceKey !== pending.key
  ) {
    rows.setState({ request: null });
    return false;
  }
  const previous = rows.getState().request;
  if (
    previous?.jump === pending &&
    previous.projectKey === target.projectKey &&
    previous.ancestorKeys?.length === target.ancestorKeys?.length &&
    (previous.ancestorKeys?.every((key, index) => key === target.ancestorKeys?.[index]) ?? true) &&
    previous.expandIfClipped === target.expandIfClipped
  )
    return true;
  rows.setState({
    request: {
      jump: pending,
      expandIfClipped: target.expandIfClipped,
      key: isProject ? `project:${target.projectKey}` : `workspace:${pending.key}`,
      projectKey: target.projectKey,
      ancestorKeys: target.ancestorKeys,
      alignTop: previous?.jump === pending ? previous.alignTop : undefined,
      complete: false,
    },
  });
  return true;
}

export function finishSidebarJump(jump?: SidebarJump) {
  if (jump && useSidebarJump.getState().pending === jump)
    useSidebarJump.setState({ pending: null });
}

import { act, useLayoutEffect, type ReactNode } from "react";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import type { WorkspaceRef } from "@/workspace/ref";
import { useWorkspaceSwitchControllerForTest, WorkspaceSwitchProvider } from "./switch-cover";
import type { WorkspaceSwitchController } from "./workspace-switch";

const OVERRIDES = { prepare: () => () => {}, exists: () => true, navigate: () => {} };

function destinationDescriptor(workspaceId: string): WorkspaceDescriptor {
  return {
    id: workspaceId,
    name: "Next workspace",
    projectId: "project-next",
    projectDisplayName: "Next project",
    projectRootPath: "/repo/next",
    workspaceDirectory: "/repo/next",
    projectKind: "git",
    workspaceKind: "worktree",
    createdAt: null,
    lastUserMessageAt: null,
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
}

/**
 * A switch provider for a component test, the commands that drive the mounted one, and a
 * destination for it to head to. Call `reset` after each test.
 */
export function createSwitchFixture() {
  let mounted: WorkspaceSwitchController | null = null;
  let revision = 0;
  const seededServerIds = new Set<string>();

  function Capture() {
    const controller = useWorkspaceSwitchControllerForTest();
    useLayoutEffect(() => {
      mounted = controller;
      return () => {
        mounted = null;
      };
    }, [controller]);
    return null;
  }

  function current(): WorkspaceSwitchController {
    if (!mounted) throw new Error("No switch provider is mounted");
    return mounted;
  }

  return {
    Provider({ children }: { children: ReactNode }) {
      return (
        <WorkspaceSwitchProvider bindNavigation={false} overrides={OVERRIDES}>
          <Capture />
          {children}
        </WorkspaceSwitchProvider>
      );
    },
    begin(destination: ActiveWorkspaceSelection) {
      act(() => {
        revision += 1;
        current().begin(destination, () => revision);
      });
    },
    cancel() {
      act(() => current().cancel());
    },
    /** Puts `workspace` in its host's session as "Next workspace" of "Next project". */
    seedDestination({ serverId, workspaceId }: WorkspaceRef) {
      useSessionStore.getState().initializeSession(serverId, null, 1);
      seedSessionWorkspaces(serverId, new Map([[workspaceId, destinationDescriptor(workspaceId)]]));
      seededServerIds.add(serverId);
    },
    reset() {
      for (const serverId of seededServerIds) useSessionStore.getState().clearSession(serverId);
      seededServerIds.clear();
    },
  };
}

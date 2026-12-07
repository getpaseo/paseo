import {
  getLastWorkspaceSelection,
  navigateToWorkspace,
  type ActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { workspaceMruStore } from "../mru";
import {
  createWorkspaceSwitcherSession,
  type SwitcherKeyUpEvent,
  type SwitcherReleaseModifier,
  type WorkspaceSwitcherSnapshot,
} from "./session";
import { isWorkspaceCandidateStillLive, readWorkspaceSwitcherCandidates } from "./snapshot";

export const workspaceSwitcherSession = createWorkspaceSwitcherSession({
  onCommit(target) {
    if (!isWorkspaceCandidateStillLive(target)) {
      return;
    }
    navigateToWorkspace({
      serverId: target.serverId,
      workspaceId: target.workspaceId,
    });
  },
});

export function triggerWorkspaceSwitcherCycle(input: {
  delta: 1 | -1;
  releaseModifier: SwitcherReleaseModifier | null;
  currentWorkspace: ActiveWorkspaceSelection | null;
}): boolean {
  const started = workspaceSwitcherSession.triggerCycle({
    delta: input.delta,
    releaseModifier: input.releaseModifier,
    currentWorkspace: input.currentWorkspace,
    getItems: () =>
      readWorkspaceSwitcherCandidates({
        mru: workspaceMruStore.getOrder(),
        currentWorkspace: input.currentWorkspace,
      }),
  });
  if (started) {
    // Prevent sidebar 1-9 jump badges from flashing behind the switcher HUD (e.g. Alt on web).
    useKeyboardShortcutsStore.getState().resetModifiers();
  }
  return started;
}

export function openWorkspaceSwitcherSticky(
  currentWorkspace: ActiveWorkspaceSelection | null = getLastWorkspaceSelection(),
): void {
  useKeyboardShortcutsStore.getState().resetModifiers();
  workspaceSwitcherSession.openSticky({
    currentWorkspace,
    getItems: () =>
      readWorkspaceSwitcherCandidates({
        mru: workspaceMruStore.getOrder(),
        currentWorkspace,
      }),
  });
}

export function handleWorkspaceSwitcherKeyUp(event: SwitcherKeyUpEvent): boolean {
  return workspaceSwitcherSession.handleKeyUp(event);
}

export function handleWorkspaceSwitcherBlur(): void {
  workspaceSwitcherSession.handleBlur();
}

export function cancelWorkspaceSwitcherIfPending(): boolean {
  if (workspaceSwitcherSession.getSnapshot().phase !== "pending") {
    return false;
  }
  workspaceSwitcherSession.cancel();
  return true;
}

export function getWorkspaceSwitcherSnapshot(): WorkspaceSwitcherSnapshot {
  return workspaceSwitcherSession.getSnapshot();
}

export function subscribeWorkspaceSwitcher(listener: () => void): () => void {
  return workspaceSwitcherSession.subscribe(listener);
}

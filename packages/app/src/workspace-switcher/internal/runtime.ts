import { navigateToPluginScreen } from "@/plugins/navigation";
import {
  getLastWorkspaceSelection,
  navigateToWorkspace,
} from "@/stores/navigation-active-workspace-store";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { workspaceMruStore } from "../mru";
import {
  createWorkspaceSwitcherSession,
  type SwitcherKeyUpEvent,
  type SwitcherReleaseModifier,
  type WorkspaceSwitcherSnapshot,
} from "./session";
import type { SwitcherLocation } from "./location";
import { isSwitcherCandidateStillLive, readWorkspaceSwitcherCandidates } from "./snapshot";

export const workspaceSwitcherSession = createWorkspaceSwitcherSession({
  onCommit(target) {
    if (!isSwitcherCandidateStillLive(target)) {
      return;
    }
    if (target.kind === "screen") {
      navigateToPluginScreen(target);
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
  current: SwitcherLocation | null;
}): boolean {
  const started = workspaceSwitcherSession.triggerCycle({
    delta: input.delta,
    releaseModifier: input.releaseModifier,
    current: input.current,
    getItems: () =>
      readWorkspaceSwitcherCandidates({
        mru: workspaceMruStore.getOrder(),
        current: input.current,
      }),
  });
  if (started) {
    // Prevent sidebar 1-9 jump badges from flashing behind the switcher HUD (e.g. Alt on web).
    useKeyboardShortcutsStore.getState().resetModifiers();
  }
  return started;
}

export function openWorkspaceSwitcherSticky(
  current: SwitcherLocation | null = getLastWorkspaceSelection(),
): void {
  useKeyboardShortcutsStore.getState().resetModifiers();
  workspaceSwitcherSession.openSticky({
    current,
    getItems: () =>
      readWorkspaceSwitcherCandidates({
        mru: workspaceMruStore.getOrder(),
        current,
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

import type { MobilePanelSelection } from "@/stores/panel-store";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";

export type WorkspaceSwitchWait =
  | "cache"
  | "connection"
  | "workspace"
  | "agent"
  | "sync"
  | "placement";

export type WorkspaceSwitchUsableView = "chat" | "empty" | "draft" | "other" | "error" | "recovery";

export type FirstContent =
  | { kind: "waiting"; reason: WorkspaceSwitchWait }
  | { kind: "usable"; view: WorkspaceSwitchUsableView };

export interface SwitchPresentation {
  mask: boolean;
  indicator: boolean;
}

export interface SwitchDestination {
  readonly id: number;
  laidOut(): void;
  present(content: FirstContent): void;
  relinquish(): void;
}

export type WorkspaceSwitchStage = "opening";

export interface WorkspaceSwitchSnapshot {
  readonly id: number;
  readonly destination: ActiveWorkspaceSelection;
  readonly stage: WorkspaceSwitchStage;
  readonly laidOut: boolean;
  readonly content: FirstContent;
}

export interface WorkspaceSwitchCommand {
  openWorkspace(destination: ActiveWorkspaceSelection): void;
}

export interface WorkspaceSwitchController {
  getSnapshot(): WorkspaceSwitchSnapshot | null;
  getPresentation(): SwitchPresentation;
  isCovering(): boolean;
  getOpeningDestination(serverId: string, workspaceId: string): SwitchDestination | null;
  subscribe(listener: () => void): () => void;
  /** Notifies when active state flips between idle and active. */
  subscribeActivity(listener: () => void): () => void;
  cancel(): void;
  select(selection: MobilePanelSelection): void;
  begin(next: ActiveWorkspaceSelection, close: () => void): number;
  beforeExternalNavigation(): void;
  routeAction(noop: boolean): void;
}

interface ActiveSwitch {
  id: number;
  destination: ActiveWorkspaceSelection;
  stage: WorkspaceSwitchStage;
  laidOut: boolean;
  content: FirstContent;
  release: (() => void) | null;
  handle: SwitchDestination | null;
}

const IDLE_PRESENTATION: SwitchPresentation = { mask: false, indicator: false };
const COVER_PRESENTATION: SwitchPresentation = { mask: true, indicator: true };
const WAIT_PRESENTATION: SwitchPresentation = { mask: false, indicator: true };

export function createWorkspaceSwitch(deps: {
  present(state: SwitchPresentation): void;
  prepare(destination: ActiveWorkspaceSelection): () => void;
  navigate(destination: ActiveWorkspaceSelection): void;
}): WorkspaceSwitchController {
  let nextId = 0;
  let active: ActiveSwitch | null = null;
  let presentation: SwitchPresentation = IDLE_PRESENTATION;
  let navigatingSelf = false;
  const listeners = new Set<() => void>();
  const activityListeners = new Set<() => void>();

  function emit(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function emitActivity(): void {
    for (const listener of activityListeners) {
      listener();
    }
  }

  function desiredPresentation(): SwitchPresentation {
    if (!active) return IDLE_PRESENTATION;
    return active.laidOut ? WAIT_PRESENTATION : COVER_PRESENTATION;
  }

  function applyPresentation(next: SwitchPresentation): void {
    if (next.mask === presentation.mask && next.indicator === presentation.indicator) return;
    presentation = next;
    deps.present(next);
  }

  function releaseLease(attempt: ActiveSwitch): void {
    const release = attempt.release;
    if (!release) return;
    attempt.release = null;
    release();
  }

  function clearActive(options?: { syncPresentation?: boolean; notifyActivity?: boolean }): void {
    if (!active) return;
    const previous = active;
    active = null;
    releaseLease(previous);
    if (options?.syncPresentation !== false) {
      applyPresentation(IDLE_PRESENTATION);
    }
    emit();
    if (options?.notifyActivity !== false) {
      emitActivity();
    }
  }

  function finishIfReady(attempt: ActiveSwitch): void {
    if (active !== attempt || !attempt.laidOut || attempt.content.kind !== "usable") return;
    clearActive();
  }

  function createScopedDestination(attempt: ActiveSwitch): SwitchDestination {
    return {
      id: attempt.id,
      laidOut() {
        if (active !== attempt || attempt.laidOut) return;
        attempt.laidOut = true;
        releaseLease(attempt);
        if (attempt.content.kind === "usable") {
          clearActive();
        } else {
          applyPresentation(desiredPresentation());
        }
      },
      present(content: FirstContent) {
        if (active !== attempt) return;
        attempt.content = content;
        finishIfReady(attempt);
      },
      relinquish() {
        if (active !== attempt) return;
        clearActive();
      },
    };
  }

  function select(selection: MobilePanelSelection): void {
    if (!active) return;
    if (selection.target !== "agent") {
      clearActive();
    }
  }

  return {
    getSnapshot() {
      if (!active) return null;
      return {
        id: active.id,
        destination: active.destination,
        stage: active.stage,
        laidOut: active.laidOut,
        content: active.content,
      };
    },
    getPresentation: () => presentation,
    isCovering: () => active !== null && !active.laidOut,
    getOpeningDestination(serverId: string, workspaceId: string): SwitchDestination | null {
      if (
        !active ||
        active.destination.serverId !== serverId ||
        active.destination.workspaceId !== workspaceId
      ) {
        return null;
      }
      return active.handle;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeActivity(listener: () => void) {
      activityListeners.add(listener);
      return () => {
        activityListeners.delete(listener);
      };
    },
    cancel() {
      clearActive();
    },
    select,
    begin(next: ActiveWorkspaceSelection, close: () => void): number {
      // Drop prior attempt without flashing the mask/indicator off before re-presenting.
      const wasActive = active !== null;
      clearActive({ syncPresentation: false, notifyActivity: false });
      const id = ++nextId;
      applyPresentation(COVER_PRESENTATION);
      try {
        // Close first so mobilePanel records closingWorkspaceSidebar: true before navigate()
        // runs showMobileAgent() (which becomes a no-op preserving the close flag and revision).
        close();
        const release = deps.prepare(next);
        const attempt: ActiveSwitch = {
          id,
          destination: next,
          stage: "opening",
          laidOut: false,
          content: { kind: "waiting", reason: "workspace" },
          release,
          handle: null,
        };
        attempt.handle = createScopedDestination(attempt);
        active = attempt;
        emit();
        if (!wasActive) {
          emitActivity();
        }
        navigatingSelf = true;
        try {
          deps.navigate(attempt.destination);
        } finally {
          navigatingSelf = false;
        }
      } catch (error) {
        if (active?.id === id) {
          clearActive();
        } else {
          active = null;
          applyPresentation(IDLE_PRESENTATION);
          if (wasActive) {
            emitActivity();
          }
        }
        throw error;
      }
      return id;
    },
    beforeExternalNavigation(): void {
      if (navigatingSelf || !active) return;
      clearActive();
    },
    routeAction(noop: boolean): void {
      if (active && noop) {
        clearActive();
      }
    },
  };
}

export interface WorkspaceSwitchCommandDeps {
  isCompactNative(): boolean;
  getController(): WorkspaceSwitchController | null;
  getFocusedWorkspace(): ActiveWorkspaceSelection | null;
  getSettledPanel(): MobilePanelSelection;
  dismissKeyboard(): void;
  closeWorkspaceSidebar(): void;
  workspaceExists(destination: ActiveWorkspaceSelection): boolean;
  navigateToWorkspace(destination: ActiveWorkspaceSelection): void;
}

export function createWorkspaceSwitchCommand(
  deps: WorkspaceSwitchCommandDeps,
): WorkspaceSwitchCommand {
  return {
    openWorkspace(destination: ActiveWorkspaceSelection) {
      if (!destination.serverId) return;
      const controller = deps.getController();
      const current = deps.getFocusedWorkspace();
      if (
        deps.isCompactNative() &&
        controller &&
        current &&
        deps.getSettledPanel().target === "agent-list"
      ) {
        deps.dismissKeyboard();
        const isSameWorkspace =
          current.serverId === destination.serverId &&
          current.workspaceId === destination.workspaceId;
        if (isSameWorkspace || !deps.workspaceExists(destination)) {
          controller.cancel();
          deps.closeWorkspaceSidebar();
          return;
        }
        controller.begin(
          { serverId: destination.serverId, workspaceId: destination.workspaceId },
          deps.closeWorkspaceSidebar,
        );
        return;
      }
      deps.navigateToWorkspace({
        serverId: destination.serverId,
        workspaceId: destination.workspaceId,
      });
    },
  };
}

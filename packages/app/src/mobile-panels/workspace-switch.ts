import type { MobilePanelSelection } from "@/stores/panel-store";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";

export type WorkspaceSwitchView =
  | "chat"
  | "empty"
  | "draft"
  | "other"
  | "error"
  | "recovery"
  | "host-wait";

/**
 * What the destination's first committed branch is showing. The cover holds only for content this
 * device can produce by itself; anything else lifts it, including a wait on the host, which shows
 * its own header and loading state.
 */
export type FirstContent =
  | { kind: "waiting"; reason: "local" }
  | { kind: "fallthrough"; view: WorkspaceSwitchView };

const LOCAL_LOADING: FirstContent = { kind: "waiting", reason: "local" };
const HOST_LOADING: FirstContent = { kind: "fallthrough", view: "host-wait" };

/** What a destination reports while loading: the cover holds for this device, never for the host. */
export function loadingSwitchContent(source: "cache" | "host"): FirstContent {
  return source === "cache" ? LOCAL_LOADING : HOST_LOADING;
}

/** What a destination reports when all it has to show is what went wrong. */
export const SWITCH_ERROR_CONTENT: FirstContent = { kind: "fallthrough", view: "error" };

export interface SwitchPresentation {
  covering: boolean;
}

export interface SwitchDestination {
  readonly id: number;
  laidOut(): void;
  present(content: FirstContent): void;
  relinquish(): void;
}

export interface WorkspaceSwitchSnapshot {
  readonly id: number;
  readonly destination: ActiveWorkspaceSelection;
  readonly laidOut: boolean;
  readonly content: FirstContent;
}

export interface WorkspaceSwitchCommand {
  openWorkspace(destination: ActiveWorkspaceSelection): void;
}

export interface WorkspaceSwitchController {
  getSnapshot(): WorkspaceSwitchSnapshot | null;
  getPresentation(): SwitchPresentation;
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
  laidOut: boolean;
  content: FirstContent;
  release: (() => void) | null;
  handle: SwitchDestination;
}

const IDLE_PRESENTATION: SwitchPresentation = { covering: false };
const COVER_PRESENTATION: SwitchPresentation = { covering: true };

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

  function applyPresentation(next: SwitchPresentation): void {
    if (next.covering === presentation.covering) return;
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
    if (active !== attempt || !attempt.laidOut || attempt.content.kind !== "fallthrough") return;
    clearActive();
  }

  function createAttempt(
    id: number,
    destination: ActiveWorkspaceSelection,
    release: () => void,
  ): ActiveSwitch {
    const handle: SwitchDestination = {
      id,
      laidOut() {
        if (!active || active.id !== id || active.laidOut) return;
        active.laidOut = true;
        releaseLease(active);
        finishIfReady(active);
      },
      present(content: FirstContent) {
        if (!active || active.id !== id) return;
        active.content = content;
        finishIfReady(active);
      },
      relinquish() {
        if (!active || active.id !== id) return;
        clearActive();
      },
    };
    return {
      id,
      destination,
      laidOut: false,
      content: LOCAL_LOADING,
      release,
      handle,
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
        laidOut: active.laidOut,
        content: active.content,
      };
    },
    getPresentation: () => presentation,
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
      // Drop the prior attempt without uncovering, so the spinner delay is not restarted.
      const wasActive = active !== null;
      clearActive({ syncPresentation: false, notifyActivity: false });
      const id = ++nextId;
      applyPresentation(COVER_PRESENTATION);
      try {
        // Close first so mobilePanel records closingWorkspaceSidebar: true before navigate()
        // runs showMobileAgent() (which becomes a no-op preserving the close flag and revision).
        close();
        const release = deps.prepare(next);
        const attempt = createAttempt(id, next, release);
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

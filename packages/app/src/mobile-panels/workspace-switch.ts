import {
  unstable_cancelCallback as cancelTask,
  unstable_ImmediatePriority as ImmediatePriority,
  unstable_scheduleCallback as scheduleTask,
} from "scheduler";
import type { SwitchDiagnostics } from "@/watchdog";
import type { MobilePanelSelection } from "@/stores/panel-store";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { AfterPaintScheduler } from "@/utils/after-paint-scheduler";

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

/** What hides the workspace deck while a switch opens. Each surface owns how and when it draws. */
export interface SwitchCover {
  /** Cover for switch `id`. A cover that is already up stays up and keeps its spinner delay. */
  show(id: number): void;
  /**
   * Switch `id` has content to show: lift once its screen is laid out. `laidOut` is for a cover that
   * cannot see the screen mount for itself. Does nothing once a later `show` replaced the switch.
   */
  requestLift(id: number, laidOut: Promise<void>): void;
  /** Lift now, with no destination to wait for. */
  forceLift(id: number): void;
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
  getOpeningDestination(serverId: string, workspaceId: string): SwitchDestination | null;
  subscribe(listener: () => void): () => void;
  /**
   * Whether work that can wait for a switch should still wait. Stays true after the cover lifts,
   * until the revealed frame is on screen; an abandoned switch ends it at once.
   */
  isActive(): boolean;
  /** Notifies when `isActive()` flips. */
  subscribeActivity(listener: () => void): () => void;
  cancel(): void;
  select(selection: MobilePanelSelection): void;
  begin(next: ActiveWorkspaceSelection, close: () => void, pressMs?: number): number;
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

export function createWorkspaceSwitch(deps: {
  diagnostics?: SwitchDiagnostics;
  cover: SwitchCover;
  prepare(destination: ActiveWorkspaceSelection): () => void;
  navigate(destination: ActiveWorkspaceSelection): void;
  afterPaint: AfterPaintScheduler;
}): WorkspaceSwitchController {
  let nextId = 0;
  // The switch whose end subscribers have not heard of yet, or 0. Abandoning it forces its lift.
  let coveredId = 0;
  let active: ActiveSwitch | null = null;
  let navigatingSelf = false;
  let activity = false;
  let cancelPendingIdle: (() => void) | null = null;
  let pendingFinish: ReturnType<typeof scheduleTask> | null = null;
  const listeners = new Set<() => void>();
  const activityListeners = new Set<() => void>();

  function emit(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function clearPendingFinish(): void {
    if (!pendingFinish) return;
    cancelTask(pendingFinish);
    pendingFinish = null;
  }

  function flushPendingFinish(): void {
    if (!pendingFinish) return;
    clearPendingFinish();
    coveredId = 0;
    emit();
  }

  function setActivity(next: boolean): void {
    cancelPendingIdle?.();
    cancelPendingIdle = null;
    if (!next) deps.diagnostics?.finish();
    if (activity === next) return;
    activity = next;
    for (const listener of activityListeners) {
      listener();
    }
  }

  function releaseLease(attempt: ActiveSwitch): void {
    const release = attempt.release;
    if (!release) return;
    attempt.release = null;
    release();
  }

  function endAttempt(): boolean {
    if (!active) return false;
    const previous = active;
    active = null;
    releaseLease(previous);
    return true;
  }

  /** Drop the switch with no destination frame to wait for: uncover and go idle now. */
  function abandon(): void {
    clearPendingFinish();
    if (endAttempt()) deps.diagnostics?.cover(false);
    if (coveredId !== 0) {
      deps.cover.forceLift(coveredId);
      coveredId = 0;
      emit();
    }
    setActivity(false);
  }

  /**
   * End a switch whose destination can be shown, and wake deferred work only once that frame is on
   * screen. `present()` has already asked the cover to lift.
   */
  function finishIfReady(attempt: ActiveSwitch): void {
    if (active !== attempt || !attempt.laidOut || attempt.content.kind !== "fallthrough") return;
    endAttempt();
    deps.diagnostics?.cover(false);
    // Defer `useSyncExternalStore` notifications to an ImmediatePriority macrotask so `emit()`
    // never triggers a synchronous `SyncLane` commit or pulls Commit 1's passive effects into the
    // post-commit microtask checkpoint.
    pendingFinish = scheduleTask(ImmediatePriority, flushPendingFinish);
    const finishedId = attempt.id;
    // Scheduled before deferred listeners run, so a switch begun by one of them cancels it.
    cancelPendingIdle = deps.afterPaint.schedule(() => {
      cancelPendingIdle = null;
      flushPendingFinish();
      if (nextId === finishedId) setActivity(false);
    });
  }

  function createAttempt(
    id: number,
    destination: ActiveWorkspaceSelection,
    release: () => void,
  ): ActiveSwitch {
    let reportLaidOut!: () => void;
    const laidOut = new Promise<void>((resolve) => {
      reportLaidOut = resolve;
    });
    const handle: SwitchDestination = {
      id,
      laidOut() {
        if (!active || active.id !== id || active.laidOut) return;
        active.laidOut = true;
        reportLaidOut();
        deps.diagnostics?.laidOut();
        releaseLease(active);
        finishIfReady(active);
      },
      present(content: FirstContent) {
        // The first content that can be shown decides the lift. The chat, its pane and the gate
        // each report, and none of them can take the request back or send it twice.
        if (!active || active.id !== id || active.content.kind === "fallthrough") return;
        active.content = content;
        if (content.kind !== "fallthrough") return;
        // Ask now, ahead of the post-commit microtask that reports `laidOut()`, so a cover that
        // lifts with the destination's mount transaction can do so before that frame draws.
        deps.cover.requestLift(id, laidOut);
        finishIfReady(active);
      },
      relinquish() {
        if (!active || active.id !== id) return;
        abandon();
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

  /** Abandon only when an attempt is open or still owes its deferred finish notification. */
  function abandonIfInFlight(): void {
    if (!active && !pendingFinish) return;
    abandon();
  }

  function select(selection: MobilePanelSelection): void {
    if (selection.target !== "agent") {
      abandonIfInFlight();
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
    isActive: () => activity,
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
      abandon();
    },
    select,
    begin(next: ActiveWorkspaceSelection, close: () => void, pressMs?: number): number {
      clearPendingFinish();
      // Drop the prior attempt without uncovering, so the spinner delay is not restarted.
      if (endAttempt()) emit();
      const id = ++nextId;
      coveredId = id;
      deps.diagnostics?.begin(id, pressMs);
      deps.cover.show(id);
      deps.diagnostics?.cover(true);
      try {
        // Close first so mobilePanel records closingWorkspaceSidebar: true before navigate()
        // runs showMobileAgent() (which becomes a no-op preserving the close flag and revision).
        close();
        const release = deps.prepare(next);
        const attempt = createAttempt(id, next, release);
        active = attempt;
        emit();
        setActivity(true);
        navigatingSelf = true;
        try {
          deps.navigate(attempt.destination);
        } finally {
          navigatingSelf = false;
        }
      } catch (error) {
        abandon();
        throw error;
      }
      return id;
    },
    beforeExternalNavigation(): void {
      if (navigatingSelf) return;
      abandonIfInFlight();
    },
    routeAction(noop: boolean): void {
      if (noop) {
        abandonIfInFlight();
      }
    },
  };
}

export interface WorkspaceSwitchCommandDeps {
  pressClock?: () => number;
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
      const pressMs = deps.pressClock?.();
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
          pressMs,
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

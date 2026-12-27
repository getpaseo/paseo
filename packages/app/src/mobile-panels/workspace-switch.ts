import {
  unstable_cancelCallback as cancelTask,
  unstable_ImmediatePriority as ImmediatePriority,
  unstable_scheduleCallback as scheduleTask,
} from "scheduler";
import type { SwitchDiagnostics } from "@/watchdog";
import type { TimelineWarmOutcome } from "@/runtime/replica-cache";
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

export interface SwitchPresentation {
  covering: boolean;
}

export type SwitchCoverCommand =
  | { kind: "cover"; switchId: number }
  | { kind: "uncover"; switchId: number; force: boolean };

export interface SwitchDestination {
  readonly id: number;
  measure?(signal: "committed" | "listReady" | { rows: number }): void;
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

export interface WorkspaceSwitchTouchInput {
  /** Native touch event timestamp in ms (e.g. Android MotionEvent.eventTime), when available. */
  nativeTimestampMs?: number;
}

export interface WorkspaceSwitchCommand {
  openWorkspace(destination: ActiveWorkspaceSelection, input?: WorkspaceSwitchTouchInput): void;
  warmWorkspace?(destination: ActiveWorkspaceSelection, input?: WorkspaceSwitchTouchInput): void;
}

export interface WorkspaceSwitchController {
  getSnapshot(): WorkspaceSwitchSnapshot | null;
  getPresentation(): SwitchPresentation;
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
  begin(
    next: ActiveWorkspaceSelection,
    close: () => void,
    pressMs?: number,
    fingerUpNativeMs?: number,
  ): number;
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
  diagnostics?: SwitchDiagnostics;
  present(state: SwitchPresentation): void;
  onCoverCommand?(command: SwitchCoverCommand): void;
  prepare(destination: ActiveWorkspaceSelection): () => void;
  navigate(destination: ActiveWorkspaceSelection): void;
  afterPaint: AfterPaintScheduler;
}): WorkspaceSwitchController {
  let nextId = 0;
  let lastCoveredId = 0;
  let active: ActiveSwitch | null = null;
  let presentation: SwitchPresentation = IDLE_PRESENTATION;
  let navigatingSelf = false;
  let activity = false;
  let cancelPendingIdle: (() => void) | null = null;
  let cancelPendingFinish: (() => void) | null = null;
  let pendingSnapshotEmit = false;
  let coverDiagnosticOpen = false;
  const listeners = new Set<() => void>();
  const activityListeners = new Set<() => void>();

  function markCoverDiagnostic(covering: boolean): void {
    if (coverDiagnosticOpen === covering) return;
    coverDiagnosticOpen = covering;
    deps.diagnostics?.cover(covering);
  }

  function emit(): void {
    pendingSnapshotEmit = false;
    for (const listener of listeners) {
      listener();
    }
  }

  function clearPendingFinish(): void {
    const cancel = cancelPendingFinish;
    if (!cancel) return;
    cancelPendingFinish = null;
    cancel();
  }

  function flushPendingFinish(): void {
    if (!cancelPendingFinish) return;
    clearPendingFinish();
    applyPresentation(IDLE_PRESENTATION);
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

  function applyPresentation(next: SwitchPresentation): void {
    if (next.covering === presentation.covering) return;
    presentation = next;
    deps.present(next);
    markCoverDiagnostic(next.covering);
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
    const abandonedId = active?.id ?? lastCoveredId;
    const wasCovering = presentation.covering;
    const ended = endAttempt();
    if (wasCovering || ended) {
      deps.onCoverCommand?.({ kind: "uncover", switchId: abandonedId, force: true });
    }
    applyPresentation(IDLE_PRESENTATION);
    if (ended || pendingSnapshotEmit) emit();
    setActivity(false);
  }

  /** Uncover the destination now, and wake deferred work only once that frame is on screen. */
  function finishIfReady(attempt: ActiveSwitch): void {
    if (active !== attempt || !attempt.laidOut || attempt.content.kind !== "fallthrough") return;
    endAttempt();
    pendingSnapshotEmit = true;
    // Arm the native cover synchronously inside the post-commit microtask so an in-flight CF
    // mount transaction lifts before draw ahead of passive effects and inbound WebSocket events.
    deps.onCoverCommand?.({ kind: "uncover", switchId: attempt.id, force: false });
    markCoverDiagnostic(false);
    // Defer JS presentation and `useSyncExternalStore` notifications to an ImmediatePriority
    // macrotask so `emit()` never triggers a synchronous `SyncLane` commit or pulls Commit 1's
    // passive effects into the post-commit microtask checkpoint.
    clearPendingFinish();
    let cancelled = false;
    const task = scheduleTask(ImmediatePriority, () => {
      if (cancelled) return;
      flushPendingFinish();
    });
    cancelPendingFinish = () => {
      cancelled = true;
      cancelTask(task);
    };
    const finishedId = attempt.id;
    // Scheduled before deferred listeners run, so a switch begun by one of them cancels it.
    cancelPendingIdle = deps.afterPaint.schedule(() => {
      cancelPendingIdle = null;
      flushPendingFinish();
      if (active === null && lastCoveredId === finishedId) {
        setActivity(false);
      }
    });
  }

  function createAttempt(
    id: number,
    destination: ActiveWorkspaceSelection,
    release: () => void,
  ): ActiveSwitch {
    const handle: SwitchDestination = {
      id,
      measure: deps.diagnostics
        ? (signal) => {
            if (active?.id !== id) return;
            if (typeof signal === "string") deps.diagnostics?.[signal](id);
            else deps.diagnostics?.rows(id, signal.rows);
          }
        : undefined,
      laidOut() {
        if (!active || active.id !== id || active.laidOut) return;
        active.laidOut = true;
        deps.diagnostics?.laidOut();
        releaseLease(active);
        finishIfReady(active);
      },
      present(content: FirstContent) {
        if (!active || active.id !== id) return;
        active.content = content;
        if (content.kind === "fallthrough") {
          // Arm a mount-synchronized cover before `laidOut()` runs in the next task so `CF`'s
          // mount transaction can lift atomically before draw without triggering a React emit
          // inside `useLayoutEffect`.
          deps.onCoverCommand?.({ kind: "uncover", switchId: id, force: false });
        }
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
    if (!active && !cancelPendingFinish) return;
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
    getPresentation: () => presentation,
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
    begin(
      next: ActiveWorkspaceSelection,
      close: () => void,
      pressMs?: number,
      fingerUpNativeMs?: number,
    ): number {
      clearPendingFinish();
      // Drop the prior attempt without uncovering, so the spinner delay is not restarted.
      if (endAttempt()) emit();
      const id = ++nextId;
      lastCoveredId = id;
      deps.diagnostics?.begin(id, pressMs, {
        serverId: next.serverId,
        workspaceId: next.workspaceId,
        fingerUpNativeMs,
      });
      deps.onCoverCommand?.({ kind: "cover", switchId: id });
      applyPresentation(COVER_PRESENTATION);
      markCoverDiagnostic(true);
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
  diagnostics?: SwitchDiagnostics;
  isCompactNative(): boolean;
  getController(): WorkspaceSwitchController | null;
  getFocusedWorkspace(): ActiveWorkspaceSelection | null;
  getSettledPanel(): MobilePanelSelection;
  dismissKeyboard(): void;
  closeWorkspaceSidebar(): void;
  workspaceExists(destination: ActiveWorkspaceSelection): boolean;
  warmWorkspace?(destination: ActiveWorkspaceSelection): TimelineWarmOutcome;
  navigateToWorkspace(destination: ActiveWorkspaceSelection): void;
}

function getCompactNativeSwitchEligibility(
  deps: WorkspaceSwitchCommandDeps,
  destination: ActiveWorkspaceSelection,
): { controller: WorkspaceSwitchController; isSameWorkspace: boolean } | null {
  if (!destination.serverId) return null;
  const controller = deps.getController();
  const current = deps.getFocusedWorkspace();
  if (
    !deps.isCompactNative() ||
    !controller ||
    !current ||
    deps.getSettledPanel().target !== "agent-list"
  ) {
    return null;
  }
  const isSameWorkspace =
    current.serverId === destination.serverId && current.workspaceId === destination.workspaceId;
  return { controller, isSameWorkspace };
}

export function createWorkspaceSwitchCommand(
  deps: WorkspaceSwitchCommandDeps,
): WorkspaceSwitchCommand {
  return {
    warmWorkspace(destination: ActiveWorkspaceSelection, input?: WorkspaceSwitchTouchInput) {
      const eligibility = getCompactNativeSwitchEligibility(deps, destination);
      if (!eligibility || eligibility.isSameWorkspace || !deps.workspaceExists(destination)) {
        return;
      }
      const warmStartMs = deps.pressClock?.();
      const outcome = deps.warmWorkspace?.(destination) ?? "skipped";
      const warmEndMs = deps.pressClock?.();
      deps.diagnostics?.touchDown({
        serverId: destination.serverId,
        workspaceId: destination.workspaceId,
        touchDownJsMs: warmStartMs,
        nativeTimestampMs: input?.nativeTimestampMs,
        warmStartMs,
        warmEndMs,
        outcome,
      });
    },
    openWorkspace(destination: ActiveWorkspaceSelection, input?: WorkspaceSwitchTouchInput) {
      const pressMs = deps.pressClock?.();
      if (!destination.serverId) return;
      const eligibility = getCompactNativeSwitchEligibility(deps, destination);
      if (eligibility) {
        deps.dismissKeyboard();
        if (eligibility.isSameWorkspace || !deps.workspaceExists(destination)) {
          eligibility.controller.cancel();
          deps.closeWorkspaceSidebar();
          return;
        }
        eligibility.controller.begin(
          { serverId: destination.serverId, workspaceId: destination.workspaceId },
          deps.closeWorkspaceSidebar,
          pressMs,
          input?.nativeTimestampMs,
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

import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { SwitcherWorkspaceCandidate } from "./candidates";

export const WORKSPACE_SWITCHER_HOLD_DELAY_MS = 110;

export type SwitcherReleaseModifier = "Control" | "Alt" | "Meta";
export type SwitcherSessionPhase = "idle" | "pending" | "visible";
export type SwitcherSessionMode = "hold" | "sticky";

export interface SwitcherTimerScheduler<Handle = unknown> {
  setTimeout(callback: () => void, delayMs: number): Handle;
  clearTimeout(handle: Handle): void;
}

export interface SwitcherKeyUpEvent {
  key: string;
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

export interface WorkspaceSwitcherSnapshot {
  readonly phase: SwitcherSessionPhase;
  readonly mode: SwitcherSessionMode;
  readonly releaseModifier: SwitcherReleaseModifier | null;
  readonly items: readonly SwitcherWorkspaceCandidate[];
  readonly selectedIndex: number;
  readonly lastCloseReason: "commit" | "cancel" | null;
}

export interface WorkspaceSwitcherSession {
  getSnapshot(): WorkspaceSwitcherSnapshot;
  subscribe(listener: () => void): () => void;
  triggerCycle(input: {
    delta: 1 | -1;
    releaseModifier: SwitcherReleaseModifier | null;
    currentWorkspace: ActiveWorkspaceSelection | null;
    getItems: () => readonly SwitcherWorkspaceCandidate[];
  }): boolean;
  openSticky(input: {
    currentWorkspace: ActiveWorkspaceSelection | null;
    getItems: () => readonly SwitcherWorkspaceCandidate[];
  }): void;
  step(delta: 1 | -1): void;
  selectIndex(index: number): void;
  commitSelected(): boolean;
  commitIndex(index: number): boolean;
  cancel(): void;
  handleKeyUp(event: SwitcherKeyUpEvent): boolean;
  handleBlur(): void;
}

const IDLE_SNAPSHOT: WorkspaceSwitcherSnapshot = {
  phase: "idle",
  mode: "hold",
  releaseModifier: null,
  items: [],
  selectedIndex: 0,
  lastCloseReason: null,
};

const IDLE_COMMITTED_SNAPSHOT: WorkspaceSwitcherSnapshot = {
  ...IDLE_SNAPSHOT,
  lastCloseReason: "commit",
};

const IDLE_CANCELLED_SNAPSHOT: WorkspaceSwitcherSnapshot = {
  ...IDLE_SNAPSHOT,
  lastCloseReason: "cancel",
};

const defaultScheduler: SwitcherTimerScheduler<ReturnType<typeof setTimeout>> = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle),
};

function matchesSelection(
  candidate: SwitcherWorkspaceCandidate | undefined,
  selection: ActiveWorkspaceSelection | null,
): boolean {
  if (!candidate || !selection) return false;
  return (
    candidate.serverId === selection.serverId && candidate.workspaceId === selection.workspaceId
  );
}

function initialSelectedIndex(
  items: readonly SwitcherWorkspaceCandidate[],
  currentWorkspace: ActiveWorkspaceSelection | null,
  delta: 1 | -1,
): number {
  if (items.length <= 1) return 0;
  const startsOnFirst = matchesSelection(items[0], currentWorkspace);
  if (delta > 0) {
    return startsOnFirst ? 1 : 0;
  }
  return items.length - 1;
}

function isReleaseModifierReleased(
  event: SwitcherKeyUpEvent,
  releaseModifier: SwitcherReleaseModifier,
): boolean {
  switch (releaseModifier) {
    case "Control":
      return (
        event.key === "Control" ||
        event.code === "ControlLeft" ||
        event.code === "ControlRight" ||
        !event.ctrlKey
      );
    case "Alt":
      return (
        event.key === "Alt" ||
        event.code === "AltLeft" ||
        event.code === "AltRight" ||
        !event.altKey
      );
    case "Meta":
      return (
        event.key === "Meta" ||
        event.code === "MetaLeft" ||
        event.code === "MetaRight" ||
        !event.metaKey
      );
  }
}

export function createWorkspaceSwitcherSession<Handle = ReturnType<typeof setTimeout>>(options: {
  onCommit: (target: SwitcherWorkspaceCandidate) => void;
  scheduler?: SwitcherTimerScheduler<Handle>;
  holdDelayMs?: number;
}): WorkspaceSwitcherSession {
  const scheduler = (options.scheduler ?? defaultScheduler) as SwitcherTimerScheduler<Handle>;
  const holdDelayMs = options.holdDelayMs ?? WORKSPACE_SWITCHER_HOLD_DELAY_MS;

  let snapshot: WorkspaceSwitcherSnapshot = IDLE_SNAPSHOT;
  let holdTimer: Handle | null = null;
  const listeners = new Set<() => void>();

  function notify() {
    for (const listener of listeners) {
      listener();
    }
  }

  function clearHoldTimer() {
    if (holdTimer !== null) {
      scheduler.clearTimeout(holdTimer);
      holdTimer = null;
    }
  }

  function setSnapshot(next: WorkspaceSwitcherSnapshot) {
    snapshot = next;
    notify();
  }

  function step(delta: 1 | -1) {
    if (snapshot.phase === "idle" || snapshot.items.length === 0) return;
    const count = snapshot.items.length;
    const nextIndex = (snapshot.selectedIndex + delta + count) % count;
    const shouldReveal = snapshot.phase === "pending";
    if (shouldReveal) {
      clearHoldTimer();
    }
    setSnapshot({
      ...snapshot,
      phase: "visible",
      selectedIndex: nextIndex,
    });
  }

  function selectIndex(index: number) {
    if (snapshot.phase !== "visible") return;
    if (index < 0 || index >= snapshot.items.length) return;
    if (snapshot.selectedIndex === index) return;
    setSnapshot({
      ...snapshot,
      selectedIndex: index,
    });
  }

  function commitTarget(target: SwitcherWorkspaceCandidate | undefined): boolean {
    if (!target) {
      cancel();
      return false;
    }
    clearHoldTimer();
    setSnapshot(IDLE_COMMITTED_SNAPSHOT);
    options.onCommit(target);
    return true;
  }

  function commitSelected(): boolean {
    if (snapshot.phase === "idle") return false;
    return commitTarget(snapshot.items[snapshot.selectedIndex]);
  }

  function commitIndex(index: number): boolean {
    if (snapshot.phase === "idle") return false;
    if (index < 0 || index >= snapshot.items.length) return false;
    return commitTarget(snapshot.items[index]);
  }

  function cancel() {
    if (snapshot.phase === "idle") return;
    clearHoldTimer();
    setSnapshot(IDLE_CANCELLED_SNAPSHOT);
  }

  function triggerCycle(input: {
    delta: 1 | -1;
    releaseModifier: SwitcherReleaseModifier | null;
    currentWorkspace: ActiveWorkspaceSelection | null;
    getItems: () => readonly SwitcherWorkspaceCandidate[];
  }): boolean {
    if (snapshot.phase !== "idle") {
      step(input.delta);
      return true;
    }

    const items = [...input.getItems()];
    if (items.length === 0) {
      return false;
    }
    if (items.length === 1 && matchesSelection(items[0], input.currentWorkspace)) {
      return false;
    }

    const selectedIndex = initialSelectedIndex(items, input.currentWorkspace, input.delta);
    clearHoldTimer();

    if (input.releaseModifier === null) {
      setSnapshot({
        phase: "visible",
        mode: "sticky",
        releaseModifier: null,
        items,
        selectedIndex,
        lastCloseReason: null,
      });
      return true;
    }

    setSnapshot({
      phase: "pending",
      mode: "hold",
      releaseModifier: input.releaseModifier,
      items,
      selectedIndex,
      lastCloseReason: null,
    });
    holdTimer = scheduler.setTimeout(() => {
      holdTimer = null;
      if (snapshot.phase !== "pending") return;
      setSnapshot({
        ...snapshot,
        phase: "visible",
      });
    }, holdDelayMs);
    return true;
  }

  function openSticky(input: {
    currentWorkspace: ActiveWorkspaceSelection | null;
    getItems: () => readonly SwitcherWorkspaceCandidate[];
  }) {
    clearHoldTimer();
    const items = [...input.getItems()];
    const selectedIndex = initialSelectedIndex(items, input.currentWorkspace, 1);
    setSnapshot({
      phase: "visible",
      mode: "sticky",
      releaseModifier: null,
      items,
      selectedIndex,
      lastCloseReason: null,
    });
  }

  function handleKeyUp(event: SwitcherKeyUpEvent): boolean {
    if (snapshot.phase === "idle") return false;
    if (snapshot.mode !== "hold" || !snapshot.releaseModifier) return false;
    if (!isReleaseModifierReleased(event, snapshot.releaseModifier)) return false;
    return commitSelected();
  }

  function handleBlur() {
    cancel();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    triggerCycle,
    openSticky,
    step,
    selectIndex,
    commitSelected,
    commitIndex,
    cancel,
    handleKeyUp,
    handleBlur,
  };
}

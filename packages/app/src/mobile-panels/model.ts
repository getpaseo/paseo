import type { MobilePanelSelection, MobilePanelView } from "@/stores/panel-store";

interface MobilePanelGesture {
  startedRevision: number;
}

export interface MobilePanelMotionState extends MobilePanelSelection {
  gesture: MobilePanelGesture | null;
  motionTarget: MobilePanelView;
  settledTarget: MobilePanelView;
  settledRevision: number;
}

export interface MobilePanelCommit {
  startedRevision: number;
  target: MobilePanelView;
}

export interface MobilePanelTransition {
  animationTarget?: MobilePanelView;
  snapTarget?: MobilePanelView;
  commit?: MobilePanelCommit;
  state: MobilePanelMotionState;
}

export function getMobilePanelAnchor(panel: MobilePanelView): number {
  "worklet";
  if (panel === "agent-list") {
    return -1;
  }
  if (panel === "file-explorer") {
    return 1;
  }
  return 0;
}

function settleMobilePanelAtPosition(
  state: MobilePanelMotionState,
  position: number,
): MobilePanelTransition {
  "worklet";
  const isCanonicalMotion = state.target === state.motionTarget;
  const isAtTarget = Math.abs(position - getMobilePanelAnchor(state.target)) <= 0.002;
  if (
    state.gesture ||
    !isCanonicalMotion ||
    !isAtTarget ||
    (state.settledTarget === state.target && state.settledRevision === state.revision)
  ) {
    return { state };
  }
  return {
    state: { ...state, settledTarget: state.target, settledRevision: state.revision },
  };
}

export function isMobilePanelGestureCurrent(
  state: MobilePanelMotionState,
  startedRevision: number,
): boolean {
  "worklet";
  return state.revision === startedRevision && state.gesture?.startedRevision === startedRevision;
}

export type MobilePanelEvent =
  | { type: "command"; selection: MobilePanelSelection }
  | { type: "viewport.snap"; target: MobilePanelView; revision: number }
  | { type: "gesture.begin"; origin: MobilePanelView }
  | { type: "gesture.cancel"; startedRevision?: number; immediate?: boolean }
  | {
      type: "gesture.finish";
      startedRevision: number;
      success: boolean;
      target: MobilePanelView;
    }
  | { type: "position.changed"; position: number };

export function createMobilePanelMotionState(
  selection: MobilePanelSelection,
): MobilePanelMotionState {
  return {
    ...selection,
    gesture: null,
    motionTarget: selection.target,
    settledTarget: selection.target,
    settledRevision: selection.revision,
  };
}

function transitionMobilePanelCommand(
  state: MobilePanelMotionState,
  event: Extract<MobilePanelEvent, { type: "command" }>,
): MobilePanelTransition {
  "worklet";
  if (event.selection.revision <= state.revision) {
    return { state };
  }
  if (event.selection.immediate) {
    return {
      snapTarget: event.selection.target,
      state: {
        ...state,
        target: event.selection.target,
        revision: event.selection.revision,
        gesture: null,
        motionTarget: event.selection.target,
        settledTarget: event.selection.target,
        settledRevision: event.selection.revision,
      },
    };
  }
  // An interrupted drag left the position between anchors, so it moves back even when the
  // target is unchanged. Without a drag, the command adopts motion already heading there.
  const continuesCurrentMotion = !state.gesture && state.motionTarget === event.selection.target;
  return {
    animationTarget: continuesCurrentMotion ? undefined : event.selection.target,
    state: {
      ...state,
      target: event.selection.target,
      revision: event.selection.revision,
      gesture: null,
      motionTarget: event.selection.target,
    },
  };
}

function transitionMobilePanelGestureCancel(
  state: MobilePanelMotionState,
  event: Extract<MobilePanelEvent, { type: "gesture.cancel" }>,
): MobilePanelTransition {
  "worklet";
  if (!state.gesture) {
    return { state };
  }
  if (
    event.startedRevision !== undefined &&
    !isMobilePanelGestureCurrent(state, event.startedRevision)
  ) {
    return { state };
  }
  const currentTarget = state.target;
  const nextState: MobilePanelMotionState = {
    ...state,
    gesture: null,
    motionTarget: currentTarget,
  };
  // Resigning active snaps straight to the anchor so the iOS app-switcher snapshot never shows a
  // partially open overlay; in-app cancellations (onFinalize without onEnd) animate back smoothly.
  return event.immediate
    ? { snapTarget: currentTarget, state: nextState }
    : { animationTarget: currentTarget, state: nextState };
}

export function transitionMobilePanel(
  state: MobilePanelMotionState,
  event: MobilePanelEvent,
): MobilePanelTransition {
  "worklet";
  if (event.type === "viewport.snap") {
    const nextRevision = Math.max(state.revision, event.revision);
    return {
      snapTarget: event.target,
      state: {
        target: event.target,
        revision: nextRevision,
        gesture: null,
        motionTarget: event.target,
        settledTarget: event.target,
        settledRevision: nextRevision,
      },
    };
  }

  if (event.type === "command") {
    return transitionMobilePanelCommand(state, event);
  }

  if (event.type === "gesture.begin") {
    if (
      state.gesture ||
      state.target !== event.origin ||
      state.motionTarget !== event.origin ||
      state.settledTarget !== event.origin
    ) {
      return { state };
    }
    return {
      state: {
        ...state,
        gesture: {
          startedRevision: state.revision,
        },
      },
    };
  }

  if (event.type === "gesture.cancel") {
    return transitionMobilePanelGestureCancel(state, event);
  }

  if (event.type === "gesture.finish") {
    const ownsCurrentRevision = state.gesture?.startedRevision === state.revision;
    const ownsFinish = state.gesture?.startedRevision === event.startedRevision;
    if (!ownsCurrentRevision || !ownsFinish || !state.gesture) {
      return { state };
    }
    const startedRevision = state.gesture.startedRevision;
    const target = event.success ? event.target : state.target;
    return {
      animationTarget: target,
      commit: event.success && target !== state.target ? { startedRevision, target } : undefined,
      state: {
        ...state,
        gesture: null,
        motionTarget: target,
      },
    };
  }

  return settleMobilePanelAtPosition(state, event.position);
}

export function canBeginMobilePanelGesture(
  state: MobilePanelMotionState,
  origin: MobilePanelView,
  position: number,
): boolean {
  "worklet";
  const isCanonical = state.target === origin;
  const isMotionSettled = state.motionTarget === origin && state.settledTarget === origin;
  const isAtOrigin = Math.abs(position - getMobilePanelAnchor(origin)) <= 0.002;
  return !state.gesture && isCanonical && isMotionSettled && isAtOrigin;
}

export function isMobilePanelActive(
  state: MobilePanelMotionState,
  panel: MobilePanelView,
): boolean {
  return state.settledTarget === panel;
}

export function getMobilePanelFrame(position: number, width: number) {
  "worklet";
  const clampedPosition = Math.max(-1, Math.min(1, position));
  return {
    leftBackdropOpacity: Math.max(0, -clampedPosition),
    leftTranslateX: -Math.min(1, clampedPosition + 1) * width,
    rightBackdropOpacity: Math.max(0, clampedPosition),
    rightTranslateX: Math.min(1, 1 - clampedPosition) * width,
  };
}

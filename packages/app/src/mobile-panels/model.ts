import type { MobilePanelSelection, MobilePanelView } from "@/stores/panel-store";

export type OverlayMobilePanelView = Exclude<MobilePanelView, "agent">;

interface MobilePanelGesture {
  startedRevision: number;
  destination: MobilePanelView;
}

export interface MobilePanelPendingCommit {
  revision: number;
  target: MobilePanelView;
}

export interface MobilePanelMotionState extends MobilePanelSelection {
  gesture: MobilePanelGesture | null;
  motionTarget: MobilePanelView;
  settledTarget: MobilePanelView;
  settledRevision: number;
  pendingCommits: readonly MobilePanelPendingCommit[];
}

export interface MobilePanelCommit {
  startedRevision: number;
  origin: MobilePanelView;
  target: MobilePanelView;
}

export interface MobilePanelTransition {
  animationTarget?: MobilePanelView;
  snapTarget?: MobilePanelView;
  commit?: MobilePanelCommit;
  state: MobilePanelMotionState;
}

const ANCHOR_EPSILON = 0.002;
const FLING_VELOCITY_THRESHOLD = 500;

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

function isAtMobilePanelAnchor(position: number, panel: MobilePanelView): boolean {
  "worklet";
  return Math.abs(position - getMobilePanelAnchor(panel)) <= ANCHOR_EPSILON;
}

function getEffectiveRevision(state: MobilePanelMotionState): number {
  "worklet";
  const lastPending = state.pendingCommits[state.pendingCommits.length - 1];
  return lastPending ? lastPending.revision : state.revision;
}

function getEffectiveTarget(state: MobilePanelMotionState): MobilePanelView {
  "worklet";
  const lastPending = state.pendingCommits[state.pendingCommits.length - 1];
  return lastPending ? lastPending.target : state.target;
}

export function isMobilePanelGestureCurrent(
  state: MobilePanelMotionState,
  startedRevision: number,
): boolean {
  "worklet";
  return (
    getEffectiveRevision(state) === startedRevision &&
    state.gesture?.startedRevision === startedRevision
  );
}

function getMobilePanelSide(
  origin: MobilePanelView,
  destination: MobilePanelView,
): "left" | "right" {
  "worklet";
  return origin === "agent-list" || destination === "agent-list" ? "left" : "right";
}

function isPositionOnPanelSide(
  origin: MobilePanelView,
  destination: MobilePanelView,
  position: number,
): boolean {
  "worklet";
  return getMobilePanelSide(origin, destination) === "left"
    ? position <= ANCHOR_EPSILON
    : position >= -ANCHOR_EPSILON;
}

function settleMobilePanelAtPosition(
  state: MobilePanelMotionState,
  position: number,
): MobilePanelTransition {
  "worklet";
  const isCanonicalMotion = state.target === state.motionTarget;
  const isAtTarget = isAtMobilePanelAnchor(position, state.target);
  if (
    state.gesture ||
    state.pendingCommits.length > 0 ||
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

export type MobilePanelEvent =
  | { type: "command"; selection: MobilePanelSelection }
  | { type: "viewport.snap"; target: MobilePanelView; revision: number }
  | { type: "gesture.begin"; origin: MobilePanelView; destination: MobilePanelView }
  | { type: "gesture.cancel"; startedRevision?: number; immediate?: boolean }
  | {
      type: "gesture.finish";
      startedRevision: number;
      success: boolean;
      target: MobilePanelView;
    }
  | { type: "commit.aborted"; expectedRevision: number }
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
    pendingCommits: [],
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
        pendingCommits: [],
      },
    };
  }
  const matchIndex = state.pendingCommits.findIndex(
    (pending) =>
      pending.revision === event.selection.revision && pending.target === event.selection.target,
  );
  if (matchIndex !== -1) {
    // Delayed echo of a gesture commit already applied on the UI thread (including when
    // runOnUISync delivers a later target="agent" revision ahead of an earlier queued echo).
    // Acknowledge it without interrupting any newer drag or reverse animation.
    return {
      state: {
        ...state,
        target: event.selection.target,
        revision: event.selection.revision,
        pendingCommits: state.pendingCommits.slice(matchIndex + 1),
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
      pendingCommits: [],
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
  const currentTarget = getEffectiveTarget(state);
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

function transitionMobilePanelGestureFinish(
  state: MobilePanelMotionState,
  event: Extract<MobilePanelEvent, { type: "gesture.finish" }>,
): MobilePanelTransition {
  "worklet";
  const currentRevision = getEffectiveRevision(state);
  const currentTarget = getEffectiveTarget(state);
  const ownsCurrentRevision = state.gesture?.startedRevision === currentRevision;
  const ownsFinish = state.gesture?.startedRevision === event.startedRevision;
  if (!ownsCurrentRevision || !ownsFinish || !state.gesture) {
    return { state };
  }
  const target = event.success ? event.target : currentTarget;
  const commitsChange = event.success && target !== currentTarget;
  const pendingCommits = commitsChange
    ? [...state.pendingCommits, { revision: currentRevision + 1, target }]
    : state.pendingCommits;
  return {
    animationTarget: target,
    commit: commitsChange
      ? { startedRevision: currentRevision, origin: currentTarget, target }
      : undefined,
    state: {
      ...state,
      gesture: null,
      motionTarget: target,
      pendingCommits,
    },
  };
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
        pendingCommits: [],
      },
    };
  }

  if (event.type === "command") {
    return transitionMobilePanelCommand(state, event);
  }

  if (event.type === "gesture.begin") {
    if (state.gesture || state.motionTarget !== event.origin) {
      return { state };
    }
    return {
      state: {
        ...state,
        gesture: {
          startedRevision: getEffectiveRevision(state),
          destination: event.destination,
        },
      },
    };
  }

  if (event.type === "gesture.cancel") {
    return transitionMobilePanelGestureCancel(state, event);
  }

  if (event.type === "gesture.finish") {
    return transitionMobilePanelGestureFinish(state, event);
  }

  if (event.type === "commit.aborted") {
    const index = state.pendingCommits.findIndex(
      (pending) => pending.revision === event.expectedRevision,
    );
    if (index === -1) {
      return { state };
    }
    const remaining = state.pendingCommits.slice(0, index);
    const fallbackTarget =
      remaining.length > 0 ? remaining[remaining.length - 1].target : state.target;
    return {
      animationTarget: fallbackTarget,
      state: {
        ...state,
        gesture: null,
        motionTarget: fallbackTarget,
        pendingCommits: remaining,
      },
    };
  }

  return settleMobilePanelAtPosition(state, event.position);
}

export function canBeginMobilePanelGesture(input: {
  state: MobilePanelMotionState;
  origin: MobilePanelView;
  destination: MobilePanelView;
  position: number;
}): boolean {
  "worklet";
  return (
    !input.state.gesture &&
    input.state.motionTarget === input.origin &&
    isPositionOnPanelSide(input.origin, input.destination, input.position)
  );
}

export function isMobilePanelActive(
  state: MobilePanelMotionState,
  panel: MobilePanelView,
): boolean {
  return state.settledTarget === panel;
}

/** Where a slide to `target` starts. Starting on the anchor makes it a snap. */
export function getMobilePanelSlideStart(input: {
  position: number;
  target: MobilePanelView;
  reducedMotion: boolean;
}): number {
  "worklet";
  if (input.reducedMotion || isAtMobilePanelAnchor(input.position, input.target)) {
    return getMobilePanelAnchor(input.target);
  }
  return input.position;
}

export function isMobilePanelOverlayInteractive(
  state: MobilePanelMotionState,
  panel: OverlayMobilePanelView,
): boolean {
  "worklet";
  return state.motionTarget === panel;
}

/**
 * The overlay panel currently being revealed by a gesture or targeted by motion, or `null` when
 * centered on `agent` with no opening gesture in flight.
 */
export function getOpeningMobilePanel(
  state: MobilePanelMotionState,
): OverlayMobilePanelView | null {
  "worklet";
  if (state.gesture && state.gesture.destination !== "agent") {
    return state.gesture.destination;
  }
  return state.motionTarget !== "agent" ? state.motionTarget : null;
}

export function getMobilePanelGesturePosition(input: {
  origin: MobilePanelView;
  destination: MobilePanelView;
  startPosition: number;
  translationX: number;
  width: number;
}): number {
  "worklet";
  const delta = input.width > 0 ? input.translationX / input.width : 0;
  const rawPosition = input.startPosition - delta;
  if (getMobilePanelSide(input.origin, input.destination) === "left") {
    return Math.max(-1, Math.min(0, rawPosition));
  }
  return Math.max(0, Math.min(1, rawPosition));
}

export function resolveMobilePanelGestureTarget(input: {
  origin: MobilePanelView;
  destination: MobilePanelView;
  position: number;
  translationX: number;
  velocityX: number;
  width: number;
}): MobilePanelView {
  "worklet";
  const threshold = input.width / 3;
  if (getMobilePanelSide(input.origin, input.destination) === "left") {
    if (input.velocityX > FLING_VELOCITY_THRESHOLD) return "agent-list";
    if (input.velocityX < -FLING_VELOCITY_THRESHOLD) return "agent";
    if (input.destination === "agent-list") {
      return input.translationX > threshold || input.position < -0.5 ? "agent-list" : "agent";
    }
    return input.translationX < -threshold || input.position > -0.5 ? "agent" : "agent-list";
  }
  if (input.velocityX < -FLING_VELOCITY_THRESHOLD) return "file-explorer";
  if (input.velocityX > FLING_VELOCITY_THRESHOLD) return "agent";
  if (input.destination === "file-explorer") {
    return input.translationX < -threshold || input.position > 0.5 ? "file-explorer" : "agent";
  }
  return input.translationX > threshold || input.position < 0.5 ? "agent" : "file-explorer";
}

export function getMobilePanelFrame(position: number, width: number) {
  "worklet";
  const clampedPosition = Math.max(-1, Math.min(1, position));
  const leftProgress = Math.max(0, -clampedPosition);
  const rightProgress = Math.max(0, clampedPosition);
  return {
    leftBackdropOpacity: leftProgress,
    leftTranslateX: leftProgress > 0 ? leftProgress * width : 0,
    rightBackdropOpacity: rightProgress,
    rightTranslateX: rightProgress > 0 ? -rightProgress * width : 0,
  };
}

export function shouldMountExplorerContent(input: {
  defer: boolean;
  isWorkspaceActive: boolean;
  requested: boolean;
  opening: boolean;
}): boolean {
  return !input.defer || (input.isWorkspaceActive && (input.requested || input.opening));
}

export function panelPointerMode(web: boolean, docked: boolean) {
  if (web) return "web";
  return docked ? "fixed" : "motion";
}

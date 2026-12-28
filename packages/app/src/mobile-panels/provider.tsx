import {
  shellOverlayToMobilePanelTarget,
  useEffectiveOverlay,
  useLeadingRegionLayout,
} from "@/shell-layout/provider";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import { subscribeMobilePanelSelection } from "./selection";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  createSettledPanelStore,
  SettledPanelContext,
  useIsMobilePanelActive,
  useSettledMobilePanel,
} from "./settled-panel";
import { AppState, Keyboard } from "react-native";
import type { GestureType } from "react-native-gesture-handler";
import {
  useAnimatedReaction,
  useReducedMotion,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";
import { WorkspaceSwitchProvider } from "./switch-cover";
import { runOnUISync, scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import { isWeb } from "@/constants/platform";
import { hasSoftwareKeyboard } from "@/keyboard";
import {
  usePanelStore,
  type MobilePanelSelection,
  type MobilePanelView,
} from "@/stores/panel-store";
import { createStore, useStore } from "zustand";
import {
  canBeginMobilePanelGesture,
  createMobilePanelMotionState,
  getMobilePanelAnchor,
  getMobilePanelSlideStart,
  getOpeningMobilePanel,
  isMobilePanelGestureCurrent,
  transitionMobilePanel,
  type MobilePanelCommit,
  type MobilePanelMotionState,
  type MobilePanelTransition,
  type OverlayMobilePanelView,
} from "./model";
import {
  arrivePanelPosition,
  isPanelPositionHeld,
  samplePanelPosition,
  type PanelPosition,
} from "./position";
import { usePanelPositionDriver, type PanelPositionDriver } from "./position-driver";

interface MobilePanelsRuntime {
  abortPendingCommit: (expectedRevision: number) => void;
  beginGesture: (input: BeginGestureInput) => HeldGesture;
  cancelGesture: (startedRevision: number) => void;
  finishGesture: (input: FinishGestureInput) => MobilePanelCommit | null;
  leftCloseGestureRef: RefObject<GestureType | undefined>;
  leftOpenGestureRef: RefObject<GestureType | undefined>;
  motionState: SharedValue<MobilePanelMotionState>;
  openGesturesBlocked: SharedValue<boolean>;
  positionDriver: PanelPositionDriver;
  readPosition: () => number;
  rightOpenGestureRef: RefObject<GestureType | undefined>;
  updateGesture: (startedRevision: number, nextPosition: number) => boolean;
  setOpenGestureBlocked: (owner: symbol, blocked: boolean) => void;
}

interface BeginGestureInput {
  origin: MobilePanelView;
  destination: MobilePanelView;
}

interface HeldGesture {
  /** -1 when the gesture was refused. */
  startedRevision: number;
  /** Where the drawer was caught, which the swipe moves from. */
  startPosition: number;
}

interface FinishGestureInput {
  startedRevision: number;
  success: boolean;
  target: MobilePanelView;
}

const MobilePanelsContext = createContext<MobilePanelsRuntime | null>(null);
const defaultOpeningPanelStore = createStore<OverlayMobilePanelView | null>(() => null);
const OpeningPanelContext = createContext(defaultOpeningPanelStore);

export function MobilePanelsProvider({ children }: { children: ReactNode }) {
  const leading = useLeadingRegionLayout();
  const effectiveOverlay = useEffectiveOverlay();
  const viewport = useViewportSnapshot();
  const leadingDisallowsOverlay = leading.placement !== "overlay";
  const prevViewportRef = useRef(viewport);
  const [initialSelection] = useState(() => usePanelStore.getState().mobilePanel);
  const [initialAnchor] = useState(() => getMobilePanelAnchor(initialSelection.target));
  const [initialMotionState] = useState(() => createMobilePanelMotionState(initialSelection));
  const position = useSharedValue<PanelPosition>({
    seq: 0,
    from: initialAnchor,
    to: initialAnchor,
    startMs: 0,
  });
  const motionState = useSharedValue(initialMotionState);
  const openGesturesBlocked = useSharedValue(false);
  // Native `Animated` ignores the system setting, so the slide is planned without motion here.
  const reducedMotion = useReducedMotion();
  const openGestureBlockersRef = useRef(new Set<symbol>());
  const leftOpenGestureRef = useRef<GestureType | undefined>(undefined);
  const leftCloseGestureRef = useRef<GestureType | undefined>(undefined);
  const rightOpenGestureRef = useRef<GestureType | undefined>(undefined);
  const [settledPanel] = useState(() => createSettledPanelStore(initialSelection));
  const [openingPanel] = useState(() =>
    createStore<OverlayMobilePanelView | null>(() => getOpeningMobilePanel(initialMotionState)),
  );

  const publishOpeningPanel = useCallback(
    (panel: OverlayMobilePanelView | null) => {
      if (openingPanel.getState() !== panel) {
        openingPanel.setState(panel);
      }
    },
    [openingPanel],
  );

  const setMotionState = useCallback(
    (nextState: MobilePanelMotionState) => {
      "worklet";
      const prevOpening = getOpeningMobilePanel(motionState.value);
      const nextOpening = getOpeningMobilePanel(nextState);
      motionState.value = nextState;
      if (nextOpening !== prevOpening) {
        scheduleOnRN(publishOpeningPanel, nextOpening);
      }
    },
    [motionState, publishOpeningPanel],
  );

  const setOpenGestureBlocked = useCallback(
    (owner: symbol, blocked: boolean) => {
      if (blocked) {
        openGestureBlockersRef.current.add(owner);
      } else {
        openGestureBlockersRef.current.delete(owner);
      }
      openGesturesBlocked.value = openGestureBlockersRef.current.size > 0;
    },
    [openGesturesBlocked],
  );

  const publishActivePanel = useCallback(
    (panel: MobilePanelView, revision: number) => {
      const selection = usePanelStore.getState().mobilePanel;
      if (selection.revision !== revision || selection.target !== panel) {
        return;
      }
      if (hasSoftwareKeyboard && panel !== "agent") {
        Keyboard.dismiss();
      }
      if (selection.closingWorkspaceSidebar)
        usePanelStore.getState().finishWorkspaceClose(revision);
      settledPanel.setState({ target: panel, revision });
    },
    [settledPanel],
  );

  const arriveOnUI = useCallback(
    (seq: number) => {
      "worklet";
      position.value = arrivePanelPosition(position.value, seq);
    },
    [position],
  );
  const handleArrive = useCallback((seq: number) => scheduleOnUI(arriveOnUI, seq), [arriveOnUI]);
  const positionDriver = usePanelPositionDriver(initialAnchor, handleArrive);
  // Worklets capture this function alone; capturing the driver would copy its animated value.
  const { apply: applyPosition } = positionDriver;

  useAnimatedReaction(
    () => ({ motionState: motionState.value, position: position.value }),
    ({ motionState: currentState, position: currentPosition }) => {
      if (!isPanelPositionHeld(currentPosition)) {
        return;
      }
      const settled = transitionMobilePanel(currentState, {
        type: "position.changed",
        position: currentPosition.to,
      });
      if (settled.state === currentState) {
        return;
      }
      setMotionState(settled.state);
      scheduleOnRN(publishActivePanel, settled.state.settledTarget, settled.state.revision);
    },
    [motionState, position, publishActivePanel, setMotionState],
  );

  const readPosition = useCallback(() => {
    "worklet";
    return samplePanelPosition(position.value, Date.now());
  }, [position]);

  const moveTo = useCallback(
    (from: number, to: number): PanelPosition => {
      "worklet";
      const next = { seq: position.value.seq + 1, from, to, startMs: Date.now() };
      position.value = next;
      scheduleOnRN(applyPosition, next);
      return next;
    },
    [applyPosition, position],
  );

  const animateTransition = useCallback(
    (transition: MobilePanelTransition): PanelPosition | null => {
      "worklet";
      if (transition.snapTarget) {
        const anchor = getMobilePanelAnchor(transition.snapTarget);
        if (isPanelPositionHeld(position.value) && position.value.to === anchor) {
          return null;
        }
        return moveTo(anchor, anchor);
      }
      if (!transition.animationTarget) {
        return null;
      }
      const from = getMobilePanelSlideStart({
        position: readPosition(),
        target: transition.animationTarget,
        reducedMotion,
      });
      return moveTo(from, getMobilePanelAnchor(transition.animationTarget));
    },
    [moveTo, position, readPosition, reducedMotion],
  );

  /**
   * Runs a motion worklet from JS. Native applies the result before returning, so a slide starts
   * ahead of the React render that the same store change is about to cause.
   */
  const runFromJS = useCallback(
    <Args extends unknown[]>(worklet: (...args: Args) => PanelPosition | null, ...args: Args) => {
      if (isWeb) {
        scheduleOnUI(worklet, ...args);
        return;
      }
      const next = runOnUISync(worklet, ...args);
      if (next) {
        applyPosition(next);
      }
    },
    [applyPosition],
  );

  const applySelection = useCallback(
    (selection: MobilePanelSelection): PanelPosition | null => {
      "worklet";
      const currentState = motionState.value;
      const transition = transitionMobilePanel(currentState, {
        type: "command",
        selection,
      });
      if (transition.state === currentState) {
        return null;
      }
      setMotionState(transition.state);
      return animateTransition(transition);
    },
    [animateTransition, motionState, setMotionState],
  );

  const snapToTargetOnUI = useCallback(
    (target: MobilePanelView, revision: number) => {
      "worklet";
      const transition = transitionMobilePanel(motionState.value, {
        type: "viewport.snap",
        target,
        revision,
      });
      setMotionState(transition.state);
      return animateTransition(transition);
    },
    [animateTransition, motionState, setMotionState],
  );

  const cancelActiveGestureOnUI = useCallback(() => {
    "worklet";
    const currentState = motionState.value;
    const transition = transitionMobilePanel(currentState, {
      type: "gesture.cancel",
      immediate: true,
    });
    if (transition.state === currentState) {
      return null;
    }
    setMotionState(transition.state);
    return animateTransition(transition);
  }, [animateTransition, motionState, setMotionState]);

  // If the app resigns active or enters background mid-drag (e.g. iOS app switcher or notification
  // shade cancelling UIKit touches without firing RNGH onEnd/onFinalize), snap any active gesture
  // straight back to its canonical anchor so the overlay never freezes partially open.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState !== "active") {
        runFromJS(cancelActiveGestureOnUI);
      }
    });
    return () => {
      subscription?.remove();
    };
  }, [cancelActiveGestureOnUI, runFromJS]);

  // Whenever ViewportSnapshot changes (rotate, fold, resize) or leading stops presenting as an
  // overlay (e.g. docking on toggle), synchronously cancel any in-flight animation or mid-swipe
  // gesture and snap directly to the new settled ShellLayout anchor.
  useLayoutEffect(() => {
    const viewportChanged = prevViewportRef.current !== viewport;
    prevViewportRef.current = viewport;
    if (!viewportChanged && !leadingDisallowsOverlay) {
      return;
    }
    const selection = usePanelStore.getState().mobilePanel;
    const settledTarget = selection.closingWorkspaceSidebar
      ? "agent"
      : shellOverlayToMobilePanelTarget(effectiveOverlay);
    if (selection.closingWorkspaceSidebar)
      usePanelStore.getState().finishWorkspaceClose(selection.revision);
    runFromJS(snapToTargetOnUI, settledTarget, selection.revision);
    if (
      settledPanel.getState().target !== settledTarget ||
      settledPanel.getState().revision !== selection.revision
    ) {
      settledPanel.setState({ target: settledTarget, revision: selection.revision });
    }
  }, [
    effectiveOverlay,
    leadingDisallowsOverlay,
    runFromJS,
    settledPanel,
    snapToTargetOnUI,
    viewport,
  ]);

  useLayoutEffect(() => {
    return subscribeMobilePanelSelection((selection) => {
      if (selection.immediate) {
        publishActivePanel(selection.target, selection.revision);
        if (isWeb) {
          applySelection(selection);
          return;
        }
      }
      runFromJS(applySelection, selection);
    });
  }, [applySelection, publishActivePanel, runFromJS]);

  const abortPendingCommit = useCallback(
    (expectedRevision: number) => {
      "worklet";
      const currentState = motionState.value;
      const transition = transitionMobilePanel(currentState, {
        type: "commit.aborted",
        expectedRevision,
      });
      if (transition.state === currentState) {
        return;
      }
      setMotionState(transition.state);
      animateTransition(transition);
    },
    [animateTransition, motionState, setMotionState],
  );

  const beginGesture = useCallback(
    ({ origin, destination }: BeginGestureInput): HeldGesture => {
      "worklet";
      const currentState = motionState.value;
      const held = readPosition();
      if (
        !canBeginMobilePanelGesture({
          state: currentState,
          origin,
          destination,
          position: held,
        })
      ) {
        return { startedRevision: -1, startPosition: held };
      }
      const transition = transitionMobilePanel(currentState, {
        type: "gesture.begin",
        origin,
        destination,
      });
      setMotionState(transition.state);
      moveTo(held, held);
      return {
        startedRevision: transition.state.gesture?.startedRevision ?? -1,
        startPosition: held,
      };
    },
    [motionState, moveTo, readPosition, setMotionState],
  );

  const updateGesture = useCallback(
    (startedRevision: number, nextPosition: number): boolean => {
      "worklet";
      if (!isMobilePanelGestureCurrent(motionState.value, startedRevision)) {
        return false;
      }
      const held = Math.max(-1, Math.min(1, nextPosition));
      moveTo(held, held);
      return true;
    },
    [motionState, moveTo],
  );

  const cancelGesture = useCallback(
    (startedRevision: number) => {
      "worklet";
      const currentState = motionState.value;
      const transition = transitionMobilePanel(currentState, {
        type: "gesture.cancel",
        startedRevision,
      });
      if (transition.state === currentState) {
        return;
      }
      setMotionState(transition.state);
      animateTransition(transition);
    },
    [animateTransition, motionState, setMotionState],
  );

  const finishGesture = useCallback(
    ({ startedRevision, target, success }: FinishGestureInput): MobilePanelCommit | null => {
      "worklet";
      const currentState = motionState.value;
      const transition = transitionMobilePanel(currentState, {
        type: "gesture.finish",
        startedRevision,
        success,
        target,
      });
      if (transition.state === currentState) {
        return null;
      }
      setMotionState(transition.state);
      animateTransition(transition);
      return transition.commit ?? null;
    },
    [animateTransition, motionState, setMotionState],
  );

  const value = useMemo<MobilePanelsRuntime>(
    () => ({
      abortPendingCommit,
      beginGesture,
      cancelGesture,
      finishGesture,
      leftCloseGestureRef,
      leftOpenGestureRef,
      motionState,
      openGesturesBlocked,
      positionDriver,
      readPosition,
      rightOpenGestureRef,
      updateGesture,
      setOpenGestureBlocked,
    }),
    [
      abortPendingCommit,
      beginGesture,
      cancelGesture,
      finishGesture,
      motionState,
      openGesturesBlocked,
      positionDriver,
      readPosition,
      setOpenGestureBlocked,
      updateGesture,
    ],
  );

  return (
    <MobilePanelsContext.Provider value={value}>
      <SettledPanelContext.Provider value={settledPanel}>
        <OpeningPanelContext.Provider value={openingPanel}>
          {isWeb ? children : <WorkspaceSwitchProvider>{children}</WorkspaceSwitchProvider>}
        </OpeningPanelContext.Provider>
      </SettledPanelContext.Provider>
    </MobilePanelsContext.Provider>
  );
}

/** Internal to the mobile-panels module. Callers use gesture and presentation adapters. */
export function useMobilePanelsRuntime(): MobilePanelsRuntime {
  const context = useContext(MobilePanelsContext);
  if (!context) {
    throw new Error("useMobilePanelsRuntime must be used within MobilePanelsProvider");
  }
  return context;
}

/**
 * The panel pans a surface inside the panels can block. A sheet portaled above the panels has none.
 */
export function useMobilePanelGestureRefs(): readonly RefObject<GestureType | undefined>[] {
  const context = useContext(MobilePanelsContext);
  const leftOpen = context?.leftOpenGestureRef;
  const leftClose = context?.leftCloseGestureRef;
  const rightOpen = context?.rightOpenGestureRef;
  return useMemo(
    () => (leftOpen && leftClose && rightOpen ? [leftOpen, leftClose, rightOpen] : []),
    [leftOpen, leftClose, rightOpen],
  );
}

/** The resolved left sidebar width shared by the dock, the overlay, and their gestures. */
export function useLeftPanelWidth(): number {
  return useLeadingRegionLayout().width;
}

export { useIsMobilePanelActive, useSettledMobilePanel };

/** True while `panel` is opening via swipe or targeted by motion, without rerendering on other panels. */
export function useIsMobilePanelOpening(panel: OverlayMobilePanelView): boolean {
  return useStore(useContext(OpeningPanelContext), (opening) => opening === panel);
}

export function useBlockMobilePanelOpenGestures(blocked: boolean): void {
  const { setOpenGestureBlocked } = useMobilePanelsRuntime();
  const [owner] = useState(() => Symbol("mobile-panel-open-gesture-blocker"));

  useLayoutEffect(() => {
    setOpenGestureBlocked(owner, blocked);
    return () => setOpenGestureBlocked(owner, false);
  }, [blocked, owner, setOpenGestureBlocked]);
}

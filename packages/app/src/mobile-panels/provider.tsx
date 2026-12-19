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
  cancelAnimation,
  Easing,
  useAnimatedReaction,
  useSharedValue,
  withTiming,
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
import {
  canBeginMobilePanelGesture,
  createMobilePanelMotionState,
  getMobilePanelAnchor,
  isMobilePanelGestureCurrent,
  transitionMobilePanel,
  type MobilePanelCommit,
  type MobilePanelMotionState,
  type MobilePanelTransition,
} from "./model";

const ANIMATION_DURATION = 220;
const ANIMATION_EASING = Easing.bezier(0.25, 0.1, 0.25, 1);

interface MobilePanelsRuntime {
  abortPendingCommit: (expectedRevision: number) => void;
  beginGesture: (input: BeginGestureInput) => number;
  cancelGesture: (startedRevision: number) => void;
  finishGesture: (input: FinishGestureInput) => MobilePanelCommit | null;
  leftCloseGestureRef: RefObject<GestureType | undefined>;
  leftOpenGestureRef: RefObject<GestureType | undefined>;
  motionState: SharedValue<MobilePanelMotionState>;
  openGesturesBlocked: SharedValue<boolean>;
  position: SharedValue<number>;
  rightOpenGestureRef: RefObject<GestureType | undefined>;
  updateGesture: (startedRevision: number, nextPosition: number) => boolean;
  setOpenGestureBlocked: (owner: symbol, blocked: boolean) => void;
}

interface BeginGestureInput {
  origin: MobilePanelView;
  destination: MobilePanelView;
}

interface FinishGestureInput {
  startedRevision: number;
  success: boolean;
  target: MobilePanelView;
}

const MobilePanelsContext = createContext<MobilePanelsRuntime | null>(null);

export function MobilePanelsProvider({ children }: { children: ReactNode }) {
  const leading = useLeadingRegionLayout();
  const effectiveOverlay = useEffectiveOverlay();
  const viewport = useViewportSnapshot();
  const leadingDisallowsOverlay = leading.placement !== "overlay";
  const prevViewportRef = useRef(viewport);
  const [initialSelection] = useState(() => usePanelStore.getState().mobilePanel);
  const position = useSharedValue(getMobilePanelAnchor(initialSelection.target));
  const motionState = useSharedValue(createMobilePanelMotionState(initialSelection));
  const openGesturesBlocked = useSharedValue(false);
  const openGestureBlockersRef = useRef(new Set<symbol>());
  const leftOpenGestureRef = useRef<GestureType | undefined>(undefined);
  const leftCloseGestureRef = useRef<GestureType | undefined>(undefined);
  const rightOpenGestureRef = useRef<GestureType | undefined>(undefined);
  const [settledPanel] = useState(() => createSettledPanelStore(initialSelection));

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

  useAnimatedReaction(
    () => ({ motionState: motionState.value, position: position.value }),
    ({ motionState: currentState, position: currentPosition }) => {
      const settled = transitionMobilePanel(currentState, {
        type: "position.changed",
        position: currentPosition,
      });
      if (settled.state === currentState) {
        return;
      }
      motionState.value = settled.state;
      scheduleOnRN(publishActivePanel, settled.state.settledTarget, settled.state.revision);
    },
    [motionState, position, publishActivePanel],
  );

  const animateTransition = useCallback(
    (transition: MobilePanelTransition) => {
      "worklet";
      if (transition.snapTarget) {
        cancelAnimation(position);
        position.value = getMobilePanelAnchor(transition.snapTarget);
        return;
      }
      if (!transition.animationTarget) {
        return;
      }
      const target = transition.animationTarget;
      position.value = withTiming(getMobilePanelAnchor(target), {
        duration: ANIMATION_DURATION,
        easing: ANIMATION_EASING,
      });
    },
    [position],
  );

  const applySelection = useCallback(
    (selection: MobilePanelSelection) => {
      "worklet";
      const currentState = motionState.value;
      const transition = transitionMobilePanel(currentState, {
        type: "command",
        selection,
      });
      if (transition.state === currentState) {
        return;
      }
      motionState.value = transition.state;
      animateTransition(transition);
    },
    [animateTransition, motionState],
  );

  const snapToTargetOnUI = useCallback(
    (target: MobilePanelView, revision: number) => {
      "worklet";
      const transition = transitionMobilePanel(motionState.value, {
        type: "viewport.snap",
        target,
        revision,
      });
      motionState.value = transition.state;
      animateTransition(transition);
    },
    [animateTransition, motionState],
  );

  const cancelActiveGestureOnUI = useCallback(() => {
    "worklet";
    const currentState = motionState.value;
    const transition = transitionMobilePanel(currentState, {
      type: "gesture.cancel",
      immediate: true,
    });
    if (transition.state === currentState) {
      return;
    }
    motionState.value = transition.state;
    animateTransition(transition);
  }, [animateTransition, motionState]);

  // If the app resigns active or enters background mid-drag (e.g. iOS app switcher or notification
  // shade cancelling UIKit touches without firing RNGH onEnd/onFinalize), snap any active gesture
  // straight back to its canonical anchor so the overlay never freezes partially open.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState !== "active") {
        scheduleOnUI(cancelActiveGestureOnUI);
      }
    });
    return () => {
      subscription?.remove();
    };
  }, [cancelActiveGestureOnUI]);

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
    scheduleOnUI(snapToTargetOnUI, settledTarget, selection.revision);
    if (
      settledPanel.getState().target !== settledTarget ||
      settledPanel.getState().revision !== selection.revision
    ) {
      settledPanel.setState({ target: settledTarget, revision: selection.revision });
    }
  }, [effectiveOverlay, leadingDisallowsOverlay, settledPanel, snapToTargetOnUI, viewport]);

  useLayoutEffect(() => {
    return subscribeMobilePanelSelection((selection) => {
      if (selection.immediate) {
        publishActivePanel(selection.target, selection.revision);
        if (isWeb) {
          applySelection(selection);
          return;
        }
      }
      if (!isWeb && selection.target === "agent") runOnUISync(applySelection, selection);
      else scheduleOnUI(applySelection, selection);
    });
  }, [applySelection, publishActivePanel]);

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
      motionState.value = transition.state;
      animateTransition(transition);
    },
    [animateTransition, motionState],
  );

  const beginGesture = useCallback(
    ({ origin, destination }: BeginGestureInput): number => {
      "worklet";
      const currentState = motionState.value;
      if (
        !canBeginMobilePanelGesture({
          state: currentState,
          origin,
          destination,
          position: position.value,
        })
      ) {
        return -1;
      }
      const transition = transitionMobilePanel(currentState, {
        type: "gesture.begin",
        origin,
      });
      motionState.value = transition.state;
      cancelAnimation(position);
      return transition.state.gesture?.startedRevision ?? -1;
    },
    [motionState, position],
  );

  const updateGesture = useCallback(
    (startedRevision: number, nextPosition: number): boolean => {
      "worklet";
      if (!isMobilePanelGestureCurrent(motionState.value, startedRevision)) {
        return false;
      }
      position.value = Math.max(-1, Math.min(1, nextPosition));
      return true;
    },
    [motionState, position],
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
      motionState.value = transition.state;
      animateTransition(transition);
    },
    [animateTransition, motionState],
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
      motionState.value = transition.state;
      animateTransition(transition);
      return transition.commit ?? null;
    },
    [animateTransition, motionState],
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
      position,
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
      position,
      setOpenGestureBlocked,
      updateGesture,
    ],
  );

  return (
    <MobilePanelsContext.Provider value={value}>
      <SettledPanelContext.Provider value={settledPanel}>
        {isWeb ? children : <WorkspaceSwitchProvider>{children}</WorkspaceSwitchProvider>}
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

export function useBlockMobilePanelOpenGestures(blocked: boolean): void {
  const { setOpenGestureBlocked } = useMobilePanelsRuntime();
  const [owner] = useState(() => Symbol("mobile-panel-open-gesture-blocker"));

  useLayoutEffect(() => {
    setOpenGestureBlocked(owner, blocked);
    return () => setOpenGestureBlocked(owner, false);
  }, [blocked, owner, setOpenGestureBlocked]);
}

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from "react";
import * as Haptics from "expo-haptics";
import { Gesture, type GestureType, type PanGesture } from "react-native-gesture-handler";
import { useSharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useContentDrag } from "@/components/ui/content-drag";
import { supportsTouchHaptics } from "@/constants/touch-timing";
import type { DragAxis } from "../../types";
import type { NativeDragHost, OverlayPair } from "./controllers";
import {
  createNativePanHost,
  stepNativePanEnd,
  stepNativePanFinalize,
  stepNativePanTouchesCancelled,
  stepNativePanTouchesDown,
  stepNativePanTouchesMove,
  stepNativePanTouchesUp,
  stepNativePanUpdate,
  type NativePanWorkletState,
} from "./native-drag-group";

export interface NativePanCallbacks {
  beginPanTouch: (sid: number, x: number, y: number) => void;
  failPendingOnScroll: (sid: number) => void;
  move: (sid: number, x: number, y: number) => void;
  end: (sid: number, ok: boolean, x: number, y: number) => void;
  finalize: (sid: number) => void;
  dispose: () => void;
}

export interface UseNativePanOptions<T extends NativePanCallbacks> {
  axis: DragAxis;
  disabled: boolean;
  simultaneousGestureRef?: RefObject<GestureType | undefined>;
  overlay: OverlayPair | null;
  createController: (host: NativeDragHost) => T;
}

export function useNativePan<T extends NativePanCallbacks>({
  axis,
  disabled,
  simultaneousGestureRef,
  overlay,
  createController,
}: UseNativePanOptions<T>): { panGesture: PanGesture; controller: T } {
  const { attach, setActive } = useContentDrag();
  const setActiveRef = useRef(setActive);
  useLayoutEffect(() => {
    setActiveRef.current = setActive;
  }, [setActive]);

  const overlayRef = useRef<OverlayPair | null>(overlay);
  useLayoutEffect(() => {
    overlayRef.current = overlay;
  }, [overlay]);

  const inGesture = useSharedValue(false);
  const primaryTouchId = useSharedValue(-1);
  const primaryX = useSharedValue(0);
  const primaryY = useSharedValue(0);
  const panSid = useSharedValue(0);
  const armed = useSharedValue(false);
  const armedSid = useSharedValue(0);
  const armedAxis = useSharedValue<DragAxis>(axis);
  const driveOverlayOnUI = useSharedValue(false);
  const activated = useSharedValue(false);
  const startX = useSharedValue(0);
  const startY = useSharedValue(0);
  const activationDistance = useSharedValue(0);

  const panState = useMemo<NativePanWorkletState>(
    () => ({
      inGesture,
      primaryTouchId,
      primaryX,
      primaryY,
      panSid,
      armed,
      armedSid,
      armedAxis,
      driveOverlayOnUI,
      activated,
      startX,
      startY,
      activationDistance,
    }),
    [
      activated,
      activationDistance,
      armed,
      armedAxis,
      armedSid,
      driveOverlayOnUI,
      inGesture,
      panSid,
      primaryTouchId,
      primaryX,
      primaryY,
      startX,
      startY,
    ],
  );

  const [controller] = useState(() =>
    createController(
      createNativePanHost({
        state: panState,
        getOverlay: () => overlayRef.current,
        triggerHaptic: () => {
          if (supportsTouchHaptics) void Haptics.selectionAsync().catch(() => {});
        },
        setContentDragActive: (active) => setActiveRef.current(active),
      }),
    ),
  );

  const hasSimultaneous = Boolean(simultaneousGestureRef);
  const { beginPanTouch, failPendingOnScroll, move, end, finalize } = controller;
  const panRef = useRef<GestureType | undefined>(undefined);

  const panGesture = useMemo(() => {
    const pan = Gesture.Pan()
      .withRef(panRef)
      .enabled(!disabled)
      .manualActivation(true)
      .onTouchesDown((e) => {
        "worklet";
        const started = stepNativePanTouchesDown(panState, e);
        if (started) scheduleOnRN(beginPanTouch, started.sid, started.x, started.y);
      })
      .onTouchesMove((e, sm) => {
        "worklet";
        const result = stepNativePanTouchesMove(panState, e, hasSimultaneous);
        if (result.action === "fail") {
          if (result.failPendingSid !== null) {
            scheduleOnRN(failPendingOnScroll, result.failPendingSid);
          }
          sm.fail();
        } else if (result.action === "activate") {
          sm.activate();
          const lifted = stepNativePanUpdate(panState, overlay);
          if (lifted) scheduleOnRN(move, lifted.sid, lifted.x, lifted.y);
        }
      })
      .onTouchesUp((e, sm) => {
        "worklet";
        const action = stepNativePanTouchesUp(panState, e);
        if (action === "fail") sm.fail();
        else if (action === "end") sm.end();
      })
      .onTouchesCancelled((_e, sm) => {
        "worklet";
        if (stepNativePanTouchesCancelled(panState) === "fail") sm.fail();
      })
      .onUpdate(() => {
        "worklet";
        const updated = stepNativePanUpdate(panState, overlay);
        if (updated) scheduleOnRN(move, updated.sid, updated.x, updated.y);
      })
      .onEnd((_e, ok) => {
        "worklet";
        const ended = stepNativePanEnd(panState);
        scheduleOnRN(end, ended.sid, ok, ended.x, ended.y);
      })
      .onFinalize(() => {
        "worklet";
        scheduleOnRN(finalize, stepNativePanFinalize(panState));
      });
    if (simultaneousGestureRef) pan.simultaneousWithExternalGesture(simultaneousGestureRef);
    return pan;
  }, [
    beginPanTouch,
    disabled,
    end,
    failPendingOnScroll,
    finalize,
    hasSimultaneous,
    move,
    overlay,
    panState,
    simultaneousGestureRef,
  ]);

  useEffect(() => {
    if (disabled || !attach) return undefined;
    // RNGH updateHandlers preserves the existing handler on panRef without re-running initialize(),
    // while wrapping panRef per panGesture gives IsolatedBottomSheetModal a fresh ref identity to
    // re-extract the live handlerTag whenever the pan gesture is recreated.
    const sheetRef: MutableRefObject<GestureType | undefined> = {
      get current() {
        return panRef.current;
      },
      set current(value) {
        panRef.current = value;
      },
    };
    return attach(sheetRef);
  }, [attach, disabled, panGesture]);

  useEffect(() => () => controller.dispose(), [controller]);

  return { panGesture, controller };
}

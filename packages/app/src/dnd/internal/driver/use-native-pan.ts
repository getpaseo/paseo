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
import { useSharedValue, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useContentDrag } from "@/components/ui/content-drag";
import { supportsTouchHaptics } from "@/constants/touch-timing";
import type { DragAxis } from "../../types";
import type { NativeDragHost } from "./controllers";
import {
  stepNativePanEnd,
  stepNativePanFinalize,
  stepNativePanTouchesCancelled,
  stepNativePanTouchesDown,
  stepNativePanTouchesMove,
  stepNativePanTouchesUp,
  stepNativePanUpdate,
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
  overlayX: SharedValue<number> | null;
  overlayY: SharedValue<number> | null;
  createController: (host: NativeDragHost) => T;
}

export function useNativePan<T extends NativePanCallbacks>({
  axis,
  disabled,
  simultaneousGestureRef,
  overlayX,
  overlayY,
  createController,
}: UseNativePanOptions<T>): { panGesture: PanGesture; controller: T } {
  const { attach, setActive } = useContentDrag();
  const setActiveRef = useRef(setActive);
  useLayoutEffect(() => {
    setActiveRef.current = setActive;
  }, [setActive]);

  const overlayRef = useRef<{
    x: SharedValue<number> | null;
    y: SharedValue<number> | null;
  }>({ x: overlayX, y: overlayY });
  useLayoutEffect(() => {
    overlayRef.current = { x: overlayX, y: overlayY };
  }, [overlayX, overlayY]);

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

  const [controller] = useState(() =>
    createController({
      triggerHaptic: () => {
        if (supportsTouchHaptics) void Haptics.selectionAsync().catch(() => {});
      },
      setContentDragActive: (active) => setActiveRef.current(active),
      canDriveOverlayOnUI: (x, y) =>
        Boolean(x && y && overlayRef.current.x === x && overlayRef.current.y === y),
      markArmedOnUI: (sid, x, y, sourceAxis, driveOverlay) => {
        armedSid.value = sid;
        armedAxis.value = sourceAxis;
        driveOverlayOnUI.value = driveOverlay;
        startX.value = x;
        startY.value = y;
        if (driveOverlay) {
          const currentOverlay = overlayRef.current;
          if (currentOverlay.x && currentOverlay.y) {
            currentOverlay.x.value = x;
            currentOverlay.y.value = y;
          }
        }
        armed.value = true;
      },
      disarmOnUI: () => {
        armed.value = false;
        driveOverlayOnUI.value = false;
        activated.value = false;
      },
    }),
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
        const started = stepNativePanTouchesDown(
          {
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
          },
          e,
        );
        if (started) scheduleOnRN(beginPanTouch, started.sid, started.x, started.y);
      })
      .onTouchesMove((e, sm) => {
        "worklet";
        const result = stepNativePanTouchesMove(
          {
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
          },
          e,
          hasSimultaneous,
        );
        if (result.action === "fail") {
          if (result.failPendingSid !== null)
            scheduleOnRN(failPendingOnScroll, result.failPendingSid);
          sm.fail();
        } else if (result.action === "activate") {
          sm.activate();
        }
      })
      .onTouchesUp((e, sm) => {
        "worklet";
        const action = stepNativePanTouchesUp(
          {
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
          },
          e,
        );
        if (action === "fail") sm.fail();
        else if (action === "end") sm.end();
      })
      .onTouchesCancelled((_e, sm) => {
        "worklet";
        const action = stepNativePanTouchesCancelled({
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
        });
        if (action === "fail") sm.fail();
      })
      .onUpdate(() => {
        "worklet";
        const updated = stepNativePanUpdate(
          {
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
          },
          overlayX,
          overlayY,
        );
        if (updated) scheduleOnRN(move, updated.sid, updated.x, updated.y);
      })
      .onEnd((_e, ok) => {
        "worklet";
        const ended = stepNativePanEnd({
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
        });
        scheduleOnRN(end, ended.sid, ok, ended.x, ended.y);
      })
      .onFinalize(() => {
        "worklet";
        const sid = stepNativePanFinalize({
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
        });
        scheduleOnRN(finalize, sid);
      });
    if (simultaneousGestureRef) pan.simultaneousWithExternalGesture(simultaneousGestureRef);
    return pan;
  }, [
    activated,
    armed,
    armedAxis,
    armedSid,
    beginPanTouch,
    disabled,
    driveOverlayOnUI,
    end,
    failPendingOnScroll,
    finalize,
    hasSimultaneous,
    inGesture,
    move,
    overlayX,
    overlayY,
    panSid,
    primaryTouchId,
    primaryX,
    primaryY,
    simultaneousGestureRef,
    startX,
    startY,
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

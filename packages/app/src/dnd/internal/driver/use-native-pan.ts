import { useEffect, useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import * as Haptics from "expo-haptics";
import { Gesture, type GestureType } from "react-native-gesture-handler";
import { useSharedValue, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useContentDrag } from "@/components/ui/content-drag";
import { supportsTouchHaptics } from "@/constants/touch-timing";
import type { DragAxis } from "../../types";
import { constrainDragPoint } from "../session";
import { NATIVE_HOLD_SLOP_PX, type NativeDragHost } from "./controllers";

const HORIZONTAL_CANCEL_SLOP_PX = 10;

export interface NativePanCallbacks {
  beginPanTouch: (sid: number, x: number, y: number) => void;
  failPendingOnScroll: (sid: number) => void;
  move: (sid: number, x: number, y: number) => void;
  end: (sid: number, ok: boolean, x: number, y: number) => void;
  finalize: (sid: number) => void;
  dispose: () => void;
}

export function useNativePanGesture<Ctrl extends NativePanCallbacks>({
  axis,
  disabled,
  simultaneousGestureRef,
  overlayX,
  overlayY,
  createController,
}: {
  axis: DragAxis;
  disabled: boolean;
  simultaneousGestureRef?: RefObject<GestureType | undefined>;
  overlayX: SharedValue<number>;
  overlayY: SharedValue<number>;
  createController: (host: NativeDragHost) => Ctrl;
}) {
  const { attach, setActive } = useContentDrag();
  const setActiveRef = useRef(setActive);
  const panRef = useRef<GestureType | undefined>(undefined);
  useLayoutEffect(() => void (setActiveRef.current = setActive), [setActive]);

  const inGesture = useSharedValue(false);
  const primaryTouchId = useSharedValue(-1);
  const panSid = useSharedValue(0);
  const armed = useSharedValue(false);
  const armedSid = useSharedValue(0);
  const activated = useSharedValue(false);
  const startX = useSharedValue(0);
  const startY = useSharedValue(0);

  const ctrlRef = useRef<Ctrl | null>(null);
  if (!ctrlRef.current) {
    ctrlRef.current = createController({
      triggerHaptic: () => void (supportsTouchHaptics && Haptics.selectionAsync().catch(() => {})),
      setContentDragActive: (active) => setActiveRef.current(active),
      markArmedOnUI: (sid, x, y) => {
        armedSid.value = sid;
        startX.value = x;
        startY.value = y;
        overlayX.value = x;
        overlayY.value = y;
        armed.value = true;
      },
      disarmOnUI: () => {
        armed.value = false;
        activated.value = false;
      },
    });
  }
  const ctrl = ctrlRef.current;

  useEffect(() => {
    const detach = attach?.(panRef);
    return () => {
      detach?.();
      ctrl.dispose();
    };
  }, [attach, ctrl]);

  const hasSimultaneous = Boolean(simultaneousGestureRef);
  const panGesture = useMemo(() => {
    const pan = Gesture.Pan()
      .withRef(panRef)
      .enabled(!disabled)
      .manualActivation(true)
      .onTouchesDown((e) => {
        "worklet";
        const t = e.changedTouches[0];
        if (inGesture.value || !t) return;
        inGesture.value = true;
        primaryTouchId.value = t.id;
        const sid = panSid.value + 1;
        panSid.value = sid;
        armed.value = false;
        activated.value = false;
        startX.value = t.absoluteX;
        startY.value = t.absoluteY;
        overlayX.value = t.absoluteX;
        overlayY.value = t.absoluteY;
        scheduleOnRN(ctrl.beginPanTouch, sid, t.absoluteX, t.absoluteY);
      })
      .onTouchesMove((e, sm) => {
        "worklet";
        const t = e.changedTouches.find((touch) => touch.id === primaryTouchId.value);
        if (!t) return;
        const sid = panSid.value;
        const dx = t.absoluteX - startX.value;
        const dy = t.absoluteY - startY.value;
        if (!armed.value || armedSid.value !== sid) {
          if (Math.hypot(dx, dy) > NATIVE_HOLD_SLOP_PX) {
            scheduleOnRN(ctrl.failPendingOnScroll, sid);
            sm.fail();
          }
          return;
        }
        if (!activated.value) {
          if (
            hasSimultaneous &&
            axis === "vertical" &&
            Math.abs(dx) > HORIZONTAL_CANCEL_SLOP_PX &&
            Math.abs(dx) > Math.abs(dy)
          ) {
            sm.fail();
            return;
          }
          activated.value = true;
          sm.activate();
        }
      })
      .onTouchesUp((e, sm) => {
        "worklet";
        const primaryLifted = e.changedTouches.some((touch) => touch.id === primaryTouchId.value);
        if (!primaryLifted && e.numberOfTouches > 0) return;
        if (!activated.value) sm.fail();
        else if (e.numberOfTouches > 0) sm.end();
      })
      .onTouchesCancelled((_e, sm) => {
        "worklet";
        if (!armed.value) sm.fail();
      })
      .onUpdate((e) => {
        "worklet";
        const sid = panSid.value;
        if (!armed.value || armedSid.value !== sid) return;
        const pt = constrainDragPoint(axis, startX.value, startY.value, e.absoluteX, e.absoluteY);
        overlayX.value = pt.x;
        overlayY.value = pt.y;
        scheduleOnRN(ctrl.move, sid, e.absoluteX, e.absoluteY);
      })
      .onEnd((e, ok) => {
        "worklet";
        armed.value = false;
        activated.value = false;
        scheduleOnRN(ctrl.end, panSid.value, ok, e.absoluteX, e.absoluteY);
      })
      .onFinalize(() => {
        "worklet";
        inGesture.value = false;
        primaryTouchId.value = -1;
        armed.value = false;
        activated.value = false;
        scheduleOnRN(ctrl.finalize, panSid.value);
      });
    if (simultaneousGestureRef) pan.simultaneousWithExternalGesture(simultaneousGestureRef);
    return pan;
  }, [
    activated,
    armed,
    armedSid,
    axis,
    ctrl,
    disabled,
    hasSimultaneous,
    inGesture,
    overlayX,
    overlayY,
    panSid,
    primaryTouchId,
    simultaneousGestureRef,
    startX,
    startY,
  ]);

  return { ctrl, panGesture };
}

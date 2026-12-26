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
import { constrainDragPoint } from "../session";
import { decideNativePanMove, type NativeDragHost } from "./controllers";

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
  const panSid = useSharedValue(0);
  const armed = useSharedValue(false);
  const armedSid = useSharedValue(0);
  const armedAxis = useSharedValue<DragAxis>(axis);
  const activated = useSharedValue(false);
  const startX = useSharedValue(0);
  const startY = useSharedValue(0);

  const [controller] = useState(() =>
    createController({
      triggerHaptic: () => {
        if (supportsTouchHaptics) void Haptics.selectionAsync().catch(() => {});
      },
      setContentDragActive: (active) => setActiveRef.current(active),
      markArmedOnUI: (sid, x, y, sourceAxis) => {
        armedSid.value = sid;
        armedAxis.value = sourceAxis;
        startX.value = x;
        startY.value = y;
        const currentOverlay = overlayRef.current;
        if (currentOverlay.x && currentOverlay.y) {
          currentOverlay.x.value = x;
          currentOverlay.y.value = y;
        }
        armed.value = true;
      },
      disarmOnUI: () => {
        armed.value = false;
        activated.value = false;
      },
    }),
  );

  const hasSimultaneous = Boolean(simultaneousGestureRef);
  const { beginPanTouch, failPendingOnScroll, move, end, finalize } = controller;

  const { panGesture, panRef } = useMemo(() => {
    const ref: MutableRefObject<GestureType | undefined> = { current: undefined };
    const pan = Gesture.Pan()
      .withRef(ref)
      .enabled(!disabled)
      .manualActivation(true)
      .onTouchesDown((e) => {
        "worklet";
        if (inGesture.value) return;
        const t = e.changedTouches[0];
        if (!t) return;
        inGesture.value = true;
        primaryTouchId.value = t.id;
        const sid = panSid.value + 1;
        panSid.value = sid;
        armed.value = false;
        activated.value = false;
        startX.value = t.absoluteX;
        startY.value = t.absoluteY;
        scheduleOnRN(beginPanTouch, sid, t.absoluteX, t.absoluteY);
      })
      .onTouchesMove((e, sm) => {
        "worklet";
        if (activated.value) return;
        const t = e.changedTouches.find((touch) => touch.id === primaryTouchId.value);
        if (!t) return;
        const sid = panSid.value;
        const isArmed = armed.value && armedSid.value === sid;
        const decision = decideNativePanMove({
          dx: t.absoluteX - startX.value,
          dy: t.absoluteY - startY.value,
          armed: isArmed,
          axis,
          hasSimultaneous,
        });
        if (decision === "fail") {
          if (!isArmed) scheduleOnRN(failPendingOnScroll, sid);
          else armed.value = false;
          sm.fail();
          return;
        }
        if (decision === "activate") {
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
        if (!activated.value) sm.fail();
      })
      .onUpdate((e) => {
        "worklet";
        const sid = panSid.value;
        if (!armed.value || armedSid.value !== sid) return;
        const pt = constrainDragPoint(
          armedAxis.value,
          startX.value,
          startY.value,
          e.absoluteX,
          e.absoluteY,
        );
        if (overlayX && overlayY) {
          overlayX.value = pt.x;
          overlayY.value = pt.y;
        }
        scheduleOnRN(move, sid, e.absoluteX, e.absoluteY);
      })
      .onEnd((e, ok) => {
        "worklet";
        armed.value = false;
        activated.value = false;
        scheduleOnRN(end, panSid.value, ok, e.absoluteX, e.absoluteY);
      })
      .onFinalize(() => {
        "worklet";
        inGesture.value = false;
        primaryTouchId.value = -1;
        armed.value = false;
        activated.value = false;
        scheduleOnRN(finalize, panSid.value);
      });
    if (simultaneousGestureRef) pan.simultaneousWithExternalGesture(simultaneousGestureRef);
    return { panGesture: pan, panRef: ref };
  }, [
    activated,
    armed,
    armedAxis,
    armedSid,
    axis,
    beginPanTouch,
    disabled,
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
    simultaneousGestureRef,
    startX,
    startY,
  ]);

  useEffect(() => {
    if (disabled) return undefined;
    return attach?.(panRef);
  }, [attach, disabled, panRef]);

  useEffect(() => () => controller.dispose(), [controller]);

  return { panGesture, controller };
}

import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { View, type GestureResponderEvent } from "react-native";
import * as Haptics from "expo-haptics";
import { Gesture, GestureDetector, type GestureType } from "react-native-gesture-handler";
import { useSharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useContentDrag } from "@/components/ui/content-drag";
import { supportsTouchHaptics } from "@/constants/touch-timing";
import type { DragHandleProps } from "../../types";
import { constrainDragPoint } from "../session";
import {
  createNativeDragController,
  NATIVE_HOLD_SLOP_PX,
  type NativeDragController,
  type PointerDriverHostProps,
} from "./controllers";

const NativeHandleContext = createContext<NativeDragController | null>(null);

export function PointerDriverHost({
  source,
  simultaneousGestureRef,
  style,
  testID,
  session,
  overlayX,
  overlayY,
  children,
}: PointerDriverHostProps): ReactElement {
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

  const [ctrl] = useState(() =>
    createNativeDragController(
      session,
      {
        triggerHaptic: () => {
          if (supportsTouchHaptics) void Haptics.selectionAsync().catch(() => {});
        },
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
      },
      source,
    ),
  );
  useLayoutEffect(() => ctrl.updateConfig(source), [ctrl, source]);
  useEffect(() => {
    const detach = attach?.(panRef);
    return () => {
      detach?.();
      ctrl.dispose();
    };
  }, [attach, ctrl]);

  const { axis, disabled } = source;
  const panGesture = useMemo(() => {
    const pan = Gesture.Pan()
      .withRef(panRef)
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
        scheduleOnRN(ctrl.beginPanTouch, sid, t.absoluteX, t.absoluteY);
      })
      .onTouchesMove((e, sm) => {
        "worklet";
        const t = e.changedTouches.find((touch) => touch.id === primaryTouchId.value);
        if (!t) return;
        const sid = panSid.value;
        if (!armed.value || armedSid.value !== sid) {
          if (
            Math.hypot(t.absoluteX - startX.value, t.absoluteY - startY.value) > NATIVE_HOLD_SLOP_PX
          ) {
            scheduleOnRN(ctrl.failPendingOnScroll, sid);
            sm.fail();
          }
          return;
        }
        if (!activated.value) {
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
    inGesture,
    overlayX,
    overlayY,
    panSid,
    primaryTouchId,
    simultaneousGestureRef,
    startX,
    startY,
  ]);

  return (
    <NativeHandleContext.Provider value={ctrl}>
      <GestureDetector gesture={panGesture}>
        <View collapsable={false} style={style} testID={testID}>
          {children}
        </View>
      </GestureDetector>
    </NativeHandleContext.Provider>
  );
}

export function PointerDragHandle(props: DragHandleProps): ReactElement {
  const c = useContext(NativeHandleContext);
  const touchProps = useMemo(() => {
    const onEnd = () => c?.onHandleTouch("end");
    return {
      onTouchStart: (e: GestureResponderEvent) =>
        c?.onHandleTouch("start", e.nativeEvent.pageX, e.nativeEvent.pageY),
      onTouchMove: (e: GestureResponderEvent) =>
        c?.onHandleTouch("move", e.nativeEvent.pageX, e.nativeEvent.pageY),
      onTouchEnd: onEnd,
      onTouchCancel: onEnd,
    };
  }, [c]);
  return (
    <View
      accessible
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      collapsable={false}
      {...touchProps}
      style={props.style}
      testID={props.testID}
    >
      {props.children}
    </View>
  );
}

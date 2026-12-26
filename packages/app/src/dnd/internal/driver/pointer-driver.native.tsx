import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactElement,
} from "react";
import { View, type GestureResponderEvent } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import type { DragHandleProps } from "../../types";
import { createNativeDragController, type PointerDriverHostProps } from "./controllers";
import { NativeDragGroupContext, type NativeDragGroupController } from "./native-drag-group";
import { useNativePanGesture } from "./use-native-pan";

interface NativeHandleReceiver {
  onHandleTouch: (kind: "start" | "move" | "end", x?: number, y?: number) => void;
}

const NativeHandleContext = createContext<NativeHandleReceiver | null>(null);

function makeTouchProps(onTouch: (kind: "start" | "move" | "end", x?: number, y?: number) => void) {
  const onEnd = () => onTouch("end");
  return {
    onTouchStart: (e: GestureResponderEvent) =>
      onTouch("start", e.nativeEvent.pageX, e.nativeEvent.pageY),
    onTouchMove: (e: GestureResponderEvent) =>
      onTouch("move", e.nativeEvent.pageX, e.nativeEvent.pageY),
    onTouchEnd: onEnd,
    onTouchCancel: onEnd,
  };
}

function GroupedPointerDriverHost({
  group,
  source,
  style,
  testID,
  children,
}: {
  group: NativeDragGroupController;
  source: PointerDriverHostProps["source"];
  style: PointerDriverHostProps["style"];
  testID: PointerDriverHostProps["testID"];
  children: PointerDriverHostProps["children"];
}): ReactElement {
  const sourceRef = useRef(source);
  useLayoutEffect(() => {
    sourceRef.current = source;
    group.updateSourceConfig(source);
    if (source.disabled) group.cancelSourceIfActive(source.id);
  }, [group, source]);
  useEffect(() => () => group.cancelSourceIfActive(sourceRef.current.id), [group]);

  const handleReceiver = useMemo<NativeHandleReceiver>(
    () => ({
      onHandleTouch: (kind, x, y) => group.onSourceTouch(sourceRef.current, true, kind, x, y),
    }),
    [group],
  );
  const bodyTouchProps = useMemo(
    () =>
      source.handleOnly
        ? undefined
        : makeTouchProps((kind, x, y) => group.onSourceTouch(sourceRef.current, false, kind, x, y)),
    [group, source.handleOnly],
  );

  return (
    <NativeHandleContext.Provider value={handleReceiver}>
      <View collapsable={false} {...bodyTouchProps} style={style} testID={testID}>
        {children}
      </View>
    </NativeHandleContext.Provider>
  );
}

function StandalonePointerDriverHost({
  source,
  simultaneousGestureRef,
  style,
  testID,
  session,
  overlayX,
  overlayY,
  children,
}: PointerDriverHostProps): ReactElement {
  const { ctrl, panGesture } = useNativePanGesture({
    axis: source.axis,
    disabled: source.disabled,
    simultaneousGestureRef,
    overlayX,
    overlayY,
    createController: (host) => createNativeDragController(session, host, source),
  });
  useLayoutEffect(() => ctrl.updateConfig(source), [ctrl, source]);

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

export function PointerDriverHost(props: PointerDriverHostProps): ReactElement {
  const group = useContext(NativeDragGroupContext);
  if (group) {
    return (
      <GroupedPointerDriverHost
        group={group}
        source={props.source}
        style={props.style}
        testID={props.testID}
      >
        {props.children}
      </GroupedPointerDriverHost>
    );
  }
  return <StandalonePointerDriverHost {...props} />;
}

export function PointerDragHandle(props: DragHandleProps): ReactElement {
  const c = useContext(NativeHandleContext);
  const touchProps = useMemo(
    () => makeTouchProps((kind, x, y) => c?.onHandleTouch(kind, x, y)),
    [c],
  );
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

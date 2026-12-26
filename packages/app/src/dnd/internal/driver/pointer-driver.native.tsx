import {
  Fragment,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { View, type GestureResponderEvent } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import type { SharedValue } from "react-native-reanimated";
import type { DragHandleProps } from "../../types";
import type { PointerDragGroupProps, PointerDriverHostProps } from "./controllers";
import {
  createNativeDragController,
  createNativeDragGroupController,
  NativeDragGroupContext,
  type NativeDragGroupContextValue,
} from "./native-drag-group";
import { useNativePan } from "./use-native-pan";

export type { PointerDragGroupProps } from "./controllers";

export const REQUIRES_TRANSFORM_HOST_EPOCH_RESET: boolean = true;

type HandleTouchHandler = (
  kind: "start" | "move" | "end",
  x?: number,
  y?: number,
  touchCount?: number,
  touchId?: string | number | null,
) => boolean;

function createTouchProps(handler: HandleTouchHandler) {
  const onEnd = (e: GestureResponderEvent) => {
    if (handler("end", 0, 0, 1, e.nativeEvent.identifier)) {
      e.stopPropagation();
    }
  };
  return {
    onTouchStart: (e: GestureResponderEvent) => {
      if (
        handler(
          "start",
          e.nativeEvent.pageX,
          e.nativeEvent.pageY,
          e.nativeEvent.touches?.length ?? 1,
          e.nativeEvent.identifier,
        )
      ) {
        e.stopPropagation();
      }
    },
    onTouchMove: (e: GestureResponderEvent) => {
      if (
        handler(
          "move",
          e.nativeEvent.pageX,
          e.nativeEvent.pageY,
          e.nativeEvent.touches?.length ?? 1,
          e.nativeEvent.identifier,
        )
      ) {
        e.stopPropagation();
      }
    },
    onTouchEnd: onEnd,
    onTouchCancel: onEnd,
  };
}

const NativeHandleContext = createContext<HandleTouchHandler | null>(null);

export function PointerDragGroup({
  axis,
  disabled = false,
  simultaneousGestureRef,
  children,
}: PointerDragGroupProps): ReactNode {
  const [overlay, setOverlay] = useState<{
    x: SharedValue<number>;
    y: SharedValue<number>;
  } | null>(null);

  const { panGesture, controller } = useNativePan({
    axis,
    disabled,
    simultaneousGestureRef,
    overlayX: overlay?.x ?? null,
    overlayY: overlay?.y ?? null,
    createController: (host) => createNativeDragGroupController(host, { disabled }),
  });

  useLayoutEffect(() => {
    controller.setDisabled(disabled);
  }, [controller, disabled]);

  const registerOverlay = useCallback((x: SharedValue<number>, y: SharedValue<number>) => {
    setOverlay((prev) => (prev?.x === x && prev?.y === y ? prev : { x, y }));
  }, []);

  const contextValue = useMemo<NativeDragGroupContextValue>(
    () => ({ controller, registerOverlay }),
    [controller, registerOverlay],
  );

  const detectorChild =
    isValidElement(children) && children.type !== Fragment ? (
      children
    ) : (
      <View collapsable={false}>{children}</View>
    );

  return (
    <NativeDragGroupContext.Provider value={contextValue}>
      <GestureDetector gesture={panGesture}>{detectorChild}</GestureDetector>
    </NativeDragGroupContext.Provider>
  );
}

function GroupedPointerDriverHost({
  source,
  style,
  testID,
  session,
  overlayX,
  overlayY,
  children,
  group,
}: PointerDriverHostProps & { group: NativeDragGroupContextValue }): ReactElement {
  const { controller, registerOverlay } = group;
  const [rowToken] = useState(() => controller.allocateRowToken());

  useLayoutEffect(() => {
    registerOverlay(overlayX, overlayY);
  }, [overlayX, overlayY, registerOverlay]);

  useLayoutEffect(() => {
    controller.upsertRow(rowToken, { source, session });
  }, [controller, rowToken, session, source]);

  useLayoutEffect(
    () => () => {
      controller.unregisterRow(rowToken);
    },
    [controller, rowToken],
  );

  const handleTouch = useCallback<HandleTouchHandler>(
    (kind, x, y, touchCount, touchId) =>
      controller.onRowTouch(rowToken, kind, true, x, y, touchCount, touchId),
    [controller, rowToken],
  );

  const rowTouchProps = useMemo(() => {
    if (source.handleOnly || source.disabled) return undefined;
    return createTouchProps((kind, x, y, touchCount, touchId) =>
      controller.onRowTouch(rowToken, kind, false, x, y, touchCount, touchId),
    );
  }, [controller, rowToken, source.disabled, source.handleOnly]);

  return (
    <NativeHandleContext.Provider value={handleTouch}>
      <View collapsable={false} {...rowTouchProps} style={style} testID={testID}>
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
  const { panGesture, controller } = useNativePan({
    axis: source.axis,
    disabled: source.disabled,
    simultaneousGestureRef,
    overlayX,
    overlayY,
    createController: (host) => createNativeDragController(session, host, source),
  });

  useLayoutEffect(() => {
    controller.updateConfig(source);
  }, [controller, source]);

  return (
    <NativeHandleContext.Provider value={controller.onHandleTouch}>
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
  if (group) return <GroupedPointerDriverHost {...props} group={group} />;
  return <StandalonePointerDriverHost {...props} />;
}

export function PointerDragHandle(props: DragHandleProps): ReactElement {
  const onHandleTouch = useContext(NativeHandleContext);
  const touchProps = useMemo(
    () => (onHandleTouch ? createTouchProps(onHandleTouch) : undefined),
    [onHandleTouch],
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

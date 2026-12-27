import {
  Fragment,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { View, type GestureResponderEvent } from "react-native";
import { Gesture, GestureDetector, type PanGesture } from "react-native-gesture-handler";
import { useRetainedPanelActive } from "@/components/retained-panel";
import type {
  PointerDragGroupProps,
  PointerDragHandleProps,
  PointerDriverHostProps,
} from "./controllers";
import {
  createNativeDragController,
  createNativeDragGroupController,
  NativeDragGroupContext,
  type NativeDragGroupController,
  type OverlayPair,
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

function RetainedGestureDetector({
  panGesture,
  retainedGestureHost,
  gestureHostPresented,
  onHidden,
  children,
}: {
  panGesture: PanGesture;
  retainedGestureHost: boolean;
  gestureHostPresented?: boolean;
  onHidden: () => void;
  children: ReactElement;
}): ReactElement {
  const panelActive = useRetainedPanelActive({
    subscribe: retainedGestureHost && gestureHostPresented === undefined,
  });
  const presented = gestureHostPresented ?? panelActive;
  useEffect(() => {
    if (!presented) onHidden();
  }, [onHidden, presented]);
  // Changing the gesture count reattaches handlers when a retained native tag reappears. A config
  // update alone leaves RNGH's old attachment in place.
  const gesture = useMemo(
    () =>
      presented ? panGesture : Gesture.Simultaneous(panGesture, Gesture.Manual().enabled(false)),
    [panGesture, presented],
  );
  return <GestureDetector gesture={gesture}>{children}</GestureDetector>;
}

export function PointerDragGroup({
  axis,
  disabled = false,
  simultaneousGestureRef,
  retainedGestureHost = false,
  gestureHostPresented,
  overlayX,
  overlayY,
  children,
}: PointerDragGroupProps): ReactNode {
  const overlay = useMemo<OverlayPair>(() => ({ x: overlayX, y: overlayY }), [overlayX, overlayY]);

  const { panGesture, controller } = useNativePan({
    axis,
    disabled,
    simultaneousGestureRef,
    overlay,
    createController: (host) =>
      createNativeDragGroupController(host, {
        disabled,
      }),
  });

  useLayoutEffect(() => {
    controller.setDisabled(disabled);
  }, [controller, disabled]);

  const detectorChild =
    isValidElement(children) && children.type !== Fragment ? (
      children
    ) : (
      <View collapsable={false}>{children}</View>
    );

  return (
    <NativeDragGroupContext.Provider value={controller}>
      <RetainedGestureDetector
        panGesture={panGesture}
        retainedGestureHost={retainedGestureHost}
        gestureHostPresented={gestureHostPresented}
        onHidden={controller.dispose}
      >
        {detectorChild}
      </RetainedGestureDetector>
    </NativeDragGroupContext.Provider>
  );
}

function GroupedPointerDriverHost({
  source,
  preserveActiveOnUnmount = false,
  style,
  testID,
  session,
  overlayX,
  overlayY,
  children,
  controller,
}: PointerDriverHostProps & { controller: NativeDragGroupController }): ReactElement {
  const [rowToken] = useState(() => controller.allocateRowToken());
  const overlay = useMemo<OverlayPair>(() => ({ x: overlayX, y: overlayY }), [overlayX, overlayY]);
  const preserveActiveRef = useRef(preserveActiveOnUnmount);
  useLayoutEffect(() => {
    preserveActiveRef.current = preserveActiveOnUnmount;
  }, [preserveActiveOnUnmount]);

  useLayoutEffect(() => {
    controller.upsertRow(rowToken, { source, session, overlay });
  }, [controller, overlay, rowToken, session, source]);

  useLayoutEffect(
    () => () => {
      controller.unregisterRow(rowToken, { preserveActive: preserveActiveRef.current });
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
  const overlay = useMemo<OverlayPair>(() => ({ x: overlayX, y: overlayY }), [overlayX, overlayY]);
  const { panGesture, controller } = useNativePan({
    axis: source.axis,
    disabled: source.disabled,
    simultaneousGestureRef,
    overlay,
    createController: (host) => createNativeDragController(session, host, source, overlay),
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
  const controller = useContext(NativeDragGroupContext);
  if (controller) return <GroupedPointerDriverHost {...props} controller={controller} />;
  return <StandalonePointerDriverHost {...props} />;
}

export function PointerDragHandle(props: PointerDragHandleProps): ReactElement {
  const onHandleTouch = useContext(NativeHandleContext);
  const disabled = Boolean(props.disabled);
  const touchProps = useMemo(
    () => (!disabled && onHandleTouch ? createTouchProps(onHandleTouch) : undefined),
    [disabled, onHandleTouch],
  );

  if (props.variant === "container") {
    return (
      <View collapsable={false} {...touchProps} style={props.style} testID={props.testID}>
        {props.children}
      </View>
    );
  }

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

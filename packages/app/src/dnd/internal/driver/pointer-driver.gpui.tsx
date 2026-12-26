import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { findNodeHandle, View, type PointerEvent } from "react-native";
import type { DragHandleProps } from "../../types";
import type { PointerDriverHostProps } from "./controllers";
import {
  createGpuiPointerController,
  type GpuiPointerController,
  type GpuiPointerDragApi,
  type GpuiPointerSample,
} from "./gpui-controller";

const GpuiHandleContext = createContext<GpuiPointerController | null>(null);

let cachedPointerDrag: GpuiPointerDragApi | null | undefined;

function getGpuiPointerDrag(): GpuiPointerDragApi | null {
  if (cachedPointerDrag !== undefined) return cachedPointerDrag;
  try {
    const desktop = require("@react-native-gpui/core/desktop") as {
      PointerDrag?: GpuiPointerDragApi;
    };
    cachedPointerDrag =
      typeof desktop?.PointerDrag?.start === "function" ? desktop.PointerDrag : null;
  } catch {
    cachedPointerDrag = null;
  }
  return cachedPointerDrag;
}

const toSample = (event: PointerEvent): GpuiPointerSample => {
  const native = event.nativeEvent;
  return {
    pointerId: native.pointerId,
    button: native.button,
    buttons: native.buttons,
    pageX: native.pageX,
    pageY: native.pageY,
  };
};

export function PointerDriverHost(props: PointerDriverHostProps): ReactElement {
  const { source, style, testID, session, children } = props;
  const viewRef = useRef<View>(null);

  const [ctrl] = useState(() =>
    createGpuiPointerController(
      session,
      {
        startPointerDrag: (handlers, options) => {
          const pointerDrag = getGpuiPointerDrag();
          return pointerDrag ? pointerDrag.start(handlers, options) : null;
        },
        resolveTag: () => {
          const node = viewRef.current;
          if (!node) return null;
          const tag = findNodeHandle(node);
          return typeof tag === "number" ? tag : null;
        },
      },
      source,
    ),
  );

  useLayoutEffect(() => ctrl.updateConfig(source), [ctrl, source]);
  useEffect(() => () => ctrl.dispose(), [ctrl]);

  const onPointerDown = useCallback(
    (event: PointerEvent) => ctrl.onPointerDown(toSample(event), false),
    [ctrl],
  );
  const onPointerMove = useCallback(
    (event: PointerEvent) => ctrl.onPointerMove(toSample(event)),
    [ctrl],
  );
  const onPointerUp = useCallback(
    (event: PointerEvent) => ctrl.onPointerUp(toSample(event)),
    [ctrl],
  );
  const onPointerCancel = useCallback(
    (event: PointerEvent) => ctrl.onPointerCancel(event.nativeEvent.pointerId),
    [ctrl],
  );

  return (
    <GpuiHandleContext.Provider value={ctrl}>
      <View
        ref={viewRef}
        collapsable={false}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        style={style}
        testID={testID}
      >
        {children}
      </View>
    </GpuiHandleContext.Provider>
  );
}

export function PointerDragHandle(props: DragHandleProps): ReactElement {
  const ctrl = useContext(GpuiHandleContext);
  const onPointerDown = useCallback(
    (event: PointerEvent) => {
      if (!ctrl) return;
      event.stopPropagation();
      ctrl.onPointerDown(toSample(event), true);
    },
    [ctrl],
  );

  return (
    <View
      accessible
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      collapsable={false}
      onPointerDown={onPointerDown}
      style={props.style}
      testID={props.testID}
    >
      {props.children}
    </View>
  );
}

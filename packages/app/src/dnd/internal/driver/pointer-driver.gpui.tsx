import {
  createContext,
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
import { findNodeHandle, View, type PointerEvent, type ViewProps } from "react-native";
import type {
  PointerDragGroupProps,
  PointerDragHandleProps,
  PointerDriverHostProps,
} from "./controllers";
import {
  createGpuiPointerController,
  type GpuiCaptureHandle,
  type GpuiCapturePoint,
  type GpuiPointerController,
  type GpuiPointerSample,
} from "./gpui-controller";

export type { PointerDragGroupProps } from "./controllers";

export const REQUIRES_TRANSFORM_HOST_EPOCH_RESET: boolean = false;

export function PointerDragGroup({ children }: PointerDragGroupProps): ReactNode {
  return children;
}

const GpuiHandleContext = createContext<GpuiPointerController | null>(null);

interface NativePointerDrag {
  start(
    handlers: {
      onMove?: (event: GpuiCapturePoint) => void;
      onUp?: (event: GpuiCapturePoint) => void;
      onCancel?: () => void;
    },
    options?: { tag?: number | null },
  ): GpuiCaptureHandle | null;
}

let cachedPointerDrag: NativePointerDrag | null | undefined;

function getGpuiPointerDrag(): NativePointerDrag | null {
  if (cachedPointerDrag !== undefined) return cachedPointerDrag;
  try {
    const desktop = require("@react-native-gpui/core/desktop") as {
      PointerDrag?: NativePointerDrag;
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
  const { source, keyboard, style, testID, session, children } = props;
  const viewRef = useRef<View>(null);
  const keyboardRef = useRef(keyboard ?? null);
  useLayoutEffect(() => {
    keyboardRef.current = keyboard ?? null;
  }, [keyboard]);

  const [ctrl] = useState(() =>
    createGpuiPointerController(
      session,
      {
        startCapture: (handlers) => {
          const pointerDrag = getGpuiPointerDrag();
          if (!pointerDrag) return null;
          const node = viewRef.current;
          const rawTag = node ? findNodeHandle(node) : null;
          const tag = typeof rawTag === "number" ? rawTag : null;
          return pointerDrag.start(
            {
              onMove: (event) => handlers.onMove({ x: event.x, y: event.y }),
              onUp: (event) => handlers.onUp({ x: event.x, y: event.y }),
              onCancel: () => handlers.onCancel(),
            },
            { tag },
          );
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

  const hasKeyboard = Boolean(keyboard);
  const gpuiKeyProps = useMemo(() => {
    if (!hasKeyboard) return undefined;
    return {
      onKeyDown: (event: {
        nativeEvent?: GpuiKeyDownNativeEvent;
        preventDefault?: () => void;
        stopPropagation?: () => void;
      }) => {
        const key = event.nativeEvent?.key;
        if (!key) return;
        const handled = keyboardRef.current?.onKeyDown({
          key,
          preventDefault: () => event.preventDefault?.(),
        });
        if (handled) {
          event.stopPropagation?.();
        }
      },
      onBlur: () => {
        keyboardRef.current?.onBlur?.();
      },
    } as ViewProps;
  }, [hasKeyboard]);

  return (
    <GpuiHandleContext.Provider value={ctrl}>
      <View
        ref={viewRef}
        collapsable={false}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        {...gpuiKeyProps}
        style={style}
        testID={testID}
      >
        {children}
      </View>
    </GpuiHandleContext.Provider>
  );
}

interface GpuiKeyDownNativeEvent {
  key?: string;
}

export function PointerDragHandle(props: PointerDragHandleProps): ReactElement {
  const ctrl = useContext(GpuiHandleContext);
  const keyboardRef = useRef(props.keyboard ?? null);
  useLayoutEffect(() => {
    keyboardRef.current = props.keyboard ?? null;
  }, [props.keyboard]);

  const onPointerDown = useCallback(
    (event: PointerEvent) => {
      if (!ctrl) return;
      event.stopPropagation();
      ctrl.onPointerDown(toSample(event), true);
    },
    [ctrl],
  );

  const focusable = Boolean(props.keyboard?.focusable);
  const hasKeyboard = Boolean(props.keyboard);
  const gpuiKeyProps = useMemo(() => {
    if (!hasKeyboard) return undefined;
    return {
      focusable,
      onKeyDown: (event: {
        nativeEvent?: GpuiKeyDownNativeEvent;
        preventDefault?: () => void;
        stopPropagation?: () => void;
      }) => {
        const key = event.nativeEvent?.key;
        if (!key) return;
        const handled = keyboardRef.current?.onKeyDown({
          key,
          preventDefault: () => event.preventDefault?.(),
        });
        if (handled) {
          event.stopPropagation?.();
        }
      },
      onBlur: () => {
        keyboardRef.current?.onBlur?.();
      },
    } as ViewProps;
  }, [focusable, hasKeyboard]);

  return (
    <View
      accessible
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      collapsable={false}
      onPointerDown={onPointerDown}
      {...gpuiKeyProps}
      style={props.style}
      testID={props.testID}
    >
      {props.children}
    </View>
  );
}

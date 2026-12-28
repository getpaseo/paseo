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

interface GpuiKeyDownNativeEvent {
  key?: string;
}

function useGpuiKeyboardProps(
  keyboard: PointerDragHandleProps["keyboard"],
  options?: { includeFocusable?: boolean },
): ViewProps | undefined {
  const keyboardRef = useRef(keyboard ?? null);
  useLayoutEffect(() => {
    keyboardRef.current = keyboard ?? null;
  }, [keyboard]);

  const hasKeyboard = Boolean(keyboard);
  const focusable = options?.includeFocusable ? Boolean(keyboard?.focusable) : undefined;
  return useMemo(() => {
    if (!hasKeyboard) return undefined;
    return {
      ...(focusable !== undefined ? { focusable } : null),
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
}

export function PointerDriverHost(props: PointerDriverHostProps): ReactElement {
  const {
    source,
    keyboard,
    preserveActiveOnUnmount = false,
    style,
    testID,
    session,
    children,
  } = props;
  const viewRef = useRef<View>(null);
  const preserveActiveRef = useRef(preserveActiveOnUnmount);
  useLayoutEffect(() => {
    preserveActiveRef.current = preserveActiveOnUnmount;
  }, [preserveActiveOnUnmount]);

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
  useEffect(() => () => ctrl.dispose({ preserveActive: preserveActiveRef.current }), [ctrl]);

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

  const gpuiKeyProps = useGpuiKeyboardProps(keyboard);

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

export function PointerDragHandle(props: PointerDragHandleProps): ReactElement {
  const ctrl = useContext(GpuiHandleContext);
  const isContainer = props.variant === "container";
  const disabled = Boolean(props.disabled);

  const onPointerDown = useCallback(
    (event: PointerEvent) => {
      if (!ctrl || disabled) return;
      event.stopPropagation();
      ctrl.onPointerDown(toSample(event), true);
    },
    [ctrl, disabled],
  );

  const gpuiKeyProps = useGpuiKeyboardProps(disabled ? null : props.keyboard, {
    includeFocusable: !isContainer,
  });

  if (isContainer) {
    return (
      <View
        collapsable={false}
        onPointerDown={disabled ? undefined : onPointerDown}
        {...gpuiKeyProps}
        style={props.style}
        testID={props.testID}
      >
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
      onPointerDown={disabled ? undefined : onPointerDown}
      {...gpuiKeyProps}
      style={props.style}
      testID={props.testID}
    >
      {props.children}
    </View>
  );
}

import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { View } from "react-native";
import { suspendBrowserSurfacePointerEvents } from "@/desktop/browser/resident-webviews";
import type { DragHandleProps } from "../../types";
import {
  createWebPointerController,
  type PointerDragGroupProps,
  type PointerDriverHostProps,
  type WebPointerController,
  type WebPointerSample,
} from "./controllers";

export type { PointerDragGroupProps } from "./controllers";

export const REQUIRES_TRANSFORM_HOST_EPOCH_RESET: boolean = false;

export function PointerDragGroup({ children }: PointerDragGroupProps): ReactNode {
  return children;
}

const WebHandleContext = createContext<WebPointerController | null>(null);
let iframeLocks = 0;
let iframeStyle: HTMLStyleElement | null = null;
let dragEndReason: "drop" | "cancel" | "escape" = "cancel";

function suppressTrailingClick(awaitPointerUp: boolean): void {
  if (typeof window === "undefined") return;
  let active = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cleanup = () => {
    if (!active) return;
    active = false;
    window.removeEventListener("click", onClick, true);
    window.removeEventListener("pointerdown", cleanup, true);
    window.removeEventListener("pointerup", onPointerUp, true);
    window.removeEventListener("pointercancel", cleanup, true);
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const scheduleCleanup = () => {
    if (active && timer === null) {
      timer = setTimeout(cleanup, 0);
    }
  };
  const onClick = (event: MouseEvent) => {
    // Keyboard activations (Enter/Space) have detail === 0 and must never be swallowed.
    if (event.detail === 0) return;
    event.preventDefault();
    event.stopPropagation();
    cleanup();
  };
  const onPointerUp = () => {
    window.removeEventListener("pointerup", onPointerUp, true);
    window.removeEventListener("pointercancel", cleanup, true);
    scheduleCleanup();
  };
  window.addEventListener("click", onClick, true);
  window.addEventListener("pointerdown", cleanup, true);
  if (awaitPointerUp) {
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", cleanup, true);
  } else {
    scheduleCleanup();
  }
}

function suspendWebSurfaces(): () => void {
  const releaseBrowser = suspendBrowserSurfacePointerEvents();
  if (typeof document !== "undefined" && ++iframeLocks === 1 && !iframeStyle) {
    iframeStyle = document.createElement("style");
    iframeStyle.textContent =
      "iframe { pointer-events: none !important; } body { user-select: none !important; -webkit-user-select: none !important; }";
    document.head.appendChild(iframeStyle);
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    releaseBrowser();
    if (typeof document !== "undefined" && iframeLocks > 0 && --iframeLocks === 0) {
      iframeStyle?.remove();
      iframeStyle = null;
    }
    if (dragEndReason === "drop") {
      suppressTrailingClick(false);
    } else if (dragEndReason === "escape") {
      suppressTrailingClick(true);
    }
  };
}

const toSample = (e: PointerEvent): WebPointerSample => ({
  pointerId: e.pointerId,
  pointerType: e.pointerType || "mouse",
  button: e.button,
  clientX: e.clientX,
  clientY: e.clientY,
});
const isEl = (v: unknown): v is HTMLElement =>
  typeof HTMLElement !== "undefined" && v instanceof HTMLElement;

export function PointerDriverHost(props: PointerDriverHostProps): ReactElement {
  const { source, style, testID, session, children } = props;
  const ref = useRef<View>(null);
  const detachRef = useRef<(() => void) | null>(null);
  const [ctrl] = useState(() => {
    const c = createWebPointerController(
      session,
      {
        capturePointer: (pid) => {
          const el = ref.current;
          if (!isEl(el) || typeof el.setPointerCapture !== "function") return () => {};
          try {
            el.setPointerCapture(pid);
          } catch (err) {
            if (!(err instanceof DOMException)) throw err;
            return () => {};
          }
          return () => void (el.hasPointerCapture?.(pid) && el.releasePointerCapture(pid));
        },
        suspendSurfaces: suspendWebSurfaces,
        bindTracking: (tracking) => {
          detachRef.current?.();
          detachRef.current = null;
          if (!tracking || typeof window === "undefined") return;
          const el = ref.current;
          const onCancel = (e: Event) =>
            e instanceof PointerEvent && c.onPointerCancel(e.pointerId);
          const pairs: Array<[EventTarget, string, EventListener]> = [
            [
              window,
              "pointermove",
              (e) => e instanceof PointerEvent && c.onPointerMove(toSample(e)),
            ],
            [
              window,
              "pointerup",
              (e) => {
                if (!(e instanceof PointerEvent)) return;
                dragEndReason = "drop";
                try {
                  c.onPointerUp(toSample(e));
                } finally {
                  dragEndReason = "cancel";
                }
              },
            ],
            [window, "pointercancel", onCancel],
            [
              window,
              "keydown",
              (e) => {
                if (!(e instanceof KeyboardEvent)) return;
                dragEndReason = "escape";
                try {
                  if (c.onKeyDown(e.key)) e.preventDefault();
                } finally {
                  dragEndReason = "cancel";
                }
              },
            ],
            [window, "blur", c.onBlur],
          ];
          if (isEl(el)) pairs.push([el, "lostpointercapture", onCancel]);
          for (const [t, k, fn] of pairs) t.addEventListener(k, fn);
          detachRef.current = () => pairs.forEach(([t, k, fn]) => t.removeEventListener(k, fn));
        },
      },
      source,
    );
    return c;
  });

  useLayoutEffect(() => ctrl.updateConfig(source), [ctrl, source]);
  useEffect(() => {
    const el = ref.current;
    const onDown = (e: PointerEvent) => ctrl.onPointerDown(toSample(e), false);
    if (isEl(el)) el.addEventListener("pointerdown", onDown);
    return () => {
      if (isEl(el)) el.removeEventListener("pointerdown", onDown);
      ctrl.dispose();
    };
  }, [ctrl]);

  return (
    <WebHandleContext.Provider value={ctrl}>
      <View ref={ref} collapsable={false} style={style} testID={testID}>
        {children}
      </View>
    </WebHandleContext.Provider>
  );
}

export function PointerDragHandle(props: DragHandleProps): ReactElement {
  const ctrl = useContext(WebHandleContext);
  const ref = useRef<View>(null);
  useEffect(() => {
    const el = ref.current;
    if (!ctrl || !isEl(el)) return undefined;
    const onDown = (e: PointerEvent) => (
      e.stopPropagation(), ctrl.onPointerDown(toSample(e), true)
    );
    el.addEventListener("pointerdown", onDown);
    return () => el.removeEventListener("pointerdown", onDown);
  }, [ctrl]);
  return (
    <View
      ref={ref}
      accessible
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      collapsable={false}
      style={props.style}
      testID={props.testID}
    >
      {props.children}
    </View>
  );
}

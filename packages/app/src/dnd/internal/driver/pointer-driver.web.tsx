import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from "react";
import { View } from "react-native";
import { suspendBrowserSurfacePointerEvents } from "@/desktop/browser/resident-webviews";
import type { DragHandleProps } from "../../types";
import { SortableKeyboardHandleContext, type SortableKeyboardBinding } from "../keyboard-reorder";
import {
  createWebPointerController,
  type PointerDriverHostProps,
  type WebPointerController,
  type WebPointerSample,
} from "./controllers";

const WebHandleContext = createContext<WebPointerController | null>(null);
const SELECTED_STATE = { selected: true } as const;
let iframeLocks = 0;
let iframeStyle: HTMLStyleElement | null = null;

function suspendWebSurfaces(): () => void {
  const releaseBrowser = suspendBrowserSurfacePointerEvents();
  if (typeof document !== "undefined" && ++iframeLocks === 1 && !iframeStyle) {
    iframeStyle = document.createElement("style");
    iframeStyle.textContent = "iframe { pointer-events: none !important; }";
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

function useSortableKeyboardDom(
  ref: RefObject<View | null>,
  kb: SortableKeyboardBinding | null,
  enabled: boolean,
) {
  const kbRef = useRef(kb);
  kbRef.current = kb;
  const focusable = Boolean(enabled && kb && !kb.disabled);
  useLayoutEffect(() => {
    if (!focusable || !kb?.shouldRestoreFocus) return;
    const el = ref.current;
    if (isEl(el)) {
      el.focus();
      kb.onFocusRestored();
    }
  }, [focusable, kb, ref]);
  useEffect(() => {
    const el = ref.current;
    if (!enabled || !isEl(el)) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      const cur = kbRef.current;
      if (cur && !cur.disabled && cur.onKeyDown(e.key)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    const onBlur = () => kbRef.current?.onBlur();
    el.addEventListener("keydown", onKeyDown);
    el.addEventListener("blur", onBlur);
    return () => {
      el.removeEventListener("keydown", onKeyDown);
      el.removeEventListener("blur", onBlur);
    };
  }, [enabled, ref]);
  return {
    tabIndex: focusable ? (0 as const) : undefined,
    accessibilityState: focusable && kb?.active ? SELECTED_STATE : undefined,
  };
}

export function PointerDriverHost(props: PointerDriverHostProps): ReactElement {
  const { source, style, testID, session, children } = props;
  const kb = useContext(SortableKeyboardHandleContext);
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
            [window, "pointerup", (e) => e instanceof PointerEvent && c.onPointerUp(toSample(e))],
            [window, "pointercancel", onCancel],
            [
              window,
              "keydown",
              (e) => e instanceof KeyboardEvent && c.onKeyDown(e.key) && e.preventDefault(),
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
  const kbProps = useSortableKeyboardDom(ref, kb, !source.handleOnly);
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
      <View ref={ref} collapsable={false} {...kbProps} style={style} testID={testID}>
        {children}
      </View>
    </WebHandleContext.Provider>
  );
}

export function PointerDragHandle(props: DragHandleProps): ReactElement {
  const ctrl = useContext(WebHandleContext);
  const kb = useContext(SortableKeyboardHandleContext);
  const ref = useRef<View>(null);
  const kbProps = useSortableKeyboardDom(ref, kb, true);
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
      {...kbProps}
      style={props.style}
      testID={props.testID}
    >
      {props.children}
    </View>
  );
}

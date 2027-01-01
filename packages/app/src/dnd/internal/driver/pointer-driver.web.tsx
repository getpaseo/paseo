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
  type RefObject,
} from "react";
import { View, type ViewStyle } from "react-native";
import { suspendBrowserSurfacePointerEvents } from "@/desktop/browser/resident-webviews";
import { useDragEscapeOverlay } from "../escape-overlay";
import {
  createWebPointerController,
  type DragHandleKeyboardBinding,
  type PointerDragGroupProps,
  type PointerDragHandleProps,
  type PointerDriverHostProps,
  type WebPointerController,
  type WebPointerSample,
} from "./controllers";

export type { PointerDragGroupProps } from "./controllers";

export const REQUIRES_TRANSFORM_HOST_EPOCH_RESET: boolean = false;

export function PointerDragGroup({ children }: PointerDragGroupProps): ReactNode {
  return children;
}

interface WebHandleContextValue {
  ctrl: WebPointerController;
  isDragging: boolean;
}

const WebHandleContext = createContext<WebHandleContextValue | null>(null);
// React Native's style types omit web-only cursor/touchAction; react-native-web passes them through.
const WEB_HANDLE_STYLE = { cursor: "grab", touchAction: "none" } as unknown as ViewStyle;
let iframeLocks = 0;
let iframeStyle: HTMLStyleElement | null = null;
let dragEndReason: "drop" | "cancel" | "escape" = "cancel";

function preventTouchScroll(event: TouchEvent): void {
  if (event.cancelable) event.preventDefault();
}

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
    if (typeof window !== "undefined") {
      window.addEventListener("touchmove", preventTouchScroll, { passive: false });
    }
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    releaseBrowser();
    if (typeof document !== "undefined" && iframeLocks > 0 && --iframeLocks === 0) {
      iframeStyle?.remove();
      iframeStyle = null;
      if (typeof window !== "undefined") {
        window.removeEventListener("touchmove", preventTouchScroll);
      }
    }
    if (dragEndReason === "drop") {
      suppressTrailingClick(false);
    } else if (dragEndReason === "escape") {
      suppressTrailingClick(true);
    }
  };
}

function preventBrowserMenu(event: Event): void {
  event.preventDefault();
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

const TEXT_INPUT_DESCENDANT_SELECTOR =
  "input, textarea, select, [contenteditable='true'], [contenteditable='']";

const INTERACTIVE_DESCENDANT_SELECTOR = `${TEXT_INPUT_DESCENDANT_SELECTOR}, button`;
const DRAG_IGNORED_DESCENDANT_SELECTOR = "[data-dnd-ignore='true']";

function matchesDescendantSelector(
  hostEl: Element,
  target: EventTarget | null,
  selector: string,
): boolean {
  if (!(target instanceof HTMLElement) || target === hostEl) return false;
  const match = target.closest(selector);
  return Boolean(match && match !== hostEl);
}

function isDragIgnoredDescendant(hostEl: Element, target: EventTarget | null): boolean {
  return matchesDescendantSelector(hostEl, target, DRAG_IGNORED_DESCENDANT_SELECTOR);
}

function isHostKeyboardIgnoredDescendant(hostEl: Element, target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement) || target === hostEl) return false;
  if (target.isContentEditable) return true;
  return (
    matchesDescendantSelector(hostEl, target, TEXT_INPUT_DESCENDANT_SELECTOR) ||
    isDragIgnoredDescendant(hostEl, target)
  );
}

export function isInteractiveHandleDescendant(
  handleEl: Element,
  target: EventTarget | null,
): boolean {
  if (!(target instanceof HTMLElement) || target === handleEl) return false;
  if (target.isContentEditable) return true;
  return (
    matchesDescendantSelector(handleEl, target, INTERACTIVE_DESCENDANT_SELECTOR) ||
    isDragIgnoredDescendant(handleEl, target)
  );
}

function isButtonDescendant(hostEl: Element, target: EventTarget | null): boolean {
  return matchesDescendantSelector(hostEl, target, "button");
}

function useWebKeyboardBinding(
  ref: RefObject<View | null>,
  keyboard: DragHandleKeyboardBinding | null | undefined,
  options: {
    ignoreTarget: (hostEl: Element, target: EventTarget | null) => boolean;
    liftButtonOnEnter: boolean;
    blurMode: "blur" | "focusout";
  },
): void {
  const { ignoreTarget, liftButtonOnEnter, blurMode } = options;
  const keyboardRef = useRef(keyboard ?? null);
  useLayoutEffect(() => {
    keyboardRef.current = keyboard ?? null;
  }, [keyboard]);

  useEffect(() => {
    const el = ref.current;
    if (!isEl(el)) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      const kb = keyboardRef.current;
      if (!kb || ignoreTarget(el, e.target)) return;
      // On non-handle rows (such as a tab chip button), Enter activates the button until lifted;
      // Space lifts the item, and once lifted Enter or Space commits the drop.
      if (
        !liftButtonOnEnter &&
        e.key === "Enter" &&
        !kb.isLifted?.() &&
        isButtonDescendant(el, e.target)
      ) {
        return;
      }
      const handled = kb.onKeyDown({
        key: e.key,
        preventDefault: () => e.preventDefault(),
      });
      if (handled) {
        e.stopPropagation();
      }
    };
    const onBlur = (e: Event) => {
      if (
        blurMode === "focusout" &&
        e instanceof FocusEvent &&
        e.relatedTarget instanceof Node &&
        el.contains(e.relatedTarget)
      ) {
        return;
      }
      keyboardRef.current?.onBlur?.();
    };
    el.addEventListener("keydown", onKeyDown);
    el.addEventListener(blurMode, onBlur);
    return () => {
      el.removeEventListener("keydown", onKeyDown);
      el.removeEventListener(blurMode, onBlur);
    };
  }, [blurMode, ignoreTarget, liftButtonOnEnter, ref]);
}

function cancelPointerKeyDown(ctrl: WebPointerController, key: string): boolean {
  dragEndReason = "escape";
  try {
    return ctrl.onKeyDown(key);
  } finally {
    dragEndReason = "cancel";
  }
}

export function PointerDriverHost(props: PointerDriverHostProps): ReactElement {
  const {
    source,
    keyboard,
    isDragging,
    preserveActiveOnUnmount = false,
    style,
    testID,
    session,
    children,
  } = props;
  const ref = useRef<View>(null);
  const detachRef = useRef<(() => void) | null>(null);
  const touchClaimedRef = useRef(false);
  const preserveActiveRef = useRef(preserveActiveOnUnmount);
  useLayoutEffect(() => {
    preserveActiveRef.current = preserveActiveOnUnmount;
  }, [preserveActiveOnUnmount]);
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
        claimTouch: () => {
          touchClaimedRef.current = true;
          window.addEventListener("contextmenu", preventBrowserMenu);
          return () => {
            touchClaimedRef.current = false;
            window.removeEventListener("contextmenu", preventBrowserMenu);
          };
        },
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
                if (cancelPointerKeyDown(c, e.key)) e.preventDefault();
              },
            ],
            [window, "blur", c.onBlur],
          ];
          if (isEl(el)) {
            pairs.push([
              el,
              "lostpointercapture",
              (e) => {
                // lostpointercapture bubbles: taking capture from a child (e.g. an ancestor
                // GestureDetector's PointerEventManager capturing event.target on pointerdown)
                // fires lostpointercapture on that child, which must not cancel our capture.
                // When a virtualized source row unmounts while active, removing the element from
                // the DOM also releases element capture while window listeners keep tracking.
                if (e.target === el && !(preserveActiveRef.current && !el.isConnected)) {
                  onCancel(e);
                }
              },
            ]);
          }
          for (const [t, k, fn] of pairs) t.addEventListener(k, fn);
          detachRef.current = () => pairs.forEach(([t, k, fn]) => t.removeEventListener(k, fn));
        },
      },
      source,
    );
    return c;
  });

  useLayoutEffect(() => ctrl.updateConfig(source), [ctrl, source]);
  useWebKeyboardBinding(ref, keyboard, {
    ignoreTarget: isHostKeyboardIgnoredDescendant,
    liftButtonOnEnter: false,
    blurMode: "focusout",
  });
  useEffect(() => {
    const el = ref.current;
    const onDown = (e: PointerEvent) => {
      if (isEl(el) && isDragIgnoredDescendant(el, e.target)) return;
      ctrl.onPointerDown(toSample(e), false);
    };
    if (isEl(el)) {
      el.addEventListener("pointerdown", onDown);
    }
    return () => {
      if (isEl(el)) {
        el.removeEventListener("pointerdown", onDown);
      }
      ctrl.dispose({ preserveActive: preserveActiveRef.current });
    };
  }, [ctrl]);

  const cancelPointerOnEscape = useCallback(() => cancelPointerKeyDown(ctrl, "Escape"), [ctrl]);
  useDragEscapeOverlay({
    name: "paseo.dnd-pointer-drag",
    active: isDragging,
    onEscape: cancelPointerOnEscape,
  });

  useEffect(() => {
    const el = ref.current;
    if (!isEl(el) || source.handleOnly) return undefined;
    // Chrome on Android decides when a finger lands whether the page may stop it from scrolling,
    // so this listener is there before any hold. Adding it once the item is held is too late.
    const onTouchMove = (e: TouchEvent) => {
      if (touchClaimedRef.current) preventTouchScroll(e);
    };
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    return () => el.removeEventListener("touchmove", onTouchMove);
  }, [source.handleOnly]);

  const handleContextValue = useMemo<WebHandleContextValue>(
    () => ({ ctrl, isDragging }),
    [ctrl, isDragging],
  );

  return (
    <WebHandleContext.Provider value={handleContextValue}>
      <View ref={ref} collapsable={false} style={style} testID={testID}>
        {children}
      </View>
    </WebHandleContext.Provider>
  );
}

export function PointerDragHandle(props: PointerDragHandleProps): ReactElement {
  const handleCtx = useContext(WebHandleContext);
  const ctrl = handleCtx?.ctrl ?? null;
  const isContainer = props.variant === "container";
  const disabled = Boolean(props.disabled);
  const isPressed = Boolean(handleCtx?.isDragging || props.keyboard?.isActive);
  const ref = useRef<View>(null);

  useWebKeyboardBinding(ref, disabled ? null : props.keyboard, {
    ignoreTarget: isContainer ? isHostKeyboardIgnoredDescendant : isInteractiveHandleDescendant,
    liftButtonOnEnter: !isContainer,
    blurMode: isContainer ? "focusout" : "blur",
  });

  useEffect(() => {
    const el = ref.current;
    if (!isEl(el) || disabled) return undefined;
    const onDown = (e: PointerEvent) => {
      if (!ctrl || isDragIgnoredDescendant(el, e.target)) return;
      e.stopPropagation();
      ctrl.onPointerDown(toSample(e), true);
    };
    el.addEventListener("pointerdown", onDown);
    return () => {
      el.removeEventListener("pointerdown", onDown);
    };
  }, [ctrl, disabled]);

  const handleStyle = useMemo(
    () => (isContainer ? props.style : [WEB_HANDLE_STYLE, props.style]),
    [isContainer, props.style],
  );
  if (isContainer) {
    return (
      <View ref={ref} collapsable={false} style={handleStyle} testID={props.testID}>
        {props.children}
      </View>
    );
  }

  const tabIndex = !disabled && props.keyboard?.focusable ? 0 : undefined;
  return (
    <View
      ref={ref}
      accessible
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      aria-pressed={isPressed ? true : undefined}
      collapsable={false}
      tabIndex={tabIndex}
      style={handleStyle}
      testID={props.testID}
    >
      {props.children}
    </View>
  );
}

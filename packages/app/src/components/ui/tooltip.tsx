import { Modal } from "@/components/ui/modal";
import {
  Children,
  cloneElement,
  createContext,
  Fragment,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Portal } from "@gorhom/portal";
import {
  Dimensions,
  Platform,
  Pressable,
  View,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { FadeIn, FadeOut } from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { FloatingSurface } from "@/components/ui/floating";
import { useRetainedPanelActive } from "@/components/retained-panel";
import {
  measureFloatingPanelPortalHost,
  useFloatingPanelPortalHostName,
} from "@/components/ui/floating-panel-portal";
import { isWeb } from "@/constants/platform";
import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { getOverlayRoot, OVERLAY_Z } from "@/lib/overlay-root";
import { holdSurfaceEdge, surfaceFrameStyles, type SurfacePosition } from "./anchor";
import { containsKeyboardFocus, useAnchorMoveDismiss } from "./anchor-move-listener";
import { shouldOpenTooltipOnFocus } from "./tooltip-focus";

type Side = "top" | "bottom" | "left" | "right";
type Align = "start" | "center" | "end";

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

type TooltipTriggerElement = View | HTMLElement;

interface TooltipContextValue {
  open: boolean;
  setOpen: (open: boolean) => void;
  triggerRef: React.RefObject<TooltipTriggerElement | null>;
  triggerRect: Rect | null;
  anchorRect: Rect | null;
  measureTrigger: () => void;
  enabled: boolean;
  openOnPress: boolean;
  /** A mouse-like pointer drives the UI, so entering and leaving the trigger opens and closes it. */
  opensOnHover: boolean;
  delayDuration: number;
}

const TooltipContext = createContext<TooltipContextValue | null>(null);

function useTooltipContext(componentName: string): TooltipContextValue {
  const ctx = useContext(TooltipContext);
  if (!ctx) {
    throw new Error(`${componentName} must be used within <Tooltip />`);
  }
  return ctx;
}

function isCallable(fn: unknown): fn is (...args: unknown[]) => void {
  return typeof fn === "function";
}

function composeEventHandlers<E>(
  original: unknown,
  injected: (event: E) => void,
): (event: E) => void {
  return (event: E) => {
    if (isCallable(original)) {
      original(event);
    }
    injected(event);
  };
}

function useControllableOpenState({
  open,
  defaultOpen,
  onOpenChange,
}: {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}): [boolean, (next: boolean) => void] {
  const [internalOpen, setInternalOpen] = useState(Boolean(defaultOpen));
  const isControlled = typeof open === "boolean";
  const value = isControlled ? open : internalOpen;
  const setValue = useCallback(
    (next: boolean) => {
      if (!isControlled) setInternalOpen(next);
      onOpenChange?.(next);
    },
    [isControlled, onOpenChange],
  );
  return [value, setValue];
}

function measureNativeTrigger(element: TooltipTriggerElement): Promise<Rect> {
  if ("measureInWindow" in element) {
    return new Promise((resolve) => {
      element.measureInWindow((x, y, width, height) => {
        resolve({ x, y, width, height });
      });
    });
  }
  throw new Error("A DOM tooltip trigger requires the web platform");
}

function resolveActualSide(args: {
  triggerRect: Rect;
  contentSize: { width: number; height: number };
  displayArea: Rect;
  side: Side;
}): Side {
  const { triggerRect, contentSize, displayArea, side } = args;
  const spaceTop = triggerRect.y - displayArea.y;
  const spaceBottom = displayArea.y + displayArea.height - (triggerRect.y + triggerRect.height);
  const spaceLeft = triggerRect.x - displayArea.x;
  const spaceRight = displayArea.x + displayArea.width - (triggerRect.x + triggerRect.width);

  if (side === "bottom" && spaceBottom < contentSize.height && spaceTop > spaceBottom) return "top";
  if (side === "top" && spaceTop < contentSize.height && spaceBottom > spaceTop) return "bottom";
  if (side === "left" && spaceLeft < contentSize.width && spaceRight > spaceLeft) return "right";
  if (side === "right" && spaceRight < contentSize.width && spaceLeft > spaceRight) return "left";
  return side;
}

function resolveAlignedCoordinate(args: {
  align: Align;
  start: number;
  size: number;
  contentSize: number;
}): number {
  const { align, start, size, contentSize } = args;
  if (align === "start") return start;
  if (align === "end") return start + size - contentSize;
  return start + (size - contentSize) / 2;
}

function computePosition({
  triggerRect,
  contentSize,
  displayArea,
  side,
  align,
  offset,
}: {
  triggerRect: Rect;
  contentSize: { width: number; height: number };
  displayArea: Rect;
  side: Side;
  align: Align;
  offset: number;
}): { x: number; y: number; actualSide: Side } {
  const { width: contentWidth, height: contentHeight } = contentSize;
  const actualSide = resolveActualSide({ triggerRect, contentSize, displayArea, side });

  let x = 0;
  let y = 0;

  if (actualSide === "bottom") {
    y = triggerRect.y + triggerRect.height + offset;
    x = resolveAlignedCoordinate({
      align,
      start: triggerRect.x,
      size: triggerRect.width,
      contentSize: contentWidth,
    });
  } else if (actualSide === "top") {
    y = triggerRect.y - contentHeight - offset;
    x = resolveAlignedCoordinate({
      align,
      start: triggerRect.x,
      size: triggerRect.width,
      contentSize: contentWidth,
    });
  } else if (actualSide === "left") {
    x = triggerRect.x - contentWidth - offset;
    y = resolveAlignedCoordinate({
      align,
      start: triggerRect.y,
      size: triggerRect.height,
      contentSize: contentHeight,
    });
  } else {
    x = triggerRect.x + triggerRect.width + offset;
    y = resolveAlignedCoordinate({
      align,
      start: triggerRect.y,
      size: triggerRect.height,
      contentSize: contentHeight,
    });
  }

  const padding = 8;
  x = Math.max(padding, Math.min(displayArea.width - contentWidth - padding, x));
  y = Math.max(
    displayArea.y + padding,
    Math.min(displayArea.y + displayArea.height - contentHeight - padding, y),
  );

  return { x, y, actualSide };
}

export type TooltipProps = PropsWithChildren<{
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  delayDuration?: number;
  enabledOnDesktop?: boolean;
  enabledOnMobile?: boolean;
  /** Explicit window-coordinate anchor rect for surfaces without a React trigger element. */
  anchorRect?: Rect | null;
}>;

type TooltipTriggerProps = PressableProps & {
  asChild?: boolean;
  triggerRefProp?: string;
};

interface TooltipTriggerEventProps {
  onHoverIn?: PressableProps["onHoverIn"];
  onHoverOut?: PressableProps["onHoverOut"];
  onFocus?: PressableProps["onFocus"];
  onBlur?: PressableProps["onBlur"];
  onPress?: PressableProps["onPress"];
}

function buildTooltipTriggerEventProps(events: TooltipTriggerEventProps): Record<string, unknown> {
  const { onHoverIn, onHoverOut, ...rest } = events;
  const result: Record<string, unknown> = {};
  for (const [key, handler] of Object.entries(rest)) {
    if (handler) result[key] = handler;
  }
  // View and Text ignore Pressable's onHoverIn/onHoverOut, and desktop Pressable
  // fires both onPointerEnter/Leave and onHoverIn/Out for the same hover.
  const webNeedsMouseFallback =
    isWeb && typeof window !== "undefined" && !("PointerEvent" in window);
  if (onHoverIn) {
    result.onPointerEnter = onHoverIn;
    if (webNeedsMouseFallback) result.onMouseEnter = onHoverIn;
  }
  if (onHoverOut) {
    result.onPointerLeave = onHoverOut;
    if (webNeedsMouseFallback) result.onMouseLeave = onHoverOut;
  }
  return result;
}

function composeTriggerRef(
  existingRefProp: unknown,
  onTriggerRef: (node: TooltipTriggerElement | null) => void,
) {
  return (node: TooltipTriggerElement) => {
    if (isCallable(existingRefProp)) {
      existingRefProp(node);
    } else if (existingRefProp && typeof existingRefProp === "object") {
      Object.assign(existingRefProp, { current: node });
    }
    onTriggerRef(node);
  };
}

function renderTooltipTriggerElement({
  children,
  asChild = false,
  triggerRefProp = "ref",
  onTriggerRef,
  disabled,
  onHoverIn,
  onHoverOut,
  onFocus,
  onBlur,
  onPress,
  restProps,
}: TooltipTriggerEventProps & {
  children: TooltipTriggerProps["children"];
  asChild?: boolean;
  triggerRefProp?: string;
  onTriggerRef?: (node: TooltipTriggerElement | null) => void;
  disabled?: PressableProps["disabled"];
  restProps: Omit<
    PressableProps,
    "children" | "disabled" | "onHoverIn" | "onHoverOut" | "onFocus" | "onBlur" | "onPress"
  >;
}): ReactElement {
  const eventProps = buildTooltipTriggerEventProps({
    onHoverIn,
    onHoverOut,
    onFocus,
    onBlur,
    onPress,
  });
  const triggerProps = {
    ...restProps,
    ...(disabled !== undefined ? { disabled } : null),
    ...eventProps,
  };

  if (!asChild) {
    return (
      <Pressable {...triggerProps} ref={onTriggerRef} collapsable={false}>
        {children}
      </Pressable>
    );
  }

  const child = Children.only(children);
  if (!isValidElement(child)) {
    throw new Error("TooltipTrigger with asChild expects a single React element child");
  }
  if (Object.keys(triggerProps).length === 0 && !onTriggerRef) {
    return child;
  }

  const rawProps: unknown = child.props;
  if (typeof rawProps !== "object" || rawProps === null) {
    throw new Error("TooltipTrigger asChild child must have props object");
  }
  const mergedProps: Record<string, unknown> = {
    ...Object.assign({}, rawProps),
    ...restProps,
    disabled: Boolean(Reflect.get(rawProps, "disabled")) || Boolean(disabled),
  };
  for (const [key, handler] of Object.entries(eventProps)) {
    if (isCallable(handler)) {
      mergedProps[key] = composeEventHandlers(Reflect.get(rawProps, key), handler);
    }
  }
  if (onTriggerRef) {
    mergedProps[triggerRefProp] = composeTriggerRef(
      Reflect.get(rawProps, triggerRefProp),
      onTriggerRef,
    );
  }
  return cloneElement(child, mergedProps);
}

function unwrapDisabledTooltipTrigger(element: ReactElement<TooltipTriggerProps>): ReactNode {
  const {
    children,
    asChild = false,
    triggerRefProp,
    onHoverIn,
    onHoverOut,
    onFocus,
    onBlur,
    onPress,
    disabled,
    ...restProps
  } = element.props;
  return renderTooltipTriggerElement({
    children,
    asChild,
    triggerRefProp,
    disabled,
    onHoverIn,
    onHoverOut,
    onFocus,
    onBlur,
    onPress,
    restProps,
  });
}

const NOOP = () => {};

function subscribeWindowHide(onHide: () => void): () => void {
  if (!isWeb || typeof window === "undefined" || typeof document === "undefined") {
    return NOOP;
  }
  const handleVisibilityChange = () => {
    if (document.hidden) onHide();
  };
  window.addEventListener("blur", onHide);
  document.addEventListener("visibilitychange", handleVisibilityChange);
  return () => {
    window.removeEventListener("blur", onHide);
    document.removeEventListener("visibilitychange", handleVisibilityChange);
  };
}
const DISABLED_TOOLTIP_CONTEXT: TooltipContextValue = {
  open: false,
  setOpen: NOOP,
  triggerRef: { current: null },
  triggerRect: null,
  anchorRect: null,
  measureTrigger: NOOP,
  enabled: false,
  openOnPress: true,
  opensOnHover: false,
  delayDuration: 0,
};

function collectDisabledTooltipNodes(children: ReactNode, output: ReactNode[]): boolean {
  let hasOpaqueChild = false;
  Children.forEach(children, (child) => {
    if (child === null || child === undefined || typeof child === "boolean") {
      return;
    }
    if (isValidElement(child)) {
      if (child.type === TooltipContent) {
        return;
      }
      if (child.type === TooltipTrigger) {
        output.push(unwrapDisabledTooltipTrigger(child as ReactElement<TooltipTriggerProps>));
        return;
      }
      if (child.type === Fragment) {
        if (
          collectDisabledTooltipNodes((child.props as { children?: ReactNode }).children, output)
        ) {
          hasOpaqueChild = true;
        }
        return;
      }
      hasOpaqueChild = true;
    }
    output.push(child);
  });
  return hasOpaqueChild;
}

function unwrapDisabledTooltipChildren(children: ReactNode): ReactNode {
  const nodes: ReactNode[] = [];
  const hasOpaqueChild = collectDisabledTooltipNodes(children, nodes);
  if (nodes.length === 0) return null;
  const content = nodes.length === 1 ? nodes[0] : nodes;
  if (!hasOpaqueChild) {
    return content;
  }
  return (
    <TooltipContext.Provider value={DISABLED_TOOLTIP_CONTEXT}>{content}</TooltipContext.Provider>
  );
}

export function Tooltip(props: TooltipProps): ReactNode {
  // Where nothing hovers, a press opens the tooltip instead.
  const opensOnPress = useRevealsWithoutHover();
  // A touch fires compatibility mouse events around its tap, which would close the tooltip the tap
  // just opened.
  const { finePointer: opensOnHover } = usePointerCapabilities();
  const enabledOnMobile = props.enabledOnMobile ?? false;
  const needsEnabled = opensOnHover || enabledOnMobile;

  // Short-circuit disabled tooltips when the pointer cannot hover (touch/native), and latch once
  // EnabledTooltip has mounted so resizing across 600pt or switching fine -> coarse never unmounts
  // the trigger (preserving focus, DOM node identity, and closing any open tooltip).
  const [keepEnabledMounted, setKeepEnabledMounted] = useState(needsEnabled);
  if (needsEnabled && !keepEnabledMounted) {
    setKeepEnabledMounted(true);
  }

  if (!keepEnabledMounted) {
    return unwrapDisabledTooltipChildren(props.children);
  }

  return <EnabledTooltip {...props} opensOnPress={opensOnPress} opensOnHover={opensOnHover} />;
}

function EnabledTooltip({
  open,
  defaultOpen,
  onOpenChange,
  delayDuration = 0,
  enabledOnDesktop = true,
  enabledOnMobile = false,
  anchorRect = null,
  opensOnPress,
  opensOnHover,
  children,
}: TooltipProps & {
  opensOnPress: boolean;
  opensOnHover: boolean;
}): ReactElement {
  const triggerRef = useRef<TooltipTriggerElement>(null);
  const [triggerRect, setTriggerRect] = useState<Rect | null>(null);
  const [isOpen, setIsOpen] = useControllableOpenState({
    open,
    defaultOpen,
    onOpenChange,
  });

  // External anchor rects come from native pointer hover (e.g. Markdown links) and stay
  // enabled even when a desktop window is narrowed into compact layout.
  const enabledForInput = opensOnPress && anchorRect === null ? enabledOnMobile : enabledOnDesktop;
  const panelActive = useRetainedPanelActive({ subscribe: enabledForInput });
  const enabled = enabledForInput && panelActive;

  // Close when disabled (including when a retained panel goes inactive) so the portal unmounts
  // immediately and does not reappear when the tooltip is re-enabled.
  useEffect(() => {
    if (!enabled && isOpen) setIsOpen(false);
  }, [enabled, isOpen, setIsOpen]);

  const measureTrigger = useCallback(() => {
    const element = triggerRef.current;
    if (!(element instanceof HTMLElement)) return;
    const { x, y, width, height } = element.getBoundingClientRect();
    setTriggerRect({ x, y, width, height });
  }, []);

  useEffect(() => {
    if (!isOpen || !enabled) {
      setTriggerRect(null);
    }
  }, [enabled, isOpen]);

  const dismissTooltip = useCallback(() => setIsOpen(false), [setIsOpen]);
  useAnchorMoveDismiss({
    enabled: isOpen && enabled,
    triggerRef,
    onDismiss: dismissTooltip,
    onFocusedScroll: measureTrigger,
    dismissOnAnyScroll: opensOnPress,
    dismissOnResize: true,
  });

  // Switching apps or tabs does not fire pointerleave on the hovered trigger.
  useEffect(() => {
    if (!isOpen || !enabled) return;
    return subscribeWindowHide(dismissTooltip);
  }, [dismissTooltip, enabled, isOpen]);

  const value = useMemo<TooltipContextValue>(
    () => ({
      open: isOpen,
      setOpen: setIsOpen,
      triggerRef,
      triggerRect,
      anchorRect,
      measureTrigger,
      enabled,
      openOnPress: opensOnPress,
      opensOnHover,
      delayDuration,
    }),
    [
      isOpen,
      setIsOpen,
      triggerRect,
      anchorRect,
      measureTrigger,
      enabled,
      opensOnPress,
      opensOnHover,
      delayDuration,
    ],
  );

  return <TooltipContext.Provider value={value}>{children}</TooltipContext.Provider>;
}

export function TooltipTrigger({
  children,
  disabled,
  onHoverIn,
  onHoverOut,
  onFocus,
  onBlur,
  onPress,
  asChild = false,
  triggerRefProp = "ref",
  ...props
}: PressableProps & {
  asChild?: boolean;
  triggerRefProp?: string;
}): ReactElement {
  const ctx = useTooltipContext("TooltipTrigger");
  const setTriggerRef = useCallback(
    (node: TooltipTriggerElement | null) => {
      ctx.triggerRef.current = node;
    },
    [ctx.triggerRef],
  );
  const { open: ctxOpen, setOpen: ctxSetOpen } = ctx;
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearPendingTimerListenersRef = useRef<(() => void) | null>(null);
  const openedByKeyboardFocusRef = useRef(false);

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    clearPendingTimerListenersRef.current?.();
    clearPendingTimerListenersRef.current = null;
  }, []);

  const scheduleOpen = useCallback(() => {
    if (!ctx.enabled || disabled) return;
    clearOpenTimer();
    if (ctx.delayDuration <= 0) {
      ctx.setOpen(true);
      return;
    }
    clearPendingTimerListenersRef.current = subscribeWindowHide(clearOpenTimer);
    openTimerRef.current = setTimeout(() => {
      clearOpenTimer();
      ctx.setOpen(true);
    }, ctx.delayDuration);
  }, [clearOpenTimer, ctx, disabled]);

  const close = useCallback(() => {
    clearOpenTimer();
    ctx.setOpen(false);
  }, [clearOpenTimer, ctx]);

  useEffect(() => {
    return () => {
      clearOpenTimer();
    };
  }, [clearOpenTimer]);

  useEffect(() => {
    if (!ctx.enabled) clearOpenTimer();
  }, [ctx.enabled, clearOpenTimer]);

  useEffect(() => {
    if (!disabled) return;
    clearOpenTimer();
    if (ctxOpen) ctxSetOpen(false);
  }, [clearOpenTimer, ctxOpen, ctxSetOpen, disabled]);

  useEffect(() => {
    if (!ctx.open) {
      openedByKeyboardFocusRef.current = false;
    }
  }, [ctx.open]);

  const handleHoverIn = useCallback(
    (e?: unknown) => {
      if (isCallable(onHoverIn)) onHoverIn(e);
      if (ctx.opensOnHover) scheduleOpen();
    },
    [ctx.opensOnHover, onHoverIn, scheduleOpen],
  );

  const handleHoverOut = useCallback(
    (e?: unknown) => {
      if (isCallable(onHoverOut)) onHoverOut(e);
      if (!ctx.opensOnHover) return;
      const element = ctx.triggerRef.current;
      if (isWeb && element instanceof HTMLElement) {
        if (containsKeyboardFocus(element)) {
          clearOpenTimer();
          return;
        }
      } else if (openedByKeyboardFocusRef.current) {
        clearOpenTimer();
        return;
      }
      close();
    },
    [ctx.opensOnHover, ctx.triggerRef, onHoverOut, clearOpenTimer, close],
  );

  const handleFocus = useCallback(
    (e: unknown) => {
      if (isCallable(onFocus)) onFocus(e);
      if (!ctx.enabled || disabled) return;
      if (!shouldOpenTooltipOnFocus(e, ctx.openOnPress)) return;
      openedByKeyboardFocusRef.current = true;
      clearOpenTimer();
      ctx.setOpen(true);
    },
    [clearOpenTimer, ctx, disabled, onFocus],
  );

  const handleBlur = useCallback(
    (e: unknown) => {
      if (isCallable(onBlur)) onBlur(e);
      openedByKeyboardFocusRef.current = false;
      close();
    },
    [close, onBlur],
  );

  const handlePress = useCallback(
    (e: unknown) => {
      if (isCallable(onPress)) onPress(e);
      if (!ctx.enabled || disabled) {
        return;
      }
      if (ctx.openOnPress) {
        clearOpenTimer();
        ctx.setOpen(true);
        return;
      }
      openedByKeyboardFocusRef.current = false;
      close();
    },
    [clearOpenTimer, close, ctx, disabled, onPress],
  );

  return renderTooltipTriggerElement({
    children,
    asChild,
    triggerRefProp,
    onTriggerRef: setTriggerRef,
    disabled,
    onHoverIn: handleHoverIn,
    onHoverOut: handleHoverOut,
    onFocus: handleFocus,
    onBlur: handleBlur,
    onPress: handlePress,
    restProps: props,
  });
}

export function TooltipContent({
  children,
  side = "top",
  align = "center",
  offset = 6,
  style,
  testID,
  maxWidth = 280,
}: PropsWithChildren<{
  side?: Side;
  align?: Align;
  offset?: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  maxWidth?: number;
}>): ReactElement | null {
  const ctx = useTooltipContext("TooltipContent");
  const { measureTrigger } = ctx;
  const portalHostName = useFloatingPanelPortalHostName();
  // A hover tooltip off the web sits in the floating panel portal, which does not steal the
  // pointer the way a Modal's backdrop would. A press-opened tooltip keeps the Modal, whose
  // backdrop dismisses it.
  const externalAnchorRect = ctx.anchorRect;
  const rendersInPortal = !isWeb && (!ctx.openOnPress || externalAnchorRect !== null);
  const [webTriggerVisible, setWebTriggerVisible] = useState(false);
  const [nativeTriggerRect, setNativeTriggerRect] = useState<Rect | null>(null);
  // Window position of the layer the tooltip is placed in.
  const [layerOrigin, setLayerOrigin] = useState({ x: 0, y: 0 });
  const triggerRect = externalAnchorRect ?? (isWeb ? ctx.triggerRect : nativeTriggerRect);
  const [contentSize, setContentSize] = useState<{ width: number; height: number } | null>(null);
  const [position, setPosition] = useState<SurfacePosition | null>(null);

  useEffect(() => {
    if (!isWeb) return;
    if (externalAnchorRect !== null) {
      setWebTriggerVisible(ctx.open && ctx.enabled);
      return;
    }
    const trigger = ctx.triggerRef.current;
    if (!ctx.open || !ctx.enabled || !(trigger instanceof HTMLElement)) {
      setWebTriggerVisible(false);
      return;
    }

    // The portal is outside the scroll pane. Observe the trigger so clipping
    // hides the tooltip without clearing the keyboard focus that opened it.
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry) return;
      if (entry.isIntersecting) measureTrigger();
      setWebTriggerVisible(entry.isIntersecting);
    });
    observer.observe(trigger);
    return () => observer.disconnect();
  }, [ctx.enabled, ctx.open, ctx.triggerRef, externalAnchorRect, measureTrigger]);

  useEffect(() => {
    if (!ctx.open || !ctx.enabled || (externalAnchorRect === null && !ctx.triggerRef.current)) {
      setNativeTriggerRect(null);
      setContentSize(null);
      setPosition(null);
      return;
    }

    if (isWeb) return;

    let cancelled = false;

    const triggerPromise =
      externalAnchorRect !== null
        ? Promise.resolve(externalAnchorRect)
        : measureNativeTrigger(ctx.triggerRef.current!);
    void Promise.all([
      triggerPromise,
      rendersInPortal ? measureFloatingPanelPortalHost(portalHostName) : null,
    ]).then(([rect, layer]) => {
      if (cancelled) return undefined;
      setLayerOrigin(layer ? { x: layer.x, y: layer.y } : { x: 0, y: 0 });
      setNativeTriggerRect(rect);
      return undefined;
    });

    return () => {
      cancelled = true;
    };
  }, [ctx.enabled, ctx.open, ctx.triggerRef, externalAnchorRect, portalHostName, rendersInPortal]);

  useEffect(() => {
    if (!triggerRect || !contentSize) return;
    const { width: screenWidth, height: screenHeight } = Dimensions.get("window");
    const displayArea = { x: 0, y: 0, width: screenWidth, height: screenHeight };
    const result = computePosition({
      triggerRect,
      contentSize,
      displayArea,
      side,
      align,
      offset,
    });
    setPosition(
      holdSurfaceEdge(
        {
          x: result.x - layerOrigin.x,
          y: result.y - layerOrigin.y,
          actualPlacement: result.actualSide,
        },
        contentSize.height,
      ),
    );
  }, [triggerRect, contentSize, side, align, offset, layerOrigin]);

  const handleLayout = useCallback(
    (event: { nativeEvent: { layout: { width: number; height: number } } }) => {
      const { width, height } = event.nativeEvent.layout;
      setContentSize({ width, height });
    },
    [],
  );

  const frame = useMemo(() => surfaceFrameStyles(position), [position]);
  const frameStyle = useMemo(() => [frame.surface, { maxWidth }], [frame.surface, maxWidth]);
  const contentStyle = useMemo(() => [styles.content, style], [style]);

  const handleDismiss = useCallback(() => ctx.setOpen(false), [ctx]);

  // A tooltip opened by a tap has no pointer leaving to close it. A tap elsewhere closes it.
  const closesOnTouchDismiss = isWeb && ctx.openOnPress && ctx.open;
  useEffect(() => {
    if (!closesOnTouchDismiss) return;
    const dismissOutsideTrigger = (event: Event) => {
      const trigger = ctx.triggerRef.current;
      if (trigger instanceof HTMLElement && event.target instanceof Node) {
        if (trigger.contains(event.target)) return;
      }
      handleDismiss();
    };
    window.addEventListener("pointerdown", dismissOutsideTrigger, { capture: true });
    return () => {
      window.removeEventListener("pointerdown", dismissOutsideTrigger, { capture: true });
    };
  }, [closesOnTouchDismiss, ctx.triggerRef, handleDismiss]);

  if (!ctx.open || !ctx.enabled || (isWeb && !webTriggerVisible)) return null;

  const surface = (
    <FloatingSurface
      pointerEvents="none"
      entering={FadeIn.duration(80)}
      exiting={FadeOut.duration(80)}
      collapsable={false}
      role="tooltip"
      testID={testID}
      onLayout={handleLayout}
      style={contentStyle}
      frameStyle={frameStyle}
    >
      {children}
    </FloatingSurface>
  );

  // On web, avoid React Native's <Modal/> implementation (it uses <dialog> and can
  // steal focus / disrupt hover). Rendering via Portal + position:fixed keeps the
  // exact same positioning math as DropdownMenu, without hover feedback loops.
  if (isWeb) {
    return createPortal(
      <View pointerEvents="none" style={styles.portalOverlay}>
        <View pointerEvents="box-none" style={frame.holder}>
          {surface}
        </View>
      </View>,
      getOverlayRoot(),
    );
  }

  if (rendersInPortal) {
    return (
      <Portal hostName={portalHostName}>
        <View pointerEvents="none" style={styles.portalOverlay}>
          <View pointerEvents="box-none" style={frame.holder}>
            {surface}
          </View>
        </View>
      </Portal>
    );
  }

  return (
    <Modal
      visible={ctx.open}
      transparent
      animationType="none"
      statusBarTranslucent={Platform.OS === "android"}
      onRequestClose={handleDismiss}
    >
      <Pressable testID="tooltip-dismiss" style={styles.overlay} onPress={handleDismiss}>
        <View pointerEvents="box-none" style={frame.holder}>
          {surface}
        </View>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create((theme) => ({
  overlay: { flex: 1 },
  portalOverlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: OVERLAY_Z.tooltip,
  },
  content: {
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.xl,
    backgroundColor: theme.colors.popover,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    ...theme.shadow.md,
    zIndex: 1000,
  },
}));

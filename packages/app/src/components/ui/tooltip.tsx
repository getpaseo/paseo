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

// Tooltips should open on hover or keyboard focus, not when focus is restored
// programmatically (e.g. when a Modal closes and returns focus to its opener).
// Track the last input modality on web so TooltipTrigger can ignore focus
// events that weren't keyboard-driven.
let lastInputWasKeyboard = false;
if (isWeb && typeof window !== "undefined") {
  const markKeyboard = () => {
    lastInputWasKeyboard = true;
  };
  const markPointer = () => {
    lastInputWasKeyboard = false;
  };
  window.addEventListener("keydown", markKeyboard, true);
  window.addEventListener("mousedown", markPointer, true);
  window.addEventListener("pointerdown", markPointer, true);
  window.addEventListener("touchstart", markPointer, true);
}

// Off the web the runtime does not say what moved focus. A mouse-driven window (GPUI)
// focuses a button on every click, so focus opens a tooltip only where a press does.
function shouldOpenOnFocus(openOnPress: boolean): boolean {
  return isWeb ? lastInputWasKeyboard : openOnPress;
}

function containsKeyboardFocus(element: HTMLElement): boolean {
  const focused = element.ownerDocument.activeElement;
  return focused !== null && focused.matches(":focus-visible") && element.contains(focused);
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
}>;

type TooltipTriggerProps = PressableProps & {
  asChild?: boolean;
  triggerRefProp?: string;
};

function unwrapDisabledTooltipTrigger(element: ReactElement<TooltipTriggerProps>): ReactNode {
  const {
    children,
    asChild = false,
    triggerRefProp: _triggerRefProp,
    onHoverIn,
    onHoverOut,
    onFocus,
    onBlur,
    onPress,
    disabled,
    ...restProps
  } = element.props;
  if (!asChild) {
    return (
      <Pressable
        {...restProps}
        disabled={disabled}
        onHoverIn={onHoverIn}
        onHoverOut={onHoverOut}
        onFocus={onFocus}
        onBlur={onBlur}
        onPress={onPress}
        collapsable={false}
      >
        {children}
      </Pressable>
    );
  }
  const child = Children.only(children);
  if (!isValidElement(child)) {
    throw new Error("TooltipTrigger with asChild expects a single React element child");
  }
  const hasForwardedProps =
    disabled !== undefined ||
    onHoverIn !== undefined ||
    onHoverOut !== undefined ||
    onFocus !== undefined ||
    onBlur !== undefined ||
    onPress !== undefined ||
    Object.keys(restProps).length > 0;
  if (!hasForwardedProps) {
    return child;
  }
  const rawProps: unknown = child.props;
  if (typeof rawProps !== "object" || rawProps === null) {
    throw new Error("TooltipTrigger asChild child must have props object");
  }
  const mergedProps: Record<string, unknown> = {
    ...restProps,
    disabled: Boolean(Reflect.get(rawProps, "disabled")) || Boolean(disabled),
  };
  if (onHoverIn) {
    mergedProps.onHoverIn = composeEventHandlers(Reflect.get(rawProps, "onHoverIn"), onHoverIn);
  }
  if (onHoverOut) {
    mergedProps.onHoverOut = composeEventHandlers(Reflect.get(rawProps, "onHoverOut"), onHoverOut);
  }
  if (onFocus) {
    mergedProps.onFocus = composeEventHandlers(Reflect.get(rawProps, "onFocus"), onFocus);
  }
  if (onBlur) {
    mergedProps.onBlur = composeEventHandlers(Reflect.get(rawProps, "onBlur"), onBlur);
  }
  if (onPress) {
    mergedProps.onPress = composeEventHandlers(Reflect.get(rawProps, "onPress"), onPress);
  }
  return cloneElement(child, mergedProps);
}

function collectDisabledTooltipNodes(children: ReactNode, output: ReactNode[]): void {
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
        collectDisabledTooltipNodes((child.props as { children?: ReactNode }).children, output);
        return;
      }
    }
    output.push(child);
  });
}

function unwrapDisabledTooltipChildren(children: ReactNode): ReactNode {
  const nodes: ReactNode[] = [];
  collectDisabledTooltipNodes(children, nodes);
  if (nodes.length === 0) return null;
  if (nodes.length === 1) return nodes[0];
  return nodes;
}

export function Tooltip(props: TooltipProps): ReactNode {
  // Where nothing hovers, a press opens the tooltip instead.
  const opensOnPress = useRevealsWithoutHover();
  // A touch fires compatibility mouse events around its tap, which would close the tooltip the tap
  // just opened.
  const { finePointer: opensOnHover } = usePointerCapabilities();
  const enabledOnMobile = props.enabledOnMobile ?? false;

  // Short-circuit disabled touch tooltips so TooltipContext, TooltipTrigger, and TooltipContent
  // never mount on mobile or compact crossings. Desktop keeps EnabledTooltip mounted so toggling
  // enabledOnDesktop closes an open tooltip and preserves trigger focus.
  if (opensOnPress && !enabledOnMobile) {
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

  const enabledForInput = opensOnPress ? enabledOnMobile : enabledOnDesktop;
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
    if (!isWeb) return;
    if (!isOpen || !enabled) {
      setTriggerRect(null);
      return;
    }

    const handleScroll = (event: Event) => {
      const element = triggerRef.current;
      const containsTrigger =
        element instanceof HTMLElement &&
        event.target instanceof Node &&
        event.target.contains(element);
      if (containsTrigger && containsKeyboardFocus(element)) {
        measureTrigger();
      } else if (containsTrigger || opensOnPress) {
        setIsOpen(false);
      }
    };

    // Element scroll events do not bubble.
    window.addEventListener("scroll", handleScroll, { capture: true, passive: true });
    return () => window.removeEventListener("scroll", handleScroll, true);
  }, [enabled, isOpen, measureTrigger, opensOnPress, setIsOpen]);

  const value = useMemo<TooltipContextValue>(
    () => ({
      open: isOpen,
      setOpen: setIsOpen,
      triggerRef,
      triggerRect,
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
    (node: View | null) => {
      ctx.triggerRef.current = node;
    },
    [ctx.triggerRef],
  );
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  }, []);

  const scheduleOpen = useCallback(() => {
    if (!ctx.enabled || disabled) return;
    clearOpenTimer();
    if (ctx.delayDuration <= 0) {
      ctx.setOpen(true);
      return;
    }
    openTimerRef.current = setTimeout(() => {
      ctx.setOpen(true);
      openTimerRef.current = null;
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
      if (isWeb && element instanceof HTMLElement && containsKeyboardFocus(element)) {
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
      if (!shouldOpenOnFocus(ctx.openOnPress)) return;
      clearOpenTimer();
      ctx.setOpen(true);
    },
    [clearOpenTimer, ctx, disabled, onFocus],
  );

  const handleBlur = useCallback(
    (e: unknown) => {
      if (isCallable(onBlur)) onBlur(e);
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
      close();
    },
    [clearOpenTimer, close, ctx, disabled, onPress],
  );

  const triggerProps = {
    ...props,
    disabled,
    onHoverIn: handleHoverIn,
    onHoverOut: handleHoverOut,
    onFocus: handleFocus,
    onBlur: handleBlur,
    onPress: handlePress,
    ...(isWeb
      ? ({
          // RN Web's hover handling can vary across environments; pointer events are the most reliable.
          onPointerEnter: handleHoverIn,
          onPointerLeave: handleHoverOut,
          onMouseEnter: handleHoverIn,
          onMouseLeave: handleHoverOut,
        } as object)
      : null),
  };

  if (asChild) {
    const child = Children.only(children);
    if (!isValidElement(child)) {
      throw new Error("TooltipTrigger with asChild expects a single React element child");
    }

    const rawProps: unknown = child.props;
    if (typeof rawProps !== "object" || rawProps === null) {
      throw new Error("TooltipTrigger asChild child must have props object");
    }
    const mergedProps: Record<string, unknown> = {
      ...Object.assign({}, rawProps),
      ...triggerProps,
      disabled: Reflect.get(rawProps, "disabled") || disabled,
      onHoverIn: composeEventHandlers(Reflect.get(rawProps, "onHoverIn"), handleHoverIn),
      onHoverOut: composeEventHandlers(Reflect.get(rawProps, "onHoverOut"), handleHoverOut),
      onFocus: composeEventHandlers(Reflect.get(rawProps, "onFocus"), handleFocus),
      onBlur: composeEventHandlers(Reflect.get(rawProps, "onBlur"), handleBlur),
      onPress: composeEventHandlers(Reflect.get(rawProps, "onPress"), handlePress),
      onPointerEnter: composeEventHandlers(Reflect.get(rawProps, "onPointerEnter"), handleHoverIn),
      onPointerLeave: composeEventHandlers(Reflect.get(rawProps, "onPointerLeave"), handleHoverOut),
      onMouseEnter: composeEventHandlers(Reflect.get(rawProps, "onMouseEnter"), handleHoverIn),
      onMouseLeave: composeEventHandlers(Reflect.get(rawProps, "onMouseLeave"), handleHoverOut),
    };

    const existingRefProp = Reflect.get(rawProps, triggerRefProp);
    mergedProps[triggerRefProp] = (node: TooltipTriggerElement) => {
      if (isCallable(existingRefProp)) {
        existingRefProp(node);
      } else if (existingRefProp && typeof existingRefProp === "object") {
        Object.assign(existingRefProp, { current: node });
      }
      Object.assign(ctx.triggerRef, { current: node });
    };

    return cloneElement(child, mergedProps);
  }

  return (
    <Pressable {...triggerProps} ref={setTriggerRef} collapsable={false}>
      {children}
    </Pressable>
  );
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
  const rendersInPortal = !isWeb && !ctx.openOnPress;
  const [webTriggerVisible, setWebTriggerVisible] = useState(false);
  const [nativeTriggerRect, setNativeTriggerRect] = useState<Rect | null>(null);
  // Window position of the layer the tooltip is placed in.
  const [layerOrigin, setLayerOrigin] = useState({ x: 0, y: 0 });
  const triggerRect = isWeb ? ctx.triggerRect : nativeTriggerRect;
  const [contentSize, setContentSize] = useState<{ width: number; height: number } | null>(null);
  const [position, setPosition] = useState<SurfacePosition | null>(null);

  useEffect(() => {
    if (!isWeb) return;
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
  }, [ctx.enabled, ctx.open, ctx.triggerRef, measureTrigger]);

  useEffect(() => {
    if (!ctx.open || !ctx.enabled || !ctx.triggerRef.current) {
      setNativeTriggerRect(null);
      setContentSize(null);
      setPosition(null);
      return;
    }

    if (isWeb) return;

    let cancelled = false;

    void Promise.all([
      measureNativeTrigger(ctx.triggerRef.current),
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
  }, [ctx.enabled, ctx.open, ctx.triggerRef, portalHostName, rendersInPortal]);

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

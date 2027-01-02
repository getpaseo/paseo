import {
  isRestoringOverlayFocus,
  useOverlayRegistration,
  type KeyboardInputEvent,
} from "@/keyboard";
import {
  cloneElement,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { Dimensions, View, type Role, type StyleProp, type ViewStyle } from "react-native";
import { FadeIn, FadeOut } from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { Portal, usePortal } from "@gorhom/portal";
import { createPortal } from "react-dom";
import { getOverlayRoot, OverlayLayerProvider, useOverlayLayer } from "@/lib/overlay-root";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { FloatingSurface } from "@/components/ui/floating";
import { useFloatingPanelPortalHostName } from "@/components/ui/floating-panel-portal";
import { isWeb } from "@/constants/platform";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { computeHoverBridgeRect, type RectLike } from "@/hooks/hover-safe-zone-tracker";
import { useHoverSafeZone } from "@/hooks/use-hover-safe-zone";
import { useAnchorMoveDismiss } from "./anchor-move-listener";
import {
  computePosition,
  measureElement,
  type Alignment,
  type Placement,
  type Rect,
  type Size,
} from "./anchor";

const CLOSE_GRACE_MS = 100;
const FOCUSABLE_SELECTOR = 'button, [role="button"][tabindex="0"], a[href], input, [tabindex="0"]';
const FADE_MS = 80;
const FADE_IN = FadeIn.duration(FADE_MS);
const FADE_OUT = FadeOut.duration(FADE_MS);

// One card per layer: moving onto a sibling trigger replaces the open card instead of stacking
// a second one beside it for the grace period. Nested cards open on a higher layer.
const openCardCloseByLayer = new Map<number, () => void>();

interface HoverCardContextValue {
  open: boolean;
  layer: number;
  setTriggerRef: (node: View | null) => void;
  triggerRef: RefObject<View | null>;
  contentRef: RefObject<View | null>;
  closing: boolean;
  finishClose: () => void;
  openNow: () => void;
  /** What the pointer entering the trigger calls: opens now, or after the card's `openDelay`. */
  openOnHover: () => void;
  /** Cancels a pending open and closes an open card: the trigger was pressed. */
  press: () => void;
  /** The trigger's `focusWithin` option, which the card's keyboard handling reads. */
  setFocusWithin: (focusWithin: boolean) => void;
  scheduleClose: () => void;
  /** Keeps the card open while the pointer is on it, where no DOM safe zone tracks the pointer. */
  contentPointerHandlers: { onPointerEnter: () => void; onPointerLeave: () => void } | null;
}

const HoverCardContext = createContext<HoverCardContextValue | null>(null);

/**
 * A card that opens while the pointer is on its trigger and stays open while the pointer crosses
 * onto it, so its content can be pressed. Only a mouse-like pointer hovers; on a touch screen the
 * trigger renders alone and the content never mounts. See docs/hover.md.
 *
 * ```tsx
 * <HoverCard>
 *   <HoverCardTrigger>{trigger}</HoverCardTrigger>
 *   <HoverCardContent placement="top">{details}</HoverCardContent>
 * </HoverCard>
 * ```
 */
export function HoverCard({
  disabled = false,
  openDelay = 0,
  children,
}: {
  /** Closes the card and keeps it closed, e.g. while its trigger is dragged. */
  disabled?: boolean;
  /**
   * Milliseconds the pointer rests on the trigger before the card opens. Leaving sooner, or the
   * window losing focus, cancels it. Keyboard focus opens the card at once; focus a click leaves
   * on the trigger does not.
   */
  openDelay?: number;
  children: ReactNode;
}): ReactNode {
  const { finePointer } = usePointerCapabilities();
  if (!finePointer) return children;
  return (
    <PointerHoverCard disabled={disabled} openDelay={openDelay}>
      {children}
    </PointerHoverCard>
  );
}

// The focus tracking, keyboard opening, scroll detaching and safe zone below read the DOM, so they
// run on the web only. The GPUI desktop client opens and closes the card from pointer events and
// closes it with Escape.
function PointerHoverCard({
  disabled,
  openDelay,
  children,
}: {
  disabled: boolean;
  openDelay: number;
  children: ReactNode;
}): ReactElement {
  const layer = useOverlayLayer("floating");
  const panelActive = useRetainedPanelActive();
  const enabled = !disabled && panelActive;
  const triggerRef = useRef<View>(null);
  const contentRef = useRef<View>(null);
  const [phase, setPhase] = useState<"closed" | "open" | "closing">("closed");
  // Remove the portal in the inactive commit before the retained tab freezes.
  const isOpen = enabled && phase === "open";
  const isClosing = isWeb && enabled && phase === "closing";
  const graceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Cancels the pending open when the window loses focus. Attached only while one is pending.
  const openBlurRef = useRef<(() => void) | null>(null);
  const focusWithinRef = useRef(false);
  // Read when focus arrives: by focusout the element losing focus no longer matches :focus-visible.
  const keyboardFocusedRef = useRef(false);
  // What had focus inside the trigger, so closing the card with Escape gives it back.
  const triggerFocusRef = useRef<HTMLElement | null>(null);

  const clearGraceTimer = useCallback(() => {
    if (graceTimerRef.current) {
      clearTimeout(graceTimerRef.current);
      graceTimerRef.current = null;
    }
  }, []);

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (openBlurRef.current) {
      window.removeEventListener("blur", openBlurRef.current);
      openBlurRef.current = null;
    }
  }, []);

  const setFocusWithin = useCallback((focusWithin: boolean) => {
    focusWithinRef.current = focusWithin;
  }, []);

  const focusInside = useCallback(() => {
    if (!isWeb) return false;
    const active = document.activeElement;
    return [triggerRef.current, contentRef.current].some((view) =>
      (view as unknown as HTMLElement | null)?.contains(active),
    );
  }, []);

  // Keyboard focus keeps the card open for keyboard users; the focus a pointer click leaves
  // behind on the trigger or a button in the card does not outlast the pointer leaving.
  const keyboardFocusInside = useCallback(() => {
    return focusInside() && document.activeElement?.matches(":focus-visible") === true;
  }, [focusInside]);

  const closeWithFade = useCallback(() => {
    clearGraceTimer();
    if (!isWeb) {
      setPhase("closed");
      return;
    }
    setPhase((current) => (current === "open" ? "closing" : current));
  }, [clearGraceTimer]);

  const finishClose = useCallback(() => {
    setPhase((current) => (current === "closing" ? "closed" : current));
  }, []);

  const scheduleClose = useCallback(() => {
    clearOpenTimer();
    if (keyboardFocusInside() || graceTimerRef.current) return;
    graceTimerRef.current = setTimeout(() => {
      graceTimerRef.current = null;
      if (!keyboardFocusInside()) closeWithFade();
    }, CLOSE_GRACE_MS);
  }, [clearOpenTimer, closeWithFade, keyboardFocusInside]);

  const closeNow = useCallback(() => {
    clearGraceTimer();
    clearOpenTimer();
    setPhase("closed");
  }, [clearGraceTimer, clearOpenTimer]);

  const releaseLayer = useCallback(() => {
    if (openCardCloseByLayer.get(layer) === closeWithFade) {
      openCardCloseByLayer.delete(layer);
    }
  }, [closeWithFade, layer]);

  const openNow = useCallback(() => {
    clearGraceTimer();
    clearOpenTimer();
    if (!enabled) return;
    const openSibling = openCardCloseByLayer.get(layer);
    if (openSibling && openSibling !== closeWithFade) openSibling();
    openCardCloseByLayer.set(layer, closeWithFade);
    setPhase("open");
  }, [clearGraceTimer, clearOpenTimer, closeWithFade, enabled, layer]);

  // A card that is already showing, or fading out, comes back at once.
  const openOnHover = useCallback(() => {
    if (openDelay <= 0 || phase !== "closed") {
      openNow();
      return;
    }
    clearGraceTimer();
    if (openTimerRef.current) return;
    openTimerRef.current = setTimeout(openNow, openDelay);
    // A pointer resting on the trigger of another window is not resting on this one.
    if (isWeb) {
      openBlurRef.current = clearOpenTimer;
      window.addEventListener("blur", clearOpenTimer);
    }
  }, [clearGraceTimer, clearOpenTimer, openDelay, openNow, phase]);

  useEffect(() => {
    if (!isOpen) return;
    return releaseLayer;
  }, [isOpen, releaseLayer]);

  const press = useCallback(() => {
    clearOpenTimer();
    closeWithFade();
  }, [clearOpenTimer, closeWithFade]);

  const dismiss = useCallback(() => {
    const content = contentRef.current;
    const trigger = triggerRef.current;
    if (
      isWeb &&
      content instanceof HTMLElement &&
      content.contains(document.activeElement) &&
      trigger instanceof HTMLElement
    ) {
      const held = triggerFocusRef.current;
      const target =
        held && trigger.contains(held) && held.isConnected
          ? held
          : (trigger.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ?? trigger);
      target.focus({ preventScroll: true });
    }
    closeWithFade();
  }, [closeWithFade]);

  const keyPressed = useCallback(
    (event: KeyboardInputEvent): boolean => {
      if (event.key === "Escape" && isOpen) {
        event.preventDefault();
        dismiss();
        return true;
      }
      if (!isWeb) return false;
      const trigger = triggerRef.current as unknown as HTMLElement | null;
      if (!trigger) return false;
      const active = document.activeElement;
      if (focusWithinRef.current && event.key === "ArrowDown") {
        // The focus a click leaves on a link inside the trigger leaves ArrowDown to the page.
        if (!keyboardFocusedRef.current || !trigger.contains(active)) return false;
        if (!isOpen) {
          openNow();
          return false;
        }
        const target = firstFocusTarget(contentRef.current);
        if (!target) return false;
        event.preventDefault();
        target.focus();
        return true;
      }
      // Enter and Space stay with what has focus, such as a link inside the trigger, unless the
      // trigger itself has it.
      const reachesCard = active === trigger && ["ArrowDown", "Enter", " "].includes(event.key);
      if (reachesCard) {
        event.preventDefault();
        openNow();
        requestAnimationFrame(() => {
          (contentRef.current as unknown as HTMLElement | null)
            ?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)
            ?.focus();
        });
        return true;
      }
      return false;
    },
    [dismiss, isOpen, openNow],
  );

  const { ref: setOverlayScope } = useOverlayRegistration({
    keys: ["Escape"],
    active: isOpen,
    layer,
    onKeyDown: keyPressed,
    manageFocus: false,
  });
  const setTriggerRef = useCallback(
    (node: View | null) => {
      triggerRef.current = node;
      setOverlayScope(node);
    },
    [setOverlayScope],
  );

  useEffect(() => {
    if (!isWeb || !enabled) return;
    const trigger = triggerRef.current as unknown as HTMLElement | null;
    if (!trigger) return;
    const focusEntered = (event: FocusEvent) => {
      // Closing an unmounted overlay restores focus on a microtask, after passive effects have
      // re-attached this listener. Restored focus is not the user moving onto the trigger.
      if (isRestoringOverlayFocus()) return;
      const target = event.target as Element;
      keyboardFocusedRef.current = target.matches(":focus-visible");
      if (trigger.contains(target)) {
        if (target instanceof HTMLElement) triggerFocusRef.current = target;
        // The focus a click leaves on the trigger is not a request to open the card.
        if (keyboardFocusedRef.current) openNow();
      } else if ((contentRef.current as unknown as HTMLElement | null)?.contains(target)) {
        clearGraceTimer();
      }
    };
    // Only keyboard focus keeps the card open, so only losing keyboard focus closes it. A button
    // that disables itself on press drops pointer focus while the pointer is still on the card.
    const focusLeft = (event: FocusEvent) => {
      const target = event.target as Node | null;
      const next = event.relatedTarget as Node | null;
      const content = contentRef.current as unknown as HTMLElement | null;
      const leftCard = trigger.contains(target) || Boolean(content?.contains(target));
      const stayedInside = trigger.contains(next) || Boolean(content?.contains(next));
      if (keyboardFocusedRef.current && leftCard && !stayedInside) {
        scheduleClose();
      }
    };
    const activateTrigger = (event: KeyboardEvent) => {
      if (
        !event.defaultPrevented &&
        !event.isComposing &&
        ((focusWithinRef.current && event.key === "ArrowDown") ||
          (!isOpen && ["ArrowDown", "Enter", " "].includes(event.key)))
      )
        keyPressed(event);
    };
    // Only a scroll that moves the trigger detaches the card. A streaming chat beside it does not.
    document.addEventListener("focusin", focusEntered);
    document.addEventListener("focusout", focusLeft);
    trigger.addEventListener("keydown", activateTrigger);
    return () => {
      document.removeEventListener("focusin", focusEntered);
      document.removeEventListener("focusout", focusLeft);
      trigger.removeEventListener("keydown", activateTrigger);
    };
  }, [clearGraceTimer, closeWithFade, enabled, isOpen, keyPressed, openNow, scheduleClose]);

  useAnchorMoveDismiss({
    enabled: isOpen,
    triggerRef,
    onDismiss: closeWithFade,
    dismissOnResize: true,
  });

  // The fixed web overlay does not move with the workspace when a sidebar slides.
  useLayoutEffect(() => {
    if (!isWeb || !isOpen) return;
    const trigger = triggerRef.current;
    if (!(trigger instanceof HTMLElement)) return;
    const { left, right } = trigger.getBoundingClientRect();
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry && Math.abs(entry.boundingClientRect.left - left) > 1) dismiss();
      },
      {
        rootMargin: `0px ${Math.ceil(right) + 1 - window.innerWidth}px 0px ${1 - Math.floor(left)}px`,
        threshold: 1,
      },
    );
    observer.observe(trigger);
    return () => observer.disconnect();
  }, [dismiss, isOpen]);

  // While open, the safe zone covers trigger + content + the bridge between
  // them. Close only fires when the pointer leaves the safe zone; re-entering
  // it (including the bridge) cancels the pending close.
  const contentPointerHandlers = useHoverSafeZone({
    enabled: isOpen,
    triggerRef,
    contentRef,
    onEnterSafeZone: clearGraceTimer,
    onLeaveSafeZone: scheduleClose,
  });

  // Reset open and stale keyboard-focus tracking while listeners are detached so revealing the
  // panel later neither reopens the card nor lets external focusout events dismiss a new hover.
  useEffect(() => {
    if (!enabled) {
      keyboardFocusedRef.current = false;
      closeNow();
      releaseLayer();
    }
  }, [closeNow, enabled, releaseLayer]);

  const releaseLayerRef = useRef(releaseLayer);
  releaseLayerRef.current = releaseLayer;
  useEffect(
    () => () => {
      clearGraceTimer();
      clearOpenTimer();
      releaseLayerRef.current();
    },
    [clearGraceTimer, clearOpenTimer],
  );

  const value = useMemo<HoverCardContextValue>(
    () => ({
      open: isOpen,
      layer,
      setTriggerRef,
      triggerRef,
      contentRef,
      closing: isClosing,
      finishClose,
      openNow,
      openOnHover,
      press,
      setFocusWithin,
      scheduleClose,
      contentPointerHandlers,
    }),
    [
      isOpen,
      isClosing,
      layer,
      setTriggerRef,
      finishClose,
      openNow,
      openOnHover,
      press,
      setFocusWithin,
      scheduleClose,
      contentPointerHandlers,
    ],
  );

  return (
    <OverlayLayerProvider layer={layer}>
      <HoverCardContext.Provider value={value}>{children}</HoverCardContext.Provider>
    </OverlayLayerProvider>
  );
}

/** Whether the enclosing card is open, so its trigger can look active while it is. */
export function useHoverCardOpen(): boolean {
  return useContext(HoverCardContext)?.open ?? false;
}

/** The first control in the card that can take focus now. */
function firstFocusTarget(content: View | null): HTMLElement | null {
  const candidates = (content as unknown as HTMLElement | null)?.querySelectorAll<HTMLElement>(
    FOCUSABLE_SELECTOR,
  );
  return (
    Array.from(candidates ?? []).find(
      (element) => !element.matches(":disabled") && element.getClientRects().length > 0,
    ) ?? null
  );
}

/** Sets a callback or object ref. Returns the cleanup a callback ref gives back. */
function assignRef(ref: unknown, node: View | null): unknown {
  if (typeof ref === "function") return ref(node);
  if (ref && typeof ref === "object") Object.assign(ref, { current: node });
  return undefined;
}

// The child's own handler runs first and sees the event.
function composeHandlers(existing: unknown, injected: (...args: unknown[]) => void) {
  return (...args: unknown[]) => {
    if (typeof existing === "function") existing(...args);
    injected(...args);
  };
}

/**
 * Hands the trigger to the child element instead of wrapping it in a `View`, which renders a div.
 * Use it for a trigger inside prose, such as a link in a paragraph. The child takes a `ref` and
 * `onPointerEnter`/`onPointerLeave`/`onPointerDown` props and puts them on one DOM element.
 */
function AsChildTrigger({
  ctx,
  child,
  closeOnPress,
}: {
  ctx: HoverCardContextValue;
  child: ReactElement<Record<string, unknown>>;
  closeOnPress: boolean;
}): ReactElement {
  const { ref: childRef, onPointerEnter, onPointerLeave, onPointerDown, onClick } = child.props;
  const { setTriggerRef, openOnHover, scheduleClose, press } = ctx;
  // Hands the node to the child's ref too. Like React, it runs the cleanup a callback ref returns
  // instead of calling the ref with null.
  const ref = useCallback(
    (node: View | null) => {
      const release = assignRef(childRef, node);
      setTriggerRef(node);
      return () => {
        if (typeof release === "function") release();
        else assignRef(childRef, null);
        setTriggerRef(null);
      };
    },
    [childRef, setTriggerRef],
  );
  return cloneElement(child, {
    ref,
    onPointerEnter: composeHandlers(onPointerEnter, openOnHover),
    onPointerLeave: composeHandlers(onPointerLeave, scheduleClose),
    ...(closeOnPress
      ? {
          onPointerDown: composeHandlers(onPointerDown, press),
          onClick: composeHandlers(onClick, press),
        }
      : null),
  });
}

export function HoverCardTrigger({
  children,
  focusable = false,
  accessibilityLabel,
  asChild = false,
  closeOnPress = false,
  focusWithin = false,
}: {
  children: ReactNode;
  focusable?: boolean;
  accessibilityLabel?: string;
  /** The single element child is the trigger. `focusable` and `accessibilityLabel` do not apply. */
  asChild?: boolean;
  /**
   * Pressing the trigger closes the card and cancels one that is about to open. For an `asChild`
   * trigger a click counts too, so activating it from the keyboard closes the card as well.
   */
  closeOnPress?: boolean;
  /**
   * For a trigger that holds the focusable element, such as a link: ArrowDown moves focus into the
   * card from anything inside the trigger that has keyboard focus. By default only the trigger
   * itself does that.
   */
  focusWithin?: boolean;
}): ReactNode {
  const ctx = useContext(HoverCardContext);
  const setFocusWithin = ctx?.setFocusWithin;
  useEffect(() => {
    setFocusWithin?.(focusWithin);
  }, [focusWithin, setFocusWithin]);
  if (!ctx) return children;
  if (asChild) {
    if (!isValidElement<Record<string, unknown>>(children)) {
      throw new Error("HoverCardTrigger with asChild expects a single React element child");
    }
    return <AsChildTrigger ctx={ctx} child={children} closeOnPress={closeOnPress} />;
  }
  return (
    <View
      ref={ctx.setTriggerRef}
      tabIndex={focusable ? 0 : undefined}
      accessibilityRole={focusable ? "button" : undefined}
      accessibilityLabel={accessibilityLabel}
      collapsable={false}
      onPointerEnter={ctx.openOnHover}
      onPointerLeave={ctx.scheduleClose}
      onPointerDown={closeOnPress ? ctx.press : undefined}
    >
      {children}
    </View>
  );
}

interface HoverCardContentProps {
  placement: Placement;
  alignment?: Alignment;
  offset?: number;
  /** Layered over the default popover surface. */
  style?: StyleProp<ViewStyle>;
  role?: Role;
  accessibilityLabel?: string;
  testID?: string;
  /** Mounted while the card is open or playing its dismissal fade. */
  children: ReactNode;
}

export function HoverCardContent(props: HoverCardContentProps): ReactElement | null {
  const ctx = useContext(HoverCardContext);
  const portalHostName = useFloatingPanelPortalHostName();
  const openHostRef = useRef(portalHostName);
  const open = ctx?.open;
  const closing = ctx?.closing;
  const finishClose = ctx?.finishClose;
  const closingHere = closing && openHostRef.current === portalHostName;

  useLayoutEffect(() => {
    if (open) openHostRef.current = portalHostName;
    if (closing && !closingHere) finishClose?.();
  }, [closing, closingHere, finishClose, open, portalHostName]);

  if (!ctx || (!open && !closingHere)) return null;
  const surface = (
    <HoverCardSurface
      {...props}
      layer={ctx.layer}
      triggerRef={ctx.triggerRef}
      contentRef={ctx.contentRef}
      closing={ctx.closing}
      finishClose={ctx.finishClose}
      pointerHandlers={ctx.contentPointerHandlers}
    />
  );
  if (isWeb) return createPortal(surface, getOverlayRoot(), portalHostName);
  return (
    <HoverCardPortal key={portalHostName} hostName={portalHostName}>
      {surface}
    </HoverCardPortal>
  );
}

function HoverCardPortal({
  hostName,
  children,
}: {
  hostName: string;
  children: ReactNode;
}): ReactElement {
  const portalName = useId();
  const { removePortal } = usePortal(hostName);

  // When a non-discrete commit (such as an RPC-driven tab change) crosses a frame boundary, the
  // browser paints before @gorhom/portal's queued passive unmount effect runs.
  useLayoutEffect(() => () => removePortal(portalName), [portalName, removePortal]);

  return (
    <Portal name={portalName} hostName={hostName}>
      {children}
    </Portal>
  );
}

// A card above its trigger holds its bottom edge, so content that loads while it is open grows it
// upward without a correction. Anchored by its top, it would paint over the trigger until placed.
type CardPosition = { left: number; top: number } | { left: number; bottom: number };

function isSamePosition(current: CardPosition | null, next: CardPosition): boolean {
  if (!current || current.left !== next.left) return false;
  return "top" in current
    ? "top" in next && current.top === next.top
    : "bottom" in next && current.bottom === next.bottom;
}

interface CardLayout {
  trigger: Rect;
  overlay: Rect;
  content: Size;
}

function readDomRect(view: View): Rect {
  const { x, y, width, height } = (view as unknown as HTMLElement).getBoundingClientRect();
  return { x, y, width, height };
}

// The web reads the DOM synchronously, so the card is placed in the commit that mounts it.
// Elsewhere the runtime measures asynchronously and the card waits off-screen until it lands.
function measureCardLayout(
  trigger: View,
  overlay: View,
  content: View,
  measured: (layout: CardLayout) => void,
): void {
  if (isWeb) {
    const element = content as unknown as HTMLElement;
    measured({
      trigger: readDomRect(trigger),
      overlay: readDomRect(overlay),
      content: { width: element.offsetWidth, height: element.offsetHeight },
    });
    return;
  }
  void Promise.all([
    measureElement(trigger),
    measureElement(overlay),
    measureElement(content),
  ]).then(([triggerRect, overlayRect, contentRect]) => {
    measured({ trigger: triggerRect, overlay: overlayRect, content: contentRect });
    return undefined;
  });
}

function isSameBridge(current: RectLike | null, next: RectLike | null): boolean {
  if (current === next) return true;
  if (!current || !next) return false;
  return (
    current.left === next.left &&
    current.right === next.right &&
    current.top === next.top &&
    current.bottom === next.bottom
  );
}

// Rendered inside the portal so the card is placed in the commit that mounts it: on the web the
// first painted frame already sits beside the trigger.
function HoverCardSurface({
  layer,
  triggerRef,
  contentRef,
  closing,
  finishClose,
  placement,
  alignment = "center",
  offset = 4,
  style,
  role,
  accessibilityLabel,
  testID,
  pointerHandlers,
  children,
}: HoverCardContentProps & {
  layer: number;
  triggerRef: RefObject<View | null>;
  contentRef: RefObject<View | null>;
  closing: boolean;
  finishClose: () => void;
  pointerHandlers: HoverCardContextValue["contentPointerHandlers"];
}): ReactElement {
  const overlayRef = useRef<View>(null);
  const [position, setPosition] = useState<CardPosition | null>(null);
  const [bridge, setBridge] = useState<RectLike | null>(null);

  useLayoutEffect(() => {
    if (!isWeb || !closing) return;
    const surface = contentRef.current as unknown as HTMLElement;
    surface.inert = true;
    const animation = surface.animate(
      [{ opacity: getComputedStyle(surface).opacity }, { opacity: 0 }],
      { duration: FADE_MS, easing: "ease", fill: "forwards" },
    );
    animation.onfinish = finishClose;
    return () => {
      animation.cancel();
      surface.inert = false;
    };
  }, [closing, contentRef, finishClose]);

  const place = useCallback(() => {
    const trigger = triggerRef.current;
    const overlay = overlayRef.current;
    const content = contentRef.current;
    if (!trigger || !overlay || !content) return;
    measureCardLayout(trigger, overlay, content, (layout) => {
      const { width, height } = Dimensions.get("window");
      const { x, y, actualPlacement } = computePosition({
        triggerRect: layout.trigger,
        contentSize: layout.content,
        displayArea: { x: 0, y: 0, width, height },
        placement,
        flipHorizontal: true,
        alignment,
        offset,
      });
      const left = x - layout.overlay.x;
      const next: CardPosition =
        actualPlacement === "top"
          ? {
              left,
              bottom: layout.overlay.height - (y + layout.content.height - layout.overlay.y),
            }
          : { left, top: y - layout.overlay.y };
      setPosition((current) => (isSamePosition(current, next) ? current : next));
      if (pointerHandlers) {
        const triggerLeft = layout.trigger.x - layout.overlay.x;
        const triggerTop = layout.trigger.y - layout.overlay.y;
        const contentTop = y - layout.overlay.y;
        const nextBridge = computeHoverBridgeRect(
          {
            left: triggerLeft,
            right: triggerLeft + layout.trigger.width,
            top: triggerTop,
            bottom: triggerTop + layout.trigger.height,
          },
          {
            left,
            right: left + layout.content.width,
            top: contentTop,
            bottom: contentTop + layout.content.height,
          },
        );
        setBridge((current) => (isSameBridge(current, nextBridge) ? current : nextBridge));
      }
    });
  }, [alignment, contentRef, offset, placement, pointerHandlers, triggerRef]);

  useLayoutEffect(place, [place]);

  const frameStyle = useMemo(
    () => ({ position: "absolute" as const, ...(position ?? { top: -9999, left: -9999 }) }),
    [position],
  );
  const bridgeStyle = useMemo(
    () =>
      bridge
        ? {
            position: "absolute" as const,
            left: bridge.left,
            top: bridge.top,
            width: bridge.right - bridge.left,
            height: bridge.bottom - bridge.top,
          }
        : null,
    [bridge],
  );
  const surfaceStyle = useMemo(() => [styles.surface, style], [style]);

  return (
    <View
      ref={overlayRef}
      pointerEvents="box-none"
      style={[styles.portalOverlay, { zIndex: layer }]}
    >
      {pointerHandlers && bridgeStyle ? <View style={bridgeStyle} {...pointerHandlers} /> : null}
      <FloatingSurface
        ref={contentRef}
        entering={FADE_IN}
        exiting={isWeb ? undefined : FADE_OUT}
        collapsable={false}
        onLayout={place}
        role={role}
        accessibilityLabel={accessibilityLabel}
        testID={testID}
        style={surfaceStyle}
        frameStyle={frameStyle}
        {...pointerHandlers}
      >
        {children}
      </FloatingSurface>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  portalOverlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 1000,
  },
  surface: {
    backgroundColor: theme.colors.popover,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    borderRadius: theme.borderRadius.xl,
    ...theme.shadow.md,
    zIndex: 1000,
  },
}));

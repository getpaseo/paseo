import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import {
  createContext,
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
import { FadeIn } from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { Portal, usePortal } from "@gorhom/portal";
import { OverlayLayerProvider, useOverlayLayer } from "@/lib/overlay-root";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { FloatingSurface } from "@/components/ui/floating";
import { useFloatingPanelPortalHostName } from "@/components/ui/floating-panel-portal";
import { isWeb } from "@/constants/platform";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { useHoverSafeZone } from "@/hooks/use-hover-safe-zone";
import { computePosition, type Alignment, type Placement, type Rect } from "./anchor";

const CLOSE_GRACE_MS = 100;
const FADE_MS = 80;
const FADE_IN = FadeIn.duration(FADE_MS);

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
  scheduleClose: () => void;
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
  children,
}: {
  /** Closes the card and keeps it closed, e.g. while its trigger is dragged. */
  disabled?: boolean;
  children: ReactNode;
}): ReactNode {
  const { finePointer } = usePointerCapabilities();
  if (!finePointer) return children;
  return <WebHoverCard disabled={disabled}>{children}</WebHoverCard>;
}

function WebHoverCard({
  disabled,
  children,
}: {
  disabled: boolean;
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
  const isClosing = enabled && phase === "closing";
  const graceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Read when focus arrives: by focusout the element losing focus no longer matches :focus-visible.
  const keyboardFocusedRef = useRef(false);

  const clearGraceTimer = useCallback(() => {
    if (graceTimerRef.current) {
      clearTimeout(graceTimerRef.current);
      graceTimerRef.current = null;
    }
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
    setPhase((current) => (current === "open" ? "closing" : current));
  }, [clearGraceTimer]);

  const finishClose = useCallback(() => {
    setPhase((current) => (current === "closing" ? "closed" : current));
  }, []);

  const scheduleClose = useCallback(() => {
    if (keyboardFocusInside() || graceTimerRef.current) return;
    graceTimerRef.current = setTimeout(() => {
      graceTimerRef.current = null;
      if (!keyboardFocusInside()) closeWithFade();
    }, CLOSE_GRACE_MS);
  }, [closeWithFade, keyboardFocusInside]);

  const closeNow = useCallback(() => {
    clearGraceTimer();
    setPhase("closed");
  }, [clearGraceTimer]);

  const releaseLayer = useCallback(() => {
    if (openCardCloseByLayer.get(layer) === closeNow) {
      openCardCloseByLayer.delete(layer);
    }
  }, [closeNow, layer]);

  const openNow = useCallback(() => {
    clearGraceTimer();
    if (!enabled) return;
    const openSibling = openCardCloseByLayer.get(layer);
    if (openSibling && openSibling !== closeNow) openSibling();
    openCardCloseByLayer.set(layer, closeNow);
    setPhase("open");
  }, [clearGraceTimer, closeNow, enabled, layer]);

  useEffect(() => {
    if (!isOpen) return;
    return releaseLayer;
  }, [isOpen, releaseLayer]);

  const keyPressed = useCallback(
    (event: KeyboardInputEvent): boolean => {
      if (!isWeb) return false;
      const trigger = triggerRef.current as unknown as HTMLElement | null;
      if (!trigger) return false;
      if (event.key === "Escape" && isOpen) {
        event.preventDefault();
        if (focusInside()) trigger.focus();
        closeWithFade();
        return true;
      } else if (
        focusInside() &&
        document.activeElement === trigger &&
        ["ArrowDown", "Enter", " "].includes(event.key)
      ) {
        event.preventDefault();
        openNow();
        requestAnimationFrame(() => {
          (contentRef.current as unknown as HTMLElement | null)
            ?.querySelector<HTMLElement>(
              'button, [role="button"][tabindex="0"], a[href], input, [tabindex="0"]',
            )
            ?.focus();
        });
        return true;
      }
      return false;
    },
    [closeWithFade, focusInside, isOpen, openNow],
  );

  const setOverlayScope = useOverlayRegistration({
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
      const target = event.target as Element;
      keyboardFocusedRef.current = target.matches(":focus-visible");
      if (trigger.contains(target)) {
        openNow();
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
    const activateClosedTrigger = (event: KeyboardEvent) => {
      if (
        !isOpen &&
        !event.defaultPrevented &&
        !event.isComposing &&
        ["ArrowDown", "Enter", " "].includes(event.key)
      )
        keyPressed(event);
    };
    // Only a scroll that moves the trigger detaches the card. A streaming chat beside it does not.
    const scrolled = (event: Event) => {
      if ((event.target as Node).contains(trigger)) closeWithFade();
    };
    document.addEventListener("focusin", focusEntered);
    document.addEventListener("focusout", focusLeft);
    trigger.addEventListener("keydown", activateClosedTrigger);
    document.addEventListener("scroll", scrolled, true);
    window.addEventListener("resize", closeWithFade);
    return () => {
      document.removeEventListener("focusin", focusEntered);
      document.removeEventListener("focusout", focusLeft);
      trigger.removeEventListener("keydown", activateClosedTrigger);
      document.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("resize", closeWithFade);
    };
  }, [clearGraceTimer, closeWithFade, enabled, isOpen, keyPressed, openNow, scheduleClose]);

  // While open, the safe zone covers trigger + content + the bridge between
  // them. Close only fires when the pointer leaves the safe zone; re-entering
  // it (including the bridge) cancels the pending close.
  useHoverSafeZone({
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
      releaseLayerRef.current();
    },
    [clearGraceTimer],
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
      scheduleClose,
    }),
    [isOpen, isClosing, layer, setTriggerRef, finishClose, openNow, scheduleClose],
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

export function HoverCardTrigger({
  children,
  focusable = false,
  accessibilityLabel,
}: {
  children: ReactNode;
  focusable?: boolean;
  accessibilityLabel?: string;
}): ReactNode {
  const ctx = useContext(HoverCardContext);
  if (!ctx) return children;
  return (
    <View
      ref={ctx.setTriggerRef}
      tabIndex={focusable ? 0 : undefined}
      accessibilityRole={focusable ? "button" : undefined}
      accessibilityLabel={accessibilityLabel}
      collapsable={false}
      onPointerEnter={ctx.openNow}
      onPointerLeave={ctx.scheduleClose}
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
  return (
    <HoverCardPortal key={portalHostName} hostName={portalHostName}>
      <HoverCardSurface
        {...props}
        layer={ctx.layer}
        triggerRef={ctx.triggerRef}
        contentRef={ctx.contentRef}
        closing={ctx.closing}
        finishClose={ctx.finishClose}
      />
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

function readDomRect(view: View | null): Rect | null {
  const element = view as unknown as HTMLElement | null;
  if (!element) return null;
  const { x, y, width, height } = element.getBoundingClientRect();
  return { x, y, width, height };
}

// Rendered inside the portal so the card is placed in the commit that mounts it: the first
// painted frame already sits beside the trigger. Web-only, like the rest of the open card.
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
  children,
}: HoverCardContentProps & {
  layer: number;
  triggerRef: RefObject<View | null>;
  contentRef: RefObject<View | null>;
  closing: boolean;
  finishClose: () => void;
}): ReactElement {
  const overlayRef = useRef<View>(null);
  const [position, setPosition] = useState<CardPosition | null>(null);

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
    const triggerRect = readDomRect(triggerRef.current);
    const overlayRect = readDomRect(overlayRef.current);
    const content = contentRef.current as unknown as HTMLElement | null;
    if (!triggerRect || !overlayRect || !content) return;
    const { width, height } = Dimensions.get("window");
    const { x, y, actualPlacement } = computePosition({
      triggerRect,
      contentSize: { width: content.offsetWidth, height: content.offsetHeight },
      displayArea: { x: 0, y: 0, width, height },
      placement,
      flipHorizontal: true,
      alignment,
      offset,
    });
    const left = x - overlayRect.x;
    const next: CardPosition =
      actualPlacement === "top"
        ? { left, bottom: overlayRect.height - (y + content.offsetHeight - overlayRect.y) }
        : { left, top: y - overlayRect.y };
    setPosition((current) => (isSamePosition(current, next) ? current : next));
  }, [alignment, contentRef, offset, placement, triggerRef]);

  useLayoutEffect(place, [place]);

  const frameStyle = useMemo(
    () => ({ position: "absolute" as const, ...(position ?? { top: -9999, left: -9999 }) }),
    [position],
  );
  const surfaceStyle = useMemo(() => [styles.surface, style], [style]);

  return (
    <View
      ref={overlayRef}
      pointerEvents="box-none"
      style={[styles.portalOverlay, { zIndex: layer }]}
    >
      <FloatingSurface
        ref={contentRef}
        entering={FADE_IN}
        collapsable={false}
        onLayout={place}
        role={role}
        accessibilityLabel={accessibilityLabel}
        testID={testID}
        style={surfaceStyle}
        frameStyle={frameStyle}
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

import { iosGroupColor } from "@/styles/ios-surfaces";
import { ActionScope } from "@/actions";
import { navigateMenuKeyboard } from "./keyboard-navigation";
import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { Modal } from "@/components/ui/modal";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  Platform,
  Pressable,
  View,
  type PointerEvent,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { Keyframe, runOnJS } from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { FloatingScrollView, FloatingSurface } from "@/components/ui/floating";
import { isIOS, isWeb } from "@/constants/platform";
import type { KeyboardFocusScope } from "@/keyboard";
import { getOverlayRoot, OverlayLayerProvider, useOverlayLayer } from "@/lib/overlay-root";
import { resolveContentArea, useViewportSnapshot } from "@/shell-layout";
import {
  computePosition,
  fitSurfaceWidth,
  getTransformOrigin,
  holdSurfaceEdge,
  measureElement,
  surfaceFrameStyles,
  type Alignment,
  type Placement,
  type Rect,
  type Size,
  type SurfacePosition,
} from "../anchor";

const SCROLL_CONTENT_STYLE = { flexGrow: 1 } as const;
const CONTENT_ENTERING_DURATION_MS = 150;

const contentEntering = new Keyframe({
  0: { opacity: 0, transform: [{ scale: 0.97 }] },
  100: { opacity: 1, transform: [{ scale: 1 }] },
}).duration(CONTENT_ENTERING_DURATION_MS);

/** `contentEntering` for the browser's own animation engine. Both default to linear easing. */
const WEB_CONTENT_ENTERING_KEYFRAMES: PropertyIndexedKeyframes = {
  opacity: [0, 1],
  transform: ["scale(0.97)", "scale(1)"],
};

/** Web plays the same keyframes itself; see `useWebContentEntering`. */
const nativeContentEntering = isWeb ? undefined : contentEntering;

const contentExiting = new Keyframe({
  0: { opacity: 1, transform: [{ scale: 1 }] },
  100: { opacity: 0, transform: [{ scale: 0.97 }] },
}).duration(100);

/**
 * On web the surface enters through the Web Animations API rather than Reanimated. Reanimated's
 * web path snapshots an element's rect when a custom keyframe ends and, when it cleans the keyframe
 * up 750ms after the start, writes that rect back as inline top/left/width/height. A surface that
 * moved or resized in between — content that grew once its data arrived — snapped back to the old
 * rect and stayed there, clipped or hanging past its anchor. A Web Animation leaves no inline style.
 */
function useWebContentEntering({
  placed,
  surfaceNativeID,
}: {
  placed: boolean;
  surfaceNativeID: string;
}): void {
  useLayoutEffect(() => {
    if (!isWeb || !placed || typeof document === "undefined") return undefined;
    const animation = document
      .getElementById(surfaceNativeID)
      ?.animate(WEB_CONTENT_ENTERING_KEYFRAMES, CONTENT_ENTERING_DURATION_MS);
    return () => animation?.cancel();
  }, [placed, surfaceNativeID]);
}

/**
 * Resolves where an anchored surface sits: measures the anchor, measures the content, and runs
 * the two through `computePosition`. Returns nulls until both measurements have landed, which is
 * why the surface renders off-screen at -9999 rather than at 0,0 on its first frame.
 */
export function useAnchoredPosition({
  open,
  anchorRect,
  anchorRef,
  side,
  align,
  offset,
  scrollable,
  maxHeight,
  flipHorizontal = false,
}: {
  open: boolean;
  anchorRect: Rect | null;
  anchorRef: React.RefObject<View | null>;
  side: Placement;
  align: Alignment;
  offset: number;
  scrollable: boolean;
  maxHeight?: number;
  /**
   * Lets a side placement open on the other side when its own side has no room. The side is
   * chosen at the first placement and held while the surface is open, so content that grows
   * later never moves the surface out from under a pointer travelling toward it.
   */
  flipHorizontal?: boolean;
}) {
  const viewport = useViewportSnapshot();
  const screenWidth = viewport.width;
  const screenHeight = viewport.height;
  const resolvedContentArea = resolveContentArea(viewport);
  const contentAreaX = resolvedContentArea.x;
  const contentAreaWidth = resolvedContentArea.width;
  const contentArea = useMemo(
    () => ({ x: contentAreaX, width: contentAreaWidth }),
    [contentAreaWidth, contentAreaX],
  );
  const [triggerRect, setTriggerRect] = useState<Rect | null>(null);
  const [contentSize, setContentSize] = useState<Size | null>(null);
  const [position, setPosition] = useState<SurfacePosition | null>(null);
  const [actualPlacement, setActualPlacement] = useState<Placement>(side);
  const heldSideRef = useRef<Placement | null>(null);

  const viewportMaxHeight = Math.max(screenHeight - 16, 0);
  const resolvedMaxHeight =
    typeof maxHeight === "number" ? Math.min(maxHeight, viewportMaxHeight) : viewportMaxHeight;

  const visibleContentSize = useMemo(() => {
    if (!contentSize) return null;
    if (!scrollable && typeof maxHeight !== "number") return contentSize;

    return {
      width: contentSize.width,
      height: Math.min(contentSize.height, resolvedMaxHeight),
    };
  }, [contentSize, scrollable, maxHeight, resolvedMaxHeight]);

  useEffect(() => {
    if (!open) {
      setTriggerRect(null);
      setContentSize(null);
      setPosition(null);
      heldSideRef.current = null;
      return undefined;
    }

    if (anchorRect) {
      setTriggerRect(anchorRect);
      return undefined;
    }

    if (!anchorRef.current) {
      setTriggerRect(null);
      return undefined;
    }

    let cancelled = false;

    // The app draws edge-to-edge, so measureInWindow and the full-screen Modal share one
    // coordinate space that starts at the screen top; no status bar offset applies.
    void measureElement(anchorRef.current).then((rect) => {
      if (cancelled) return undefined;
      setTriggerRect(rect);
      return undefined;
    });

    return () => {
      cancelled = true;
    };
    // A resize or pose change moves the anchor and changes the display area, so both repeat.
  }, [anchorRect, anchorRef, open, screenWidth, screenHeight, contentAreaX, contentAreaWidth]);

  useEffect(() => {
    if (!triggerRect || !visibleContentSize) return;

    // measureInWindow and Modal share window coordinates; clamp placement to contentArea so
    // menus opened from bar actions stay clear of the system column.
    const heldSide = heldSideRef.current;
    const result = computePosition({
      triggerRect,
      contentSize: visibleContentSize,
      displayArea: { x: contentAreaX, y: 0, width: contentAreaWidth, height: screenHeight },
      placement: heldSide ?? side,
      alignment: align,
      offset,
      flipHorizontal: flipHorizontal && heldSide === null,
    });
    if (flipHorizontal) heldSideRef.current = result.actualPlacement;

    setPosition(holdSurfaceEdge(result, visibleContentSize.height));
    setActualPlacement(result.actualPlacement);
  }, [
    triggerRect,
    visibleContentSize,
    contentAreaX,
    contentAreaWidth,
    screenHeight,
    side,
    align,
    offset,
    flipHorizontal,
  ]);

  const onContentLayout = useCallback(
    (event: { nativeEvent: { layout: { width: number; height: number } } }) => {
      const { width, height } = event.nativeEvent.layout;
      setContentSize((current) => {
        if (current && current.width === width && current.height === height) return current;
        return { width, height };
      });
    },
    [],
  );

  return {
    position,
    actualPlacement,
    contentSize,
    visibleContentSize,
    resolvedMaxHeight,
    onContentLayout,
    contentArea,
  };
}

export interface AnchoredSurfaceProps {
  open: boolean;
  onClose: () => void;
  onExited?: () => void;
  anchorRect: Rect | null;
  anchorRef: React.RefObject<View | null>;
  side?: Placement;
  align?: Alignment;
  offset?: number;
  width?: number;
  minWidth?: number;
  maxWidth?: number;
  maxHeight?: number;
  fullWidth?: boolean;
  horizontalPadding?: number;
  scrollable?: boolean;
  /** A submenu sits inside its parent's overlay and must not paint a second backdrop. */
  backdrop?: boolean;
  /** See `useAnchoredPosition`. Submenus set it so a flyout near the edge opens on the far side. */
  flipHorizontal?: boolean;
  /**
   * Hover tracking for the surface box, per docs/hover.md: plain View, pointer events, never
   * a Pressable. Web-only by nature, which is all a flyout needs.
   */
  onPointerEnter?: (event: PointerEvent) => void;
  onPointerLeave?: (event: PointerEvent) => void;
  testID?: string;
  keyboardFocusScope?: KeyboardFocusScope;
  children: ReactElement;
}

function buildAnchoredFrameStyle({
  fullWidth,
  horizontalPadding,
  width,
  minWidth,
  maxWidth,
  contentArea,
  hasBoundedHeight,
  resolvedMaxHeight,
  surfacePositionStyle,
  actualPlacement,
  align,
}: {
  fullWidth: boolean;
  horizontalPadding: number;
  width?: number;
  minWidth: number;
  maxWidth?: number;
  contentArea: { x: number; width: number };
  hasBoundedHeight: boolean;
  resolvedMaxHeight: number | undefined;
  surfacePositionStyle: ViewStyle;
  actualPlacement: Placement;
  align: Alignment;
}): StyleProp<ViewStyle> {
  const resolvedWidthStyle: ViewStyle = fullWidth
    ? { width: contentArea.width - horizontalPadding * 2 }
    : fitSurfaceWidth({ width, minWidth, maxWidth }, contentArea.width);
  return [
    resolvedWidthStyle,
    hasBoundedHeight ? { maxHeight: resolvedMaxHeight } : null,
    surfacePositionStyle,
    {
      ...(fullWidth ? { left: contentArea.x + horizontalPadding } : null),
      transformOrigin: getTransformOrigin(actualPlacement, align),
    },
  ];
}

function buildSurfaceExiting(placed: boolean, onExited?: () => void) {
  if (!placed || isWeb || !onExited) return undefined;
  return contentExiting.withCallback((finished) => {
    "worklet";
    if (finished) {
      runOnJS(onExited)();
    }
  });
}

function useFocusFirstMenuItemOnPlace({
  open,
  placed,
  surfaceNativeID,
}: {
  open: boolean;
  placed: boolean;
  surfaceNativeID: string;
}): void {
  useEffect(() => {
    if (!isWeb || !open || !placed || typeof document === "undefined") return undefined;
    const frame = requestAnimationFrame(() => {
      document
        .getElementById(surfaceNativeID)
        ?.querySelector<HTMLElement>('[data-menu-item="true"]:not([data-menu-disabled="true"])')
        ?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, placed, surfaceNativeID]);
}

/**
 * One floating menu surface, positioned against an anchor. The root menu renders one of these
 * against its trigger; every open submenu renders another against the row that opened it.
 */
export function AnchoredSurface({
  open,
  onClose,
  onExited,
  anchorRect,
  anchorRef,
  side = "bottom",
  align = "start",
  offset = 4,
  width,
  minWidth = 180,
  maxWidth,
  maxHeight,
  fullWidth = false,
  horizontalPadding = 16,
  scrollable = false,
  backdrop = true,
  flipHorizontal = false,
  onPointerEnter,
  onPointerLeave,
  testID,
  keyboardFocusScope,
  children,
}: AnchoredSurfaceProps): ReactElement | null {
  const { t } = useTranslation();
  const surfaceNativeID = useId();
  const {
    position,
    actualPlacement,
    visibleContentSize,
    resolvedMaxHeight,
    onContentLayout,
    contentArea,
  } = useAnchoredPosition({
    open,
    anchorRect,
    anchorRef,
    side,
    align,
    offset,
    scrollable,
    maxHeight,
    flipHorizontal,
  });
  const hasBoundedHeight = !scrollable && typeof maxHeight === "number";

  // The surface is placed once both measurements land. Until then it sits off-screen so it can
  // be measured, and it must not animate: an entering animation that ran there would be over
  // before anyone saw the menu. Native remounts the surface on placement so Reanimated's
  // `entering` starts from the final position. Web keeps it mounted and starts its own animation
  // on placement: a remount would mount the content twice per open, running its effects and
  // requests again and dropping its first state.
  const placed = position !== null;
  const surfaceKey = isWeb || placed ? "placed" : "measuring";

  useWebContentEntering({ placed, surfaceNativeID });
  useFocusFirstMenuItemOnPlace({ open, placed, surfaceNativeID });

  const frame = useMemo(() => surfaceFrameStyles(position), [position]);
  const frameStyle = useMemo(
    () =>
      buildAnchoredFrameStyle({
        fullWidth,
        horizontalPadding,
        width,
        minWidth,
        maxWidth,
        contentArea,
        hasBoundedHeight,
        resolvedMaxHeight,
        surfacePositionStyle: frame.surface,
        actualPlacement,
        align,
      }),
    [
      fullWidth,
      horizontalPadding,
      width,
      minWidth,
      maxWidth,
      contentArea,
      hasBoundedHeight,
      resolvedMaxHeight,
      frame.surface,
      actualPlacement,
      align,
    ],
  );

  const scrollViewportStyle = useMemo(
    () => [visibleContentSize ? { height: visibleContentSize.height } : null],
    [visibleContentSize],
  );
  const surfaceDataSet = useMemo(
    () => ({
      menuSurface: "true",
      ...(keyboardFocusScope ? { keyboardScope: keyboardFocusScope } : null),
    }),
    [keyboardFocusScope],
  );

  if (!open) return null;

  const measured = (
    <View
      collapsable={false}
      onLayout={onContentLayout}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      style={hasBoundedHeight ? styles.boundedContent : undefined}
    >
      {children}
    </View>
  );

  return (
    <>
      {backdrop ? (
        <Pressable
          {...{ onContextMenu: onClose }}
          accessibilityRole="button"
          accessibilityLabel={t("menu.backdrop")}
          style={styles.backdrop}
          onPress={onClose}
          testID={testID ? `${testID}-backdrop` : undefined}
        />
      ) : null}
      <View pointerEvents="box-none" style={frame.holder}>
        <FloatingSurface
          key={surfaceKey}
          collapsable={false}
          tabIndex={-1}
          nativeID={surfaceNativeID}
          testID={testID}
          dataSet={surfaceDataSet}
          style={styles.content}
          frameStyle={frameStyle}
          entering={placed ? nativeContentEntering : undefined}
          exiting={buildSurfaceExiting(placed, onExited)}
        >
          {scrollable ? (
            <FloatingScrollView
              bounces={false}
              showsVerticalScrollIndicator
              style={scrollViewportStyle}
              contentContainerStyle={SCROLL_CONTENT_STYLE}
            >
              {measured}
            </FloatingScrollView>
          ) : (
            measured
          )}
        </FloatingSurface>
      </View>
    </>
  );
}

/**
 * The full-screen layer every floating menu surface lives in: a web portal into the overlay
 * root, or a transparent Modal on native. Submenus render inside their parent's layer rather
 * than opening another one, so there is exactly one Modal per menu no matter how deep it goes.
 */
export function MenuOverlay({
  visible,
  onClose,
  restoreFocusRef,
  children,
}: {
  visible: boolean;
  onClose: () => void;
  restoreFocusRef?: RefObject<View | null>;
  children: ReactElement | null;
}): ReactElement | null {
  const floatingLayer = useOverlayLayer("floating");

  const handleOverlayKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return true;
      }

      return navigateMenuKeyboard(event);
    },
    [onClose],
  );
  const overlayHandle = useOverlayRegistration({
    name: "paseo/menu",
    keys: ["Escape"],
    active: visible,
    layer: floatingLayer,
    onKeyDown: handleOverlayKeyDown,
    restoreFocusRef,
  });

  if (!visible) return null;

  const overlay = (
    <OverlayLayerProvider layer={floatingLayer}>
      <View
        {...{
          onContextMenu: (event: { preventDefault?: () => void }) => event.preventDefault?.(),
        }}
        ref={overlayHandle.ref}
        collapsable={false}
        style={[
          styles.overlay,
          isWeb ? styles.overlayWeb : null,
          isWeb ? { zIndex: floatingLayer } : null,
        ]}
      >
        <ActionScope activation={overlayHandle.actionScope}>{children}</ActionScope>
      </View>
    </OverlayLayerProvider>
  );

  if (isWeb && typeof document !== "undefined") {
    return createPortal(overlay, getOverlayRoot());
  }

  return (
    <Modal
      visible={visible}
      transparent
      animationType="none"
      statusBarTranslucent={Platform.OS === "android"}
      onRequestClose={onClose}
    >
      {overlay}
    </Modal>
  );
}

const styles = StyleSheet.create((theme) => ({
  overlay: {
    flex: 1,
  },
  overlayWeb: {
    ...StyleSheet.absoluteFill,
    pointerEvents: "auto" as const,
  },
  backdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  content: {
    backgroundColor: isIOS ? iosGroupColor(theme) : theme.colors.surface1,
    borderWidth: isIOS ? StyleSheet.hairlineWidth : 1,
    borderColor: theme.colors.borderAccent,
    borderRadius: isIOS ? 22 : theme.borderRadius.lg,
    ...(isIOS ? { borderCurve: "continuous" } : {}),
    overflow: "hidden",
    ...theme.shadow.md,
  },
  boundedContent: {
    flexGrow: 1,
    flexShrink: 1,
    minHeight: 0,
  },
}));

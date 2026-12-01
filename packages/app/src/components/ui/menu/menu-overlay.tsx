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
import { isWeb } from "@/constants/platform";
import type { KeyboardFocusScope } from "@/keyboard/actions";
import { getOverlayRoot, OverlayLayerProvider, useOverlayLayer } from "@/lib/overlay-root";
import {
  computePosition,
  fitSurfaceWidth,
  getTransformOrigin,
  holdSurfaceEdge,
  isSameRect,
  isSameSize,
  measureElement,
  readElementRectSync,
  readViewportSize,
  surfaceFrameStyles,
  useAnchorLayoutObserver,
  type Alignment,
  type Placement,
  type Rect,
  type Size,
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
  const [triggerRect, setTriggerRect] = useState<Rect | null>(null);
  const [contentSize, setContentSize] = useState<Size | null>(null);
  const [viewportSize, setViewportSize] = useState<Size>(() => readViewportSize());
  const [heldSide, setHeldSide] = useState<Placement | null>(null);
  const openRef = useRef(open);
  useLayoutEffect(() => {
    openRef.current = open;
  });

  const visibleContentSize = useMemo(() => {
    if (!contentSize) return null;
    if (!scrollable) return contentSize;

    const viewportMaxHeight = Math.max(viewportSize.height - 16, 0);
    const resolvedMaxHeight =
      typeof maxHeight === "number" ? Math.min(maxHeight, viewportMaxHeight) : viewportMaxHeight;

    return {
      width: contentSize.width,
      height: Math.min(contentSize.height, resolvedMaxHeight),
    };
  }, [contentSize, scrollable, maxHeight, viewportSize.height]);

  useEffect(() => {
    if (!open) {
      setTriggerRect(null);
      setContentSize(null);
      setHeldSide(null);
      return undefined;
    }

    const nextViewport = readViewportSize();
    setViewportSize((current) => (isSameSize(current, nextViewport) ? current : nextViewport));

    if (anchorRect) {
      setTriggerRect(anchorRect);
      return undefined;
    }

    if (!anchorRef.current) {
      setTriggerRect(null);
      return undefined;
    }

    const syncRect = readElementRectSync(anchorRef.current);
    if (syncRect) {
      setTriggerRect((current) => (isSameRect(current, syncRect) ? current : syncRect));
      return undefined;
    }

    let cancelled = false;

    // The app draws edge-to-edge, so measureInWindow and the full-screen Modal share one
    // coordinate space that starts at the screen top; no status bar offset applies.
    void measureElement(anchorRef.current).then((rect) => {
      if (cancelled) return undefined;
      setTriggerRect((current) => (isSameRect(current, rect) ? current : rect));
      return undefined;
    });

    return () => {
      cancelled = true;
    };
  }, [anchorRect, anchorRef, open]);

  const syncAnchorLayout = useCallback(() => {
    if (!openRef.current) return;
    const nextViewport = readViewportSize();
    setViewportSize((current) => (isSameSize(current, nextViewport) ? current : nextViewport));
    if (anchorRect || !anchorRef.current) return;
    const syncRect = readElementRectSync(anchorRef.current);
    if (syncRect) {
      if (syncRect.width === 0 && syncRect.height === 0) return;
      setTriggerRect((current) => (isSameRect(current, syncRect) ? current : syncRect));
      return;
    }
    void measureElement(anchorRef.current).then((rect) => {
      if (!openRef.current) return undefined;
      setTriggerRect((current) => (isSameRect(current, rect) ? current : rect));
      return undefined;
    });
  }, [anchorRect, anchorRef]);

  useAnchorLayoutObserver({
    enabled: open,
    anchorRef,
    onLayoutChange: syncAnchorLayout,
    sync: true,
  });

  const placementResult = useMemo(() => {
    if (!triggerRect || !visibleContentSize) return null;
    // measureInWindow and Modal both use full-screen coordinates, so the display area starts at 0.
    const result = computePosition({
      triggerRect,
      contentSize: visibleContentSize,
      displayArea: { x: 0, y: 0, width: viewportSize.width, height: viewportSize.height },
      placement: heldSide ?? side,
      alignment: align,
      offset,
      flipHorizontal: flipHorizontal && heldSide === null,
    });
    return {
      position: holdSurfaceEdge(result, visibleContentSize.height),
      actualPlacement: result.actualPlacement,
    };
  }, [
    triggerRect,
    visibleContentSize,
    viewportSize.width,
    viewportSize.height,
    heldSide,
    side,
    align,
    offset,
    flipHorizontal,
  ]);

  // Lock the flyout side once after initial placement so content growth cannot jump across the pointer.
  useLayoutEffect(() => {
    if (flipHorizontal && heldSide === null && placementResult) {
      setHeldSide(placementResult.actualPlacement);
    }
  }, [flipHorizontal, heldSide, placementResult]);

  const position = placementResult?.position ?? null;
  const actualPlacement = placementResult?.actualPlacement ?? side;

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
    viewportWidth: viewportSize.width,
    onContentLayout,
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
  const { position, actualPlacement, visibleContentSize, viewportWidth, onContentLayout } =
    useAnchoredPosition({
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

  // The surface is placed once both measurements land. Until then it sits off-screen so it can
  // be measured, and it must not animate: an entering animation that ran there would be over
  // before anyone saw the menu. Remounting on placement starts the native animation from the
  // final position; web starts its own animation on placement.
  const placed = position !== null;

  useWebContentEntering({ placed, surfaceNativeID });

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

  const frame = useMemo(() => surfaceFrameStyles(position), [position]);
  const frameStyle = useMemo<StyleProp<ViewStyle>>(() => {
    const resolvedWidthStyle: ViewStyle = fullWidth
      ? { width: viewportWidth - horizontalPadding * 2 }
      : fitSurfaceWidth({ width, minWidth, maxWidth }, viewportWidth);
    return [
      resolvedWidthStyle,
      frame.surface,
      {
        ...(fullWidth ? { left: horizontalPadding } : null),
        transformOrigin: getTransformOrigin(actualPlacement, align),
      },
    ];
  }, [
    fullWidth,
    horizontalPadding,
    width,
    minWidth,
    maxWidth,
    viewportWidth,
    frame.surface,
    actualPlacement,
    align,
  ]);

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
          key={placed ? "placed" : "measuring"}
          collapsable={false}
          tabIndex={-1}
          nativeID={surfaceNativeID}
          testID={testID}
          dataSet={surfaceDataSet}
          style={styles.content}
          frameStyle={frameStyle}
          entering={placed ? nativeContentEntering : undefined}
          exiting={
            !placed || isWeb || !onExited
              ? undefined
              : contentExiting.withCallback((finished) => {
                  "worklet";
                  if (finished) {
                    runOnJS(onExited)();
                  }
                })
          }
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
  const setOverlayScope = useOverlayRegistration({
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
        ref={setOverlayScope}
        collapsable={false}
        style={[
          styles.overlay,
          isWeb ? styles.overlayWeb : null,
          isWeb ? { zIndex: floatingLayer } : null,
        ]}
      >
        {children}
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
    backgroundColor: theme.colors.surface1,
    borderWidth: 1,
    borderColor: theme.colors.borderAccent,
    borderRadius: theme.borderRadius.lg,
    overflow: "hidden",
    ...theme.shadow.md,
  },
}));

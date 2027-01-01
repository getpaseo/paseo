import { useCallback, useMemo, useRef, useState } from "react";
import {
  View,
  type LayoutChangeEvent,
  type NativeSyntheticEvent,
  type PointerEvent,
  type ViewProps,
  type ViewStyle,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { ViewportTransform } from "./geometry";
import { ViewportToolbar } from "./toolbar";
import type { ZoomableViewportProps } from "./types";
import {
  DEFAULT_MAX_SCALE,
  DEFAULT_MIN_SCALE,
  isDoubleClick,
  useDesktopViewport,
  type TimedClick,
} from "./use-desktop-viewport";

const DRAG_THRESHOLD_PX = 3;
const LINE_WHEEL_PX = 16;

// Matches `DesktopWheelEventData` published by `@react-native-gpui/core/types.d.ts`.
interface GpuiWheelEventData {
  readonly deltaY: number;
  readonly deltaMode: 0 | 1;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly isPinch: boolean;
  readonly offsetX: number;
  readonly offsetY: number;
}

// Matches `DesktopContextMenuEventData` published by `@react-native-gpui/core/types.d.ts`.
interface GpuiContextMenuEventData {
  readonly pageX: number;
  readonly pageY: number;
}

type GpuiWheelHandler = (event: NativeSyntheticEvent<GpuiWheelEventData>) => void;
type GpuiContextMenuHandler = (event: NativeSyntheticEvent<GpuiContextMenuEventData>) => void;

interface ActiveDrag {
  startPageX: number;
  startPageY: number;
  startTransform: ViewportTransform;
  moved: boolean;
}

export function ZoomableViewport({
  contentSize,
  children,
  actions = [],
  accessibilityLabel,
  fit,
  maxScale = DEFAULT_MAX_SCALE,
  minScale = DEFAULT_MIN_SCALE,
  onContentContextMenu,
  onPressOutsideContent,
  style,
  testID,
  wheelActivation = "modifier",
}: ZoomableViewportProps) {
  const {
    setViewport,
    fittedContent,
    transform,
    snapshotTransform,
    reset,
    zoomByWheel,
    zoomIn,
    zoomOut,
    panFrom,
    isPointInsideContent,
    canPan,
    canPanAtCurrentTransform,
  } = useDesktopViewport({ contentSize, fit, maxScale, minScale });

  const canvasRef = useRef<View | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const dragRef = useRef<ActiveDrag | null>(null);
  const lastClickRef = useRef<TimedClick | null>(null);

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { width, height } = event.nativeEvent.layout;
      if (width > 0 && height > 0) setViewport({ width, height });
    },
    [setViewport],
  );

  const handleWheel = useCallback<GpuiWheelHandler>(
    (event) => {
      const native = event.nativeEvent;
      const hasModifier = native.ctrlKey || native.metaKey || native.isPinch;
      if (wheelActivation === "modifier" && !hasModifier) return;
      event.preventDefault();
      const pixelDeltaY = native.deltaMode === 1 ? native.deltaY * LINE_WHEEL_PX : native.deltaY;
      zoomByWheel(pixelDeltaY, { x: native.offsetX, y: native.offsetY });
    },
    [wheelActivation, zoomByWheel],
  );

  const handlePointerDown = useCallback(
    (event: PointerEvent) => {
      const native = event.nativeEvent;
      if (native.button !== 0) return;
      dragRef.current = {
        startPageX: native.pageX,
        startPageY: native.pageY,
        startTransform: snapshotTransform(),
        moved: false,
      };
      if (canPanAtCurrentTransform()) {
        setIsDragging(true);
      }
    },
    [canPanAtCurrentTransform, snapshotTransform],
  );

  const handlePointerMove = useCallback(
    (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      const native = event.nativeEvent;
      const dx = native.pageX - drag.startPageX;
      const dy = native.pageY - drag.startPageY;
      if (!drag.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
        drag.moved = true;
      }
      if (!drag.moved) return;
      panFrom(drag.startTransform, { x: dx, y: dy });
    },
    [panFrom],
  );

  const handlePointerUp = useCallback(
    (event: PointerEvent) => {
      const drag = dragRef.current;
      dragRef.current = null;
      setIsDragging(false);
      if (!drag || drag.moved) return;

      const native = event.nativeEvent;
      const point = { x: native.offsetX, y: native.offsetY };
      if (!isPointInsideContent(point)) {
        lastClickRef.current = null;
        onPressOutsideContent?.();
        return;
      }

      const current: TimedClick = { time: Date.now(), x: point.x, y: point.y };
      if (isDoubleClick(lastClickRef.current, current)) {
        lastClickRef.current = null;
        reset();
      } else {
        lastClickRef.current = current;
      }
    },
    [isPointInsideContent, onPressOutsideContent, reset],
  );

  const handlePointerCancel = useCallback(() => {
    dragRef.current = null;
    setIsDragging(false);
  }, []);

  const canvasStyle = useMemo(() => {
    let cursor = "default";
    if (canPan) {
      cursor = isDragging ? "grabbing" : "grab";
    }
    return [styles.canvas, { cursor: cursor as ViewStyle["cursor"] }];
  }, [canPan, isDragging]);

  const frameStyle = useMemo(
    () => [
      styles.contentFrame,
      {
        width: fittedContent?.width ?? 0,
        height: fittedContent?.height ?? 0,
        transform: [{ translateX: transform.x }, { translateY: transform.y }],
      },
    ],
    [fittedContent, transform.x, transform.y],
  );

  const contentStyle = useMemo(
    () => [styles.content, { transform: [{ scale: transform.scale }] }],
    [transform.scale],
  );

  const handleContextMenu = useCallback<GpuiContextMenuHandler>(
    (event) => {
      if (!onContentContextMenu) return;
      const { pageX, pageY } = event.nativeEvent;
      const canvas = canvasRef.current;
      if (!canvas?.measureInWindow) return;
      canvas.measureInWindow((canvasX, canvasY) => {
        if (!Number.isFinite(canvasX) || !Number.isFinite(canvasY)) return;
        if (!isPointInsideContent({ x: pageX - canvasX, y: pageY - canvasY })) return;
        event.preventDefault?.();
        event.stopPropagation?.();
        onContentContextMenu({ pageX, pageY });
      });
    },
    [isPointInsideContent, onContentContextMenu],
  );

  // GPUI's desktop View delivers `onWheel` and `onContextMenu`, which core React Native ViewProps do not list.
  const desktopEventProps = useMemo(
    () =>
      ({
        onWheel: handleWheel,
        onContextMenu: onContentContextMenu ? handleContextMenu : undefined,
      }) satisfies {
        onWheel: GpuiWheelHandler;
        onContextMenu: GpuiContextMenuHandler | undefined;
      } as ViewProps,
    [handleContextMenu, handleWheel, onContentContextMenu],
  );

  return (
    <View onLayout={handleLayout} style={[styles.root, style]} testID={testID}>
      <View
        ref={canvasRef}
        accessibilityLabel={accessibilityLabel}
        accessibilityRole={accessibilityLabel ? "image" : undefined}
        onPointerCancel={handlePointerCancel}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        pointerEvents="box-only"
        style={canvasStyle}
        testID={testID ? `${testID}-canvas` : undefined}
        {...desktopEventProps}
      >
        {fittedContent ? (
          <View style={frameStyle}>
            <View style={contentStyle}>{children}</View>
          </View>
        ) : null}
      </View>
      <ViewportToolbar
        actions={actions}
        maxScale={maxScale}
        minScale={minScale}
        onReset={reset}
        onZoomIn={zoomIn}
        onZoomOut={zoomOut}
        scale={transform.scale}
        visible
      />
    </View>
  );
}

const styles = StyleSheet.create(() => ({
  root: { flex: 1, minHeight: 0, overflow: "hidden", position: "relative" },
  canvas: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  contentFrame: { flexShrink: 0 },
  content: { width: "100%", height: "100%" },
}));

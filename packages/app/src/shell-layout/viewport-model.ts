import type { EdgeInsets } from "react-native-safe-area-context";
import {
  resolveSafeAreaInsets,
  resolveTopBand,
  type TopBand,
  type WindowLayout,
  type WindowLayoutRect,
} from "@/window-layout/model";
import type {
  ContentArea,
  NativeWindowGeometryEvent,
  ViewportChromeObstruction,
  ViewportSnapshot,
} from "./types";

/** Below 600pt sidebars overlay the workspace; at or above 600pt they can dock. */
export const COMPACT_VIEWPORT_MAX_WIDTH = 600;

/** Minimum center column width preserved when clamping a docked leading sidebar. */
export const MIN_DESKTOP_CENTER_WIDTH = 400;

/** Minimum viewport width at which desktop inline sidebar workspace renaming is enabled. */
export const INLINE_WORKSPACE_RENAME_MIN_WIDTH = 992;

export const ZERO_SAFE_AREA_INSETS: Readonly<EdgeInsets> = Object.freeze({
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
});

const EMPTY_RECTS: readonly WindowLayoutRect[] = Object.freeze([]);

export function isCompactViewportWidth(width: number): boolean {
  return width < COMPACT_VIEWPORT_MAX_WIDTH;
}

export interface HorizontalPadding {
  readonly left: number;
  readonly right: number;
}

export function resolveContentArea(
  viewport: Pick<ViewportSnapshot, "width" | "safeArea">,
): ContentArea {
  return {
    x: viewport.safeArea.left,
    width: Math.max(0, viewport.width - viewport.safeArea.left - viewport.safeArea.right),
  };
}

export function resolveContentAreaPadding(
  viewport: Pick<ViewportSnapshot, "width" | "safeArea">,
): HorizontalPadding {
  const contentArea = resolveContentArea(viewport);
  return {
    left: contentArea.x,
    right: Math.max(0, viewport.width - contentArea.x - contentArea.width),
  };
}

export function isPhoneShell(viewport: Pick<ViewportSnapshot, "width" | "safeArea">): boolean {
  return isCompactViewportWidth(resolveContentArea(viewport).width);
}

export interface FallbackWindowDimensions {
  readonly width: number;
  readonly height: number;
  readonly fontScale: number;
}

export interface NativeViewportResolution {
  readonly snapshot: ViewportSnapshot;
  readonly windowLayout: WindowLayout | null;
}

export function buildViewportSnapshotFromNative(input: {
  nativeEvent: NativeWindowGeometryEvent | null;
  fallbackWindow: FallbackWindowDimensions;
  fallbackInsets: EdgeInsets;
}): NativeViewportResolution {
  const { nativeEvent, fallbackWindow, fallbackInsets } = input;
  if (!nativeEvent || nativeEvent.bounds.width <= 0 || nativeEvent.bounds.height <= 0) {
    return {
      windowLayout: null,
      snapshot: {
        width: fallbackWindow.width,
        height: fallbackWindow.height,
        safeArea: fallbackInsets,
        topBand: null,
        divisions: EMPTY_RECTS,
        verticalBarEdge: "none",
        verticalBar: null,
        occlusions: EMPTY_RECTS,
        fontScale: fallbackWindow.fontScale,
        windowLayout: null,
      },
    };
  }

  const systemInsets = nativeEvent.safeAreaInsets ?? fallbackInsets;
  const resolvedInsets = resolveSafeAreaInsets(systemInsets, nativeEvent);
  const topBand = resolveTopBand(systemInsets.top, nativeEvent);
  const fontScale =
    typeof nativeEvent.fontScale === "number" && nativeEvent.fontScale > 0
      ? nativeEvent.fontScale
      : fallbackWindow.fontScale;

  return {
    windowLayout: nativeEvent,
    snapshot: {
      width: nativeEvent.bounds.width,
      height: nativeEvent.bounds.height,
      safeArea: resolvedInsets,
      topBand,
      divisions: nativeEvent.divisions,
      verticalBarEdge: nativeEvent.verticalBarEdge,
      verticalBar: nativeEvent.verticalBar,
      occlusions: nativeEvent.occlusions ?? EMPTY_RECTS,
      fontScale,
      windowLayout: nativeEvent,
    },
  };
}

export function buildChromeObstructionOcclusions(
  width: number,
  obstruction: ViewportChromeObstruction | null | undefined,
): readonly WindowLayoutRect[] {
  if (!obstruction || (obstruction.topLeft === null && obstruction.topRight === null)) {
    return EMPTY_RECTS;
  }
  const rects: WindowLayoutRect[] = [];
  if (obstruction.topLeft !== null) {
    rects.push({
      x: 0,
      y: 0,
      width: obstruction.topLeft.width,
      height: obstruction.topLeft.height,
    });
  }
  if (obstruction.topRight !== null) {
    rects.push({
      x: Math.max(0, width - obstruction.topRight.width),
      y: 0,
      width: obstruction.topRight.width,
      height: obstruction.topRight.height,
    });
  }
  return rects;
}

export function buildViewportSnapshotFromWeb(input: {
  width: number;
  height: number;
  fontScale: number;
  safeArea: EdgeInsets;
  chromeObstruction?: ViewportChromeObstruction | null;
  zeroTopInset?: boolean;
}): ViewportSnapshot {
  const safeArea =
    input.zeroTopInset && input.safeArea.top !== 0 ? { ...input.safeArea, top: 0 } : input.safeArea;

  return {
    width: input.width,
    height: input.height,
    safeArea,
    topBand: null,
    divisions: EMPTY_RECTS,
    verticalBarEdge: "none",
    verticalBar: null,
    occlusions: buildChromeObstructionOcclusions(input.width, input.chromeObstruction),
    fontScale: input.fontScale,
  };
}

function areInsetsEqual(a: Readonly<EdgeInsets>, b: Readonly<EdgeInsets>): boolean {
  return a.top === b.top && a.right === b.right && a.bottom === b.bottom && a.left === b.left;
}

function areRectsEqual(a: WindowLayoutRect | null, b: WindowLayoutRect | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function areRectArraysEqual(
  a: readonly WindowLayoutRect[],
  b: readonly WindowLayoutRect[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (!areRectsEqual(a[index], b[index])) return false;
  }
  return true;
}

function areTopBandsEqual(a: TopBand | null, b: TopBand | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.top !== b.top) return false;
  if (a.trailingObstruction === b.trailingObstruction) return true;
  if (!a.trailingObstruction || !b.trailingObstruction) return false;
  return (
    a.trailingObstruction.width === b.trailingObstruction.width &&
    a.trailingObstruction.height === b.trailingObstruction.height
  );
}

function areNativeBarsEqual(a: NativeWindowGeometryEvent, b: NativeWindowGeometryEvent): boolean {
  if (a.verticalBarEdge !== b.verticalBarEdge) return false;
  if (!areRectsEqual(a.verticalBar, b.verticalBar)) return false;
  if ((a.bottomClearance ?? null) !== (b.bottomClearance ?? null)) return false;
  return areRectsEqual(a.topBar ?? null, b.topBar ?? null);
}

export function areNativeGeometryEventsEqual(
  a: NativeWindowGeometryEvent | null,
  b: NativeWindowGeometryEvent | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (!areRectsEqual(a.bounds, b.bounds)) return false;
  if (!areNativeBarsEqual(a, b)) return false;
  if ((a.fontScale ?? null) !== (b.fontScale ?? null)) return false;
  if (!areOptionalInsetsEqual(a.safeAreaInsets ?? null, b.safeAreaInsets ?? null)) return false;
  if (!areRectArraysEqual(a.occlusions ?? EMPTY_RECTS, b.occlusions ?? EMPTY_RECTS)) return false;
  return areRectArraysEqual(a.divisions, b.divisions);
}

function areOptionalInsetsEqual(
  a: Readonly<EdgeInsets> | null,
  b: Readonly<EdgeInsets> | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return areInsetsEqual(a, b);
}

export function areViewportSnapshotsEqual(a: ViewportSnapshot, b: ViewportSnapshot): boolean {
  if (a === b) return true;
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.fontScale === b.fontScale &&
    a.verticalBarEdge === b.verticalBarEdge &&
    areInsetsEqual(a.safeArea, b.safeArea) &&
    areTopBandsEqual(a.topBand, b.topBand) &&
    areRectsEqual(a.verticalBar, b.verticalBar) &&
    areRectArraysEqual(a.divisions, b.divisions) &&
    areRectArraysEqual(a.occlusions, b.occlusions)
  );
}

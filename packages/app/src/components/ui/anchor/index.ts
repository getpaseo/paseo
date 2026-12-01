export {
  computePosition,
  fitSurfaceWidth,
  getTransformOrigin,
  holdSurfaceEdge,
  isSameHostSurfacePosition,
  isSameRect,
  isSameSize,
  measureElement,
  surfaceFrameStyles,
  toHostSurfacePosition,
  type Alignment,
  type HostSurfacePosition,
  type Placement,
  type Rect,
  type Size,
  type SurfacePosition,
  type SurfaceWidth,
} from "./internal/placement";
export {
  readElementRectSync,
  readViewportSize,
  useAnchorLayoutObserver,
  type AnchorLayoutObserverOptions,
  type AnchorTarget,
} from "./internal/observe-layout";
export {
  useAnchorGeometry,
  type AnchorGeometry,
  type UseAnchorGeometryOptions,
} from "./internal/use-anchor-geometry";

import { MIN_TREE_RAIL_WIDTH } from "@/stores/panel-store";

const MIN_CONTENT_WIDTH = 240;

export function resolveVisibleTreeRailWidth(
  requestedWidth: number,
  containerWidth: number,
  minimumWidth?: number,
): number {
  "worklet";
  // Not a parameter default: a worklet binds the values it captures inside its body, after
  // defaults have been evaluated, so on the UI thread the constant would not exist yet.
  const floor = minimumWidth ?? MIN_TREE_RAIL_WIDTH;
  const maximumVisibleWidth = Math.max(floor, containerWidth - MIN_CONTENT_WIDTH);
  return Math.min(Math.max(floor, Math.min(600, requestedWidth)), maximumVisibleWidth);
}

export function acceptTreeRailContainerMeasurement(
  currentWidth: number,
  measuredWidth: number,
): number {
  return measuredWidth > 0 ? measuredWidth : currentWidth;
}

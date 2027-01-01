export type ResizeHandleInteraction = "web-pointer" | "native-pointer" | "touch";

/**
 * Selects how the resize bar is hit-tested and dragged: thin pointer bar with DOM events on a
 * fine-pointer web target, thin pointer bar with gesture pan on a fine-pointer non-web target, and a
 * wide touch target with a grip pill otherwise.
 */
export function resolveResizeHandleInteraction({
  finePointer,
  isWeb,
}: {
  finePointer: boolean;
  isWeb: boolean;
}): ResizeHandleInteraction {
  if (!finePointer) return "touch";
  return isWeb ? "web-pointer" : "native-pointer";
}

/** The cursor over a divider: the axis the divider resizes along. */
export function resolveResizeHandleCursor(direction: "horizontal" | "vertical") {
  return direction === "horizontal" ? "col-resize" : "row-resize";
}

export function getMenuSheetBottomPadding(input: {
  safeAreaBottom: number;
  breathingRoom: number;
}): number {
  return input.safeAreaBottom + input.breathingRoom;
}

export function resolveSheetCanvasScrollContentHeight(input: {
  frameHeight: number;
  scrollLayoutHeight: number;
  scrollContentHeight: number;
}): number {
  const nonScrollHeight = Math.max(0, input.frameHeight - input.scrollLayoutHeight);
  return nonScrollHeight + Math.max(0, input.scrollContentHeight);
}

export function resolveSheetCanvasStaticContentHeight(input: {
  headerHeight: number;
  staticHeight: number;
  safeAreaBottom: number;
}): number {
  return (
    Math.max(0, input.headerHeight) +
    Math.max(0, input.staticHeight) +
    Math.max(0, input.safeAreaBottom)
  );
}

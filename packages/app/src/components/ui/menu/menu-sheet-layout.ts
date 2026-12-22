export function getMenuSheetBottomPadding(input: {
  safeAreaBottom: number;
  breathingRoom: number;
}): number {
  return input.safeAreaBottom + input.breathingRoom;
}

export function resolveSheetCanvasScrollContentHeight(input: {
  frameHeight: number;
  bodyHeight: number;
  contentEndY: number;
  scrollLayoutHeight: number;
  scrollContentHeight: number;
  intrinsicScrollHeight: boolean;
  measuring: boolean;
}): { height: number; intrinsicScrollHeight: boolean } {
  const hostChrome = Math.max(0, input.frameHeight - input.bodyHeight);
  // Measure at maxHeight first: when the plugin tree stops short of the host body (for example a
  // fixed-height ScrollView), its laid-out height (`contentEndY`) already includes the exact
  // viewport height it chose, so adding scrollContentHeight would create dead space below it.
  // Choose the sizing mode only during a measure pass. After the sheet starts resizing, the
  // content end and body height can arrive in separate layout callbacks.
  const bodyTruncated = input.contentEndY > 0 && input.bodyHeight - input.contentEndY > 1;
  const intrinsic = input.measuring ? bodyTruncated : input.intrinsicScrollHeight;
  if (intrinsic) {
    return {
      height: hostChrome + Math.max(0, input.contentEndY),
      intrinsicScrollHeight: true,
    };
  }
  const nonScrollHeight = Math.max(0, input.frameHeight - input.scrollLayoutHeight);
  return {
    height: nonScrollHeight + Math.max(0, input.scrollContentHeight),
    intrinsicScrollHeight: false,
  };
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

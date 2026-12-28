/** Tells a rendered `ScrollView` that a drag began or ended. The browser build never reports one. */
export function dispatchScrollDrag(
  scroller: HTMLElement,
  eventName: "onScrollBeginDrag" | "onScrollEndDrag",
) {
  const fiberKey = Object.keys(scroller).find((key) => key.startsWith("__reactFiber$"));
  if (!fiberKey) throw new Error("Expected React fiber on scroller element");
  let fiber = (
    scroller as unknown as Record<
      string,
      { return?: unknown; memoizedProps?: Record<string, unknown> }
    >
  )[fiberKey];
  while (fiber) {
    const handler = fiber.memoizedProps?.[eventName];
    if (typeof handler === "function") {
      handler({
        nativeEvent: {
          contentOffset: { x: scroller.scrollLeft, y: scroller.scrollTop },
          contentSize: { width: scroller.scrollWidth, height: scroller.scrollHeight },
          layoutMeasurement: { width: scroller.clientWidth, height: scroller.clientHeight },
        },
        timeStamp: Date.now(),
      });
      return;
    }
    fiber = fiber.return as typeof fiber;
  }
  throw new Error(`Expected ${eventName} handler in ScrollView fiber tree`);
}

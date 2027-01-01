export interface MeasurableNode {
  measureInWindow(callback: (x: number, y: number, width: number, height: number) => void): void;
}

interface ScrollableOptionContainer {
  scrollTo(options: { y?: number; animated?: boolean }): void;
  getNativeScrollRef?(): unknown;
  getInnerViewRef?(): unknown;
}

interface MeasuredVerticalRect {
  y: number;
  height: number;
}

function isMeasurableNode(value: unknown): value is MeasurableNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<MeasurableNode>).measureInWindow === "function"
  );
}

function isScrollableContainer(value: unknown): value is ScrollableOptionContainer {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<ScrollableOptionContainer>).scrollTo === "function"
  );
}

function measureVerticalRect(node: MeasurableNode): MeasuredVerticalRect | null {
  let measured: MeasuredVerticalRect | null = null;
  node.measureInWindow((_x, y, _width, height) => {
    measured = { y, height };
  });
  return measured;
}

/**
 * Computes the target vertical scroll offset that brings `rowRect` inside `containerRect`
 * with minimal movement, using `innerRect.y` to read the live scroll offset without waiting
 * on throttled `onScroll` state sync.
 */
export function computeScrollOffsetToRevealOption(
  rowRect: MeasuredVerticalRect,
  containerRect: MeasuredVerticalRect,
  innerRect: Pick<MeasuredVerticalRect, "y">,
): number | null {
  if (containerRect.height <= 0 || rowRect.height <= 0) {
    return null;
  }

  const currentScrollY = Math.max(0, containerRect.y - innerRect.y);
  const rowTop = rowRect.y;
  const rowBottom = rowRect.y + rowRect.height;
  const containerTop = containerRect.y;
  const containerBottom = containerRect.y + containerRect.height;

  if (rowBottom > containerBottom) {
    return Math.max(0, currentScrollY + (rowBottom - containerBottom));
  }
  if (rowTop < containerTop) {
    return Math.max(0, currentScrollY - (containerTop - rowTop));
  }
  return null;
}

export interface ActiveOptionScroller {
  register(optionId: string, node: unknown): void;
  scrollIntoView(scrollRef: { current: unknown }, optionId: string | undefined): void;
}

export function createActiveOptionScroller(): ActiveOptionScroller {
  const optionNodes = new Map<string, MeasurableNode>();

  return {
    register(optionId, node) {
      if (isMeasurableNode(node)) {
        optionNodes.set(optionId, node);
      } else {
        optionNodes.delete(optionId);
      }
    },

    scrollIntoView(scrollRef, optionId) {
      if (!optionId) return;
      const row = optionNodes.get(optionId);
      const scrollView = scrollRef.current;
      if (!row || !isScrollableContainer(scrollView)) return;

      const containerNode = scrollView.getNativeScrollRef?.();
      const innerNode = scrollView.getInnerViewRef?.();
      if (!isMeasurableNode(containerNode) || !isMeasurableNode(innerNode)) return;

      const rowRect = measureVerticalRect(row);
      const containerRect = measureVerticalRect(containerNode);
      const innerRect = measureVerticalRect(innerNode);
      if (!rowRect || !containerRect || !innerRect) return;

      const nextY = computeScrollOffsetToRevealOption(rowRect, containerRect, innerRect);
      if (nextY === null) return;
      scrollView.scrollTo({ y: nextY, animated: false });
    },
  };
}

const activeOptionScroller = createActiveOptionScroller();

export function registerActiveOptionNode(optionId: string, node: unknown): void {
  activeOptionScroller.register(optionId, node);
}

export function scrollActiveOptionIntoView(
  scrollRef: { current: unknown },
  optionId: string | undefined,
): void {
  activeOptionScroller.scrollIntoView(scrollRef, optionId);
}

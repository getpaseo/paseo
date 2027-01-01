function resolveScrollableElement(target: unknown): HTMLElement | null {
  if (typeof HTMLElement === "undefined" || !target || typeof target !== "object") {
    return null;
  }
  if (target instanceof HTMLElement) {
    return target;
  }
  const getScrollableNode = Reflect.get(target, "getScrollableNode");
  if (typeof getScrollableNode === "function") {
    const node = getScrollableNode.call(target);
    return node instanceof HTMLElement ? node : null;
  }
  return null;
}

export function registerActiveOptionNode(_optionId: string, _node: unknown): void {}

export function scrollActiveOptionIntoView(
  scrollRef: { current: unknown },
  optionId: string | undefined,
): void {
  if (!optionId || typeof document === "undefined") return;
  const row = document.getElementById(optionId);
  const container = resolveScrollableElement(scrollRef.current);
  if (!row || !container) return;

  const rowRect = row.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();
  if (containerRect.height <= 0 || rowRect.height <= 0) return;

  if (rowRect.bottom > containerRect.bottom) {
    container.scrollTop += rowRect.bottom - containerRect.bottom;
  } else if (rowRect.top < containerRect.top) {
    container.scrollTop -= containerRect.top - rowRect.top;
  }
}

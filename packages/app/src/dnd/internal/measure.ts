import type { WindowRect } from "../types";
import type { MeasuredTargetRect, ScrollContainerMetrics } from "./types";

interface DomLikeElement {
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
  parentElement?: DomLikeElement | null;
  contains?: (other: unknown) => boolean;
  scrollLeft?: number;
  scrollTop?: number;
  clientWidth?: number;
  clientHeight?: number;
  scrollWidth?: number;
  scrollHeight?: number;
}

interface MeasureInWindowHost {
  measureInWindow: (
    callback: (x: number, y: number, width: number, height: number) => void,
  ) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isDomElement(value: unknown): value is DomLikeElement {
  return isRecord(value) && typeof value.getBoundingClientRect === "function";
}

function isMeasureHost(value: unknown): value is MeasureInWindowHost {
  return isRecord(value) && typeof value.measureInWindow === "function";
}

export function unwrapDomOrMeasurableNode(node: unknown): unknown {
  if (!isRecord(node)) return node;
  if (typeof node.getScrollableNode === "function") {
    const inner = (node.getScrollableNode as () => unknown)();
    if (inner) return inner;
  }
  if (typeof node.getNativeScrollRef === "function") {
    const inner = (node.getNativeScrollRef as () => unknown)();
    if (inner) return inner;
  }
  return node;
}

export function nodeContainsNode(ancestor: unknown, descendant: unknown): boolean | null {
  const a = unwrapDomOrMeasurableNode(ancestor);
  const b = unwrapDomOrMeasurableNode(descendant);
  if (!isDomElement(a) || !isDomElement(b) || typeof a.contains !== "function") return null;
  return a !== b && a.contains(b);
}

export function readDomScrollMetrics(
  node: unknown,
  axis: "vertical" | "horizontal",
): ScrollContainerMetrics | null {
  const el = unwrapDomOrMeasurableNode(node);
  if (!isDomElement(el)) return null;
  const scrollOffset = axis === "vertical" ? el.scrollTop : el.scrollLeft;
  const viewportSize = axis === "vertical" ? el.clientHeight : el.clientWidth;
  const contentSize = axis === "vertical" ? el.scrollHeight : el.scrollWidth;
  if (
    typeof scrollOffset !== "number" ||
    typeof viewportSize !== "number" ||
    typeof contentSize !== "number"
  ) {
    return null;
  }
  return { scrollOffset, viewportSize, contentSize };
}

function isValidRect(rect: WindowRect): boolean {
  return (
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

export type MeasureNodeFn = (
  node: unknown,
) => MeasuredTargetRect | Promise<MeasuredTargetRect | null> | null;

export function measureNodeInWindow(
  node: unknown,
): MeasuredTargetRect | Promise<MeasuredTargetRect | null> | null {
  const unwrapped = unwrapDomOrMeasurableNode(node);
  if (isDomElement(unwrapped)) {
    const b = unwrapped.getBoundingClientRect();
    const rect: WindowRect = { x: b.left, y: b.top, width: b.width, height: b.height };
    if (!isValidRect(rect)) return null;
    let depth = 0;
    let parent = unwrapped.parentElement;
    while (parent) {
      depth += 1;
      parent = parent.parentElement;
    }
    return { rect, depth };
  }

  let host: MeasureInWindowHost | null = null;
  if (isMeasureHost(unwrapped)) host = unwrapped;
  else if (isMeasureHost(node)) host = node;
  if (!host) return null;

  return new Promise((resolve) => {
    host.measureInWindow((x, y, width, height) => {
      const rect: WindowRect = { x, y, width, height };
      resolve(isValidRect(rect) ? { rect, depth: 0 } : null);
    });
  });
}

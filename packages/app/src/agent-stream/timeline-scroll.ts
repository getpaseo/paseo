import { createContext, useContext } from "react";
import type { Animated, View } from "react-native";
import type { TimelineStickyScroll } from "@getpaseo/plugin/client/ui";

/**
 * The agent timeline's vertical scroller, as sticky elements inside plugin
 * timeline rows read it (`useTimelineScroll`).
 */
export interface TimelineStickyScrollContextValue extends TimelineStickyScroll {
  readonly scrollY: Animated.Value;
  readonly topInset: number;
  locate(node: View, done: (top: number) => void): void;
  subscribe(listener: () => void): () => void;
}

export const TimelineStickyScrollContext = createContext<TimelineStickyScrollContextValue | null>(
  null,
);

export function useTimelineScroll(): TimelineStickyScroll | null {
  return useContext(TimelineStickyScrollContext);
}

export function createTimelineScrollListeners() {
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notify(): void {
      for (const listener of Array.from(listeners)) {
        listener();
      }
    },
  };
}

/**
 * Attaches a native scroll event directly to an Animated.Value on the native
 * driver, using React Native's `Animated.attachNativeEvent` (public at runtime
 * on native, omitted from `@types/react-native`).
 */
interface AttachesNativeEvent {
  attachNativeEvent?(
    view: unknown,
    event: string,
    mapping: unknown[],
  ): { detach(): void } | undefined;
}

export interface NativeScrollHost {
  getNativeScrollRef?(): unknown;
  getInnerViewRef?(): unknown;
}

export function attachNativeScrollY(
  animated: unknown,
  scrollView: NativeScrollHost | null,
  scrollY: Animated.Value,
): { detach(): void } | null {
  if (!scrollView) return null;
  const attach = (animated as AttachesNativeEvent | null | undefined)?.attachNativeEvent;
  if (typeof attach !== "function") return null;
  const target = scrollView.getNativeScrollRef?.() ?? scrollView;
  return attach(target, "onScroll", [{ nativeEvent: { contentOffset: { y: scrollY } } }]) ?? null;
}

interface MeasurableView {
  measureLayout?(
    relativeToNativeNode: unknown,
    onSuccess: (left: number, top: number, width: number, height: number) => void,
    onFail?: () => void,
  ): void;
}

export function locateInScrollContent(
  scrollView: NativeScrollHost | null,
  node: View,
  done: (top: number) => void,
): void {
  const content = scrollView?.getInnerViewRef?.();
  const measurable = node as unknown as MeasurableView | null;
  if (!content || typeof measurable?.measureLayout !== "function") return;
  measurable.measureLayout(
    content,
    (_left, top) => {
      if (Number.isFinite(top)) done(top);
    },
    () => {},
  );
}

export function locateInDomScrollContent(
  scrollContainer: HTMLElement | null,
  node: unknown,
  done: (top: number) => void,
): void {
  if (!scrollContainer || !node || typeof (node as Element).getBoundingClientRect !== "function") {
    return;
  }
  const containerRect = scrollContainer.getBoundingClientRect();
  const nodeRect = (node as Element).getBoundingClientRect();
  const top = nodeRect.top - containerRect.top + scrollContainer.scrollTop;
  if (Number.isFinite(top)) done(top);
}

import { useCallback, useLayoutEffect, useRef, type RefCallback } from "react";
import type { View as NativeView } from "react-native";
import { STATUS_RING_PERIOD_MS } from "@/components/status-ring/geometry";

const STATUS_RING_KEYFRAMES: PropertyIndexedKeyframes = {
  transform: ["rotate(0deg)", "rotate(360deg)"],
};
const STATUS_RING_TIMING: KeyframeAnimationOptions = {
  duration: STATUS_RING_PERIOD_MS,
  easing: "linear",
  iterations: Number.POSITIVE_INFINITY,
};
const STATUS_RING_TIMELINE_START_MS = 0;

/**
 * Web running indicator ref callback. The rotation runs only while the ring can be seen.
 *
 * A ring inside a collapsed container (a composer track header that is closed, a tab bar that
 * is scrolled away) still counts as animating. Chromium cannot hand such a rotation to the
 * compositor, so every frame repaints the scroller around it on the main thread: measured at
 * about 180 ms of paint per second for three hidden rings, against 5 ms with them paused.
 */
export function useStatusRingAnimationRef(): RefCallback<NativeView> {
  const arcElement = useRef<HTMLElement | null>(null);
  const setArcElement = useCallback((instance: NativeView | null) => {
    arcElement.current = instance instanceof HTMLElement ? instance : null;
  }, []);

  useLayoutEffect(() => {
    const element = arcElement.current;
    if (!element) {
      return;
    }

    const animation = element.animate(STATUS_RING_KEYFRAMES, STATUS_RING_TIMING);
    animation.startTime = STATUS_RING_TIMELINE_START_MS;
    // `startTime` is the shared epoch, so a ring that resumes is still in phase with the others.
    let hasSize = false;
    let intersects = false;
    const sync = () => {
      if (hasSize && intersects) {
        if (animation.playState === "paused") animation.play();
      } else if (animation.playState === "running") animation.pause();
    };
    const resizeObserver = new ResizeObserver(([entry]) => {
      const box = entry?.contentRect;
      hasSize = Boolean(box && box.width > 0 && box.height > 0);
      sync();
    });
    const intersectionObserver = new IntersectionObserver(([entry]) => {
      intersects = entry?.isIntersecting ?? false;
      sync();
    });
    animation.pause();
    resizeObserver.observe(element);
    intersectionObserver.observe(element);
    return () => {
      resizeObserver.disconnect();
      intersectionObserver.disconnect();
      animation.cancel();
    };
  }, []);

  return setArcElement;
}

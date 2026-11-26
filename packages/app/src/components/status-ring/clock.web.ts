import { useCallback, useLayoutEffect, useRef, type RefCallback } from "react";
import type { View as NativeView } from "react-native";
import { STATUS_RING_PERIOD_MS } from "@/components/status-ring/geometry";

const STATUS_RING_STYLE_ID = "paseo-status-ring-keyframes";
const STATUS_RING_ANIMATION_NAME = "paseo-status-ring-spin";
const STATUS_RING_CLASS = "paseo-status-ring-rotator";
const STATUS_RING_CSS = `
  @keyframes ${STATUS_RING_ANIMATION_NAME} {
    from {
      transform: rotate(0deg);
    }
    to {
      transform: rotate(360deg);
    }
  }
  .${STATUS_RING_CLASS} {
    animation: ${STATUS_RING_ANIMATION_NAME} ${STATUS_RING_PERIOD_MS}ms linear infinite;
  }
`;

function ensureStatusRingKeyframes() {
  const existing = document.getElementById(STATUS_RING_STYLE_ID);
  if (existing) {
    if (existing.textContent !== STATUS_RING_CSS) existing.textContent = STATUS_RING_CSS;
    return;
  }
  const styleElement = document.createElement("style");
  styleElement.id = STATUS_RING_STYLE_ID;
  styleElement.textContent = STATUS_RING_CSS;
  document.head.appendChild(styleElement);
}

/**
 * Starts or restarts the rotation in phase with every other ring. A delay of minus the
 * document time modulo the period makes the ring's angle a function of the document time
 * alone, so a ring that appears mid-flight lands in step with the rings already turning.
 */
function startRotation(element: HTMLElement) {
  const phase =
    ((performance.now() % STATUS_RING_PERIOD_MS) + STATUS_RING_PERIOD_MS) % STATUS_RING_PERIOD_MS;
  element.classList.remove(STATUS_RING_CLASS);
  element.style.animationDelay = `${-phase}ms`;
  // Read layout so removing and adding the class in one tick restarts a finished animation.
  void element.offsetWidth;
  element.classList.add(STATUS_RING_CLASS);
}

/**
 * Web running indicator ref callback. The rotation is a CSS keyframe animation, so Chromium
 * runs it on the compositor, and it runs only while the ring can be seen.
 *
 * The same rotation started through `element.animate()` from a ref callback stayed on the
 * main thread: every frame committed a full main frame, measured at about 185 ms of paint
 * per second for two rings against 5 ms for the keyframe version. A ring inside a collapsed
 * container (a closed composer track header) did the same while showing nothing.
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

    ensureStatusRingKeyframes();
    let hasSize = false;
    let intersects = false;
    const sync = () => {
      if (hasSize && intersects) {
        if (!element.classList.contains(STATUS_RING_CLASS)) startRotation(element);
      } else if (element.classList.contains(STATUS_RING_CLASS)) {
        element.classList.remove(STATUS_RING_CLASS);
        element.style.animationDelay = "";
      }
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
    resizeObserver.observe(element);
    intersectionObserver.observe(element);
    return () => {
      resizeObserver.disconnect();
      intersectionObserver.disconnect();
      element.classList.remove(STATUS_RING_CLASS);
    };
  }, []);

  return setArcElement;
}

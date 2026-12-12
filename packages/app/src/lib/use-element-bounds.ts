import { useLayoutEffect, useState } from "react";

export interface ElementBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Viewport bounds of a DOM element, for web content portaled over it. */
export function useElementBounds(element: HTMLElement | null): ElementBounds | null {
  const [bounds, setBounds] = useState<ElementBounds | null>(null);

  useLayoutEffect(() => {
    if (!element) {
      setBounds(null);
      return;
    }
    const update = () => {
      const rect = element.getBoundingClientRect();
      setBounds({ left: rect.left, top: rect.top, width: rect.width, height: rect.height });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    window.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [element]);

  return bounds;
}

import { expect } from "vitest";
import { FLOATING_CONTROL_SIZE } from "@/components/ui/floating-control";
import {
  createNativePointerCapabilitiesSource,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";

const noop = () => undefined;
const FINE_POINTER_SNAPSHOT = { finePointer: true, touchScreen: false } as const;

export const TOUCH_POINTER_SOURCE: PointerCapabilitiesSource =
  createNativePointerCapabilitiesSource();

export const FINE_POINTER_SOURCE: PointerCapabilitiesSource = {
  getSnapshot: () => FINE_POINTER_SNAPSHOT,
  hasTouchPrimaryPointer: () => false,
  subscribe: () => noop,
};

export function expectToolbarChromeMode(element: HTMLElement, mode: "pill" | "bare"): void {
  expect(getComputedStyle(element).borderTopWidth).toBe(mode === "pill" ? "1px" : "0px");
  const height = Math.round(element.getBoundingClientRect().height);
  if (mode === "pill") {
    expect(height).toBe(FLOATING_CONTROL_SIZE);
  } else {
    expect(height).not.toBe(FLOATING_CONTROL_SIZE);
  }
}

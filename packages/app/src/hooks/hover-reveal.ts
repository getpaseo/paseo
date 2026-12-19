import { useIsCompactFormFactor } from "@/constants/layout";
import { usePointerCapabilities, type PointerCapabilities } from "@/hooks/pointer-capabilities";

/**
 * Whether controls a hover would reveal stay visible instead: the pointer
 * cannot hover (a touch screen), or the compact layout shows them anyway.
 * Ask this rather than `isNative`: a touch-first browser such as iPad Safari
 * is web yet cannot hover.
 */
export function resolveRevealsWithoutHover(
  pointer: PointerCapabilities,
  isCompact: boolean,
): boolean {
  return !pointer.finePointer || isCompact;
}

export function useRevealsWithoutHover(): boolean {
  return resolveRevealsWithoutHover(usePointerCapabilities(), useIsCompactFormFactor());
}

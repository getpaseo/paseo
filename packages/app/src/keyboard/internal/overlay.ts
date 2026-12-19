import { useMemo } from "react";
import { type ScopeActivation, useActionScope } from "@/actions";
import type { OverlayRegistration } from "./overlay-contract";
import { useOverlayKeys } from "./overlay-registration";

export interface OverlayHandle {
  /** The ref of the overlay's root view. On web, the focus trap and key routing use it. */
  ref: (node: unknown) => void;
  /**
   * The overlay's cover. Wrap the overlay's content in `<ActionScope activation={actionScope}>`
   * so the handlers mounted inside it keep their keys.
   */
  actionScope: ScopeActivation | null;
}

/**
 * Registers an overlay for keys and focus, in the same layer model used for painting. Only the
 * highest painted overlay receives keyboard input first. An overlay that takes focus also covers
 * the app: while it is the latest one open, every action handler not mounted inside it does
 * nothing.
 */
export function useOverlayRegistration(input: OverlayRegistration): OverlayHandle {
  const manageFocus = input.manageFocus ?? true;
  const ref = useOverlayKeys({ ...input, manageFocus });
  const actionScope = useActionScope(input.name ?? "paseo/overlay", {
    active: input.active && manageFocus,
    covers: true,
  });
  return useMemo(() => ({ ref, actionScope }), [ref, actionScope]);
}

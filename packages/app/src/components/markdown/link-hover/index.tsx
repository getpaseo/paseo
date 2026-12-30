import type { LinkHoverHandlers, LinkHoverProps, LinkHoverSubject } from "./types";

export type { LinkHoverHandlers, LinkHoverProps, LinkHoverSubject };

/** Non-GPUI hosts handle link hover in their own renderer (Web) or have no hover pointer (mobile). */
export function LinkHover({ children }: LinkHoverProps) {
  return children;
}

export function useLinkHover(): LinkHoverHandlers | null {
  return null;
}

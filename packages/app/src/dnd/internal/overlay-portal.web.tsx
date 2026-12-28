import type { CSSProperties, ReactElement, ReactNode } from "react";
import { createPortal } from "react-dom";
import { getOverlayRoot, OVERLAY_Z } from "@/lib/overlay-root";

const LAYER_STYLE: CSSProperties = {
  position: "fixed",
  inset: 0,
  pointerEvents: "none",
  zIndex: OVERLAY_Z.tooltip + 1000,
};

export function DragOverlayPortal({ children }: { children: ReactNode }): ReactElement | null {
  if (typeof document === "undefined") return null;
  return createPortal(<div style={LAYER_STYLE}>{children}</div>, getOverlayRoot());
}

export function DragOverlayPortalHost(): null {
  return null;
}

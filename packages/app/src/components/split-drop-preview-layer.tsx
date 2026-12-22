import type { ReactNode } from "react";

export interface SplitDropPreviewLayerProps {
  /** The pane's drop zone. The preview covers exactly its bounds. */
  anchor: unknown;
  children: ReactNode;
}

export function SplitDropPreviewLayer({ children }: SplitDropPreviewLayerProps) {
  return children;
}

import type { IconName } from "@/components/ui/icon";
import type { ReactElement } from "react";

/** Preserve the existing glyph on platforms without SF Symbols. */
export function menuSymbol(_name: IconName, fallback: ReactElement) {
  return fallback;
}

import { isNative } from "@/constants/platform";
import { getInitialEndPinMode } from "./native-end-pin";

export interface InitialStreamPlacement {
  canPaintCachedRows: boolean;
  waitsForPlacement: boolean;
}

// Android can draw pinned rows on mount while placement is still pending. iOS waits
// for the JS scroll before painting. GPUI places the list in the mount itself.
export function getInitialStreamPlacement(): InitialStreamPlacement {
  const pin = getInitialEndPinMode();
  return {
    canPaintCachedRows: pin !== "none",
    waitsForPlacement: isNative && pin !== "synchronous",
  };
}

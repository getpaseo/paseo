import { vi } from "vitest";
import * as adaptiveModalSheet from "@/components/adaptive-modal-sheet";

/**
 * Plugin `Modal.Content` loads its sheet with a Metro `require`, which Vite does not provide.
 * Undo with `vi.unstubAllGlobals()`.
 */
export function stubModalSheetRequire(): void {
  vi.stubGlobal("require", (request: string) => {
    if (request !== "../../components/adaptive-modal-sheet") {
      throw new Error(`Unexpected require: ${request}`);
    }
    return adaptiveModalSheet;
  });
}

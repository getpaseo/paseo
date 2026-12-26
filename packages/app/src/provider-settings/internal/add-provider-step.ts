import type { ReactNode } from "react";
import type { SheetHeaderSearch } from "@/components/adaptive-modal-sheet";

/** One kind of provider Add provider can make: its row on the first step, and the step it opens. */
export interface AddProviderStep {
  icon: ReactNode;
  /** The row's label, and the title of its step. */
  label: string;
  hint?: string;
  search?: SheetHeaderSearch;
  footer?: ReactNode;
  body: ReactNode;
  /** Starts the step over, for when Back leaves it. */
  restart: () => void;
}

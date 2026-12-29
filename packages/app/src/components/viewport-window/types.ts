import type { ReactNode, RefObject } from "react";

export interface ViewportWindowProps {
  /** The scroll container whose viewport decides which cells mount. */
  scrollRef: RefObject<unknown>;
  children: ReactNode;
}

export interface ViewportWindowCellProps {
  /** How tall the contents will be, for a cell that has not mounted them yet. */
  estimatedHeight: number;
  /** Mount an offscreen destination so its position can be measured. */
  retained?: boolean;
  children: ReactNode;
}

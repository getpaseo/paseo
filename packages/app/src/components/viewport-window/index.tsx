import { type ReactNode } from "react";
import type { ViewportWindowCellProps, ViewportWindowProps } from "./types";

/**
 * Native lists window their own rows (`SortableList`'s `virtualized`), so here every cell keeps
 * its contents mounted. `index.web.tsx` holds the contract and the windowing.
 */
export function ViewportWindow({ children }: ViewportWindowProps): ReactNode {
  return children;
}

export function ViewportWindowCell({ children }: ViewportWindowCellProps): ReactNode {
  return children;
}

export function useViewportWindowHold(_held: boolean): void {}

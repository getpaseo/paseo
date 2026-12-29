import { type ReactNode } from "react";
import type {
  ViewportWindowCellProps,
  ViewportWindowProps,
  ViewportWindowScrollProps,
} from "./types";

/**
 * Native mobile lists window their own rows (`SortableList`'s `virtualized`) inside a gesture-
 * arbitrated `FlatList`, so here every cell keeps its contents mounted. `index.web.tsx` and
 * `index.gpui.tsx` hold the windowing implementations.
 */
export const usesViewportWindow = false;

export function ViewportWindow({ children }: ViewportWindowProps): ReactNode {
  return children;
}

export function ViewportWindowCell({ children }: ViewportWindowCellProps): ReactNode {
  return children;
}

export function useViewportWindowHold(_held: boolean): void {}

export function useViewportWindowScrollProps<T extends ViewportWindowScrollProps>(
  scrollProps: T,
): T {
  return scrollProps;
}

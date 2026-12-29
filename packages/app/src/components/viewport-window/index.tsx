import type { ReactNode } from "react";
import type {
  ViewportWindowCellProps,
  ViewportWindowProps,
  ViewportWindowScrollProps,
} from "./types";

export const usesViewportWindow = false;

const EMPTY_SCROLL_PROPS: ViewportWindowScrollProps = {};
const NOOP = () => {};

/**
 * Native lists window their own rows (`SortableList`'s `virtualized`), so here every cell keeps
 * its contents mounted. `index.web.tsx` and `index.gpui.tsx` hold the active windowing hosts.
 */
export function ViewportWindow({ scrollProps, children }: ViewportWindowProps): ReactNode {
  return children({
    scrollProps: scrollProps ?? EMPTY_SCROLL_PROPS,
    onContentLayout: NOOP,
  });
}

export function ViewportWindowCell({ children }: ViewportWindowCellProps): ReactNode {
  return children;
}

export function useViewportWindowHold(_held: boolean): void {}

import type { ReactElement } from "react";
import type { DraggableRenderItemInfo } from "./draggable-list.types";

export interface SortableInlineItemBounds {
  x: number;
  width: number;
}

export interface SortableInlineItemStyle {
  minWidth?: number;
  maxWidth?: number;
  flexShrink?: number;
  marginLeft?: number;
  marginRight?: number;
}

export interface SortableInlineListProps<T> {
  data: T[];
  keyExtractor: (item: T, index: number) => string;
  renderItem: (info: DraggableRenderItemInfo<T>) => ReactElement;
  /** An enclosing scope owns the drag, and the list names its items to it. Without one, items stay put. */
  externalDndContext?: boolean;
  activeId?: string | null;
  getItemData?: (item: T, index: number) => Record<string, unknown>;
  /** Sizes each item's wrapper, which is the list's flex child. */
  itemStyle?: SortableInlineItemStyle;
  /** Reports each item wrapper's horizontal bounds relative to its parent container. */
  onItemLayout?: (id: string, bounds: SortableInlineItemBounds) => void;
}

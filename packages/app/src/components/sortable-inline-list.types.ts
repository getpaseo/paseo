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
  /**
   * Sizes each item in the row: its content width, held between `minWidth` and `maxWidth`, shrunk
   * toward `minWidth` when `flexShrink` is set and the row is short of space.
   */
  itemStyle?: SortableInlineItemStyle;
  /** Reports each item's horizontal bounds relative to the list's parent container. */
  onItemLayout?: (id: string, bounds: SortableInlineItemBounds) => void;
}

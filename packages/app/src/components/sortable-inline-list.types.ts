import type { ReactElement } from "react";
import type { DraggableRenderItemInfo } from "./draggable-list.types";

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
  /** The new order, and the key of the item moved. Unused with an external drag context. */
  onDragEnd?: (data: T[], movedKey: string) => void;
  useDragHandle?: boolean;
  /** Items stay where they are. */
  disabled?: boolean;
  /** Web only: how far the pointer moves before a drag starts. */
  activationDistance?: number;
  onDragBegin?: () => void;
  /** An enclosing scope owns the drag, so the list only names its items to it. */
  externalDndContext?: boolean;
  activeId?: string | null;
  getItemData?: (item: T, index: number) => Record<string, unknown>;
  /** Sizes each item's wrapper, which is the list's flex child. */
  itemStyle?: SortableInlineItemStyle;
}

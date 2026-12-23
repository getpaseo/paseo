import type { SortableInlineItemStyle } from "./sortable-inline-list.types";

/**
 * Sizes one item of a Yoga row as two views: `slot`, the row's flex child, and `box` inside it.
 *
 * Yoga resolves min widths in one approximate pass. When a shrinking row has items of different
 * widths and some reach `minWidth`, it shrinks the others too little and the row ends up wider than
 * its parent, pushing whatever follows out of it. So the minimum takes no part in the shrink: the
 * slot is only as wide as the item's width above `minWidth`, which can reach zero without clamping,
 * and reserves the rest as margin. The box overlaps that margin and is the item as drawn.
 */
export function splitInlineItemSizing({
  minWidth = 0,
  maxWidth,
  flexShrink,
  marginLeft,
  marginRight = 0,
}: SortableInlineItemStyle) {
  return {
    slot: {
      flexShrink,
      marginLeft,
      marginRight: marginRight + minWidth,
      maxWidth: maxWidth === undefined ? undefined : maxWidth - minWidth,
    },
    box: { minWidth, maxWidth, marginRight: -minWidth },
  };
}

import {
  bySizing,
  iconSizeFor,
  TOUCH_TARGET,
  type LayoutValue,
  type SizingValue,
} from "@/components/ui/control-geometry";
import { density } from "@/styles/density";

/**
 * The sidebar list's shared measurements: how tall each kind of item is, where a section's
 * content starts and ends around them, and the right rail every trailing glyph sits on.
 *
 * Items centre their content, so the eye measures spacing to the middle of an item, not to its
 * box. A section body pads by the difference between its first and last items' heights and a
 * reference item's, which keeps the visible spacing the same whatever those items are.
 */

/** What a sidebar list item is, as far as the spacing around it goes. */
export type SidebarItemKind = "row" | "groupHeader" | "link";

/** Shorter than a row on pointer, so a group header reads as the level above its rows. */
export const SIDEBAR_GROUP_HEADER_HEIGHT = bySizing({ touch: TOUCH_TARGET, pointer: 30 });
/** "Show 3 more", "New workspace": shorter than a row, so a link never reads as one more row. */
export const SIDEBAR_GROUP_LINK_HEIGHT = bySizing({ touch: 36, pointer: 24 });

const ITEM_HEIGHT: Record<SidebarItemKind, LayoutValue> = {
  row: density.rowHeight,
  groupHeader: SIDEBAR_GROUP_HEADER_HEIGHT,
  link: SIDEBAR_GROUP_LINK_HEIGHT,
};

/** Space from a section's bar to a group header under it. Every other first item matches it. */
const LEAD_ABOVE_GROUP_HEADER = 6;
/** Space from a row ending a section to the next section's rule. Every other last item matches it. */
const TAIL_BELOW_ROW = 8;

function centreOffset(reference: SidebarItemKind, item: SidebarItemKind): LayoutValue {
  return {
    xs: (ITEM_HEIGHT[reference].xs - ITEM_HEIGHT[item].xs) / 2,
    md: (ITEM_HEIGHT[reference].md - ITEM_HEIGHT[item].md) / 2,
  };
}

/** Top padding that puts this first item's content where a group header's would be. */
export function sectionBodyLead(first: SidebarItemKind): LayoutValue {
  const offset = centreOffset("groupHeader", first);
  return {
    xs: LEAD_ABOVE_GROUP_HEADER + offset.xs,
    md: LEAD_ABOVE_GROUP_HEADER + offset.md,
  };
}

/** Bottom padding that leaves this last item's content where a row's would be. */
export function sectionBodyTail(last: SidebarItemKind): LayoutValue {
  const offset = centreOffset("row", last);
  return { xs: TAIL_BELOW_ROW + offset.xs, md: TAIL_BELOW_ROW + offset.md };
}

/**
 * Rows, links, group headers and section headers end their content this far in from a row's
 * box, so text such as a row's time ends on one right rail.
 */
export const SIDEBAR_CONTENT_END_INSET = 12;

/** Trailing glyphs centre this far in from the content's end: a row kebab's place. */
const TRAILING_GLYPH_INSET = 2;

/**
 * The right margin that centres a trailing control of this box size on the sidebar's glyph rail,
 * when its container ends at `SIDEBAR_CONTENT_END_INSET`. The box grows out from the glyph; the
 * glyph stays put.
 */
export function trailingRailMargin(boxSize: SizingValue): LayoutValue {
  return bySizing({
    touch: TRAILING_GLYPH_INSET - boxSize.touch / 2,
    pointer: TRAILING_GLYPH_INSET - boxSize.pointer / 2,
  });
}

/**
 * A chevron's ink reaches a quarter of its icon size past its centre: Lucide draws it from 6 to
 * 18 of 24. That ink edge is the rail's visible right edge.
 */
function railInkReach(touch: boolean): number {
  const size = iconSizeFor("sm");
  return (touch ? size.touch : size.pointer) / 4;
}

/** Optical: a glyph's ink ends about this far inside its text box. */
const TEXT_SIDE_BEARING = 0.5;

/**
 * The right margin that ends right-aligned trailing text, such as a row's time or diff, where
 * the rail's glyphs visibly end rather than where their boxes do.
 */
export const TRAILING_TEXT_END_MARGIN: LayoutValue = bySizing({
  touch: TRAILING_GLYPH_INSET - railInkReach(true) - TEXT_SIDE_BEARING,
  pointer: TRAILING_GLYPH_INSET - railInkReach(false) - TEXT_SIDE_BEARING,
});

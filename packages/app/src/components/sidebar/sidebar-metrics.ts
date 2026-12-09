import {
  bySizing,
  iconSizeFor,
  mapLayout,
  TOUCH_TARGET,
  type ControlSizing,
  type LayoutValue,
  type SizingValue,
} from "@/components/ui/control-geometry";
import { ROW_HEIGHTS } from "@/styles/density";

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

/** Shorter than a 36pt row and taller than a group header, so it reads as the outer level. */
const SECTION_HEADER_HEIGHTS: SizingValue = { touch: TOUCH_TARGET, pointer: 32 };
/** The rule on top of a section's bar. */
const SECTION_RULE = 1;

const ITEM_HEIGHTS: Record<SidebarItemKind, SizingValue> = {
  row: ROW_HEIGHTS,
  // Shorter than a row on pointer, so a group header reads as the level above its rows.
  groupHeader: { touch: TOUCH_TARGET, pointer: 30 },
  // "Show 3 more", "New workspace": shorter than a row, so a link never reads as one more row.
  link: { touch: 36, pointer: 24 },
};

export const SIDEBAR_SECTION_HEADER_HEIGHT = bySizing(SECTION_HEADER_HEIGHTS);
/** A ruled bar draws its rule on top of the bar's height. */
export const SIDEBAR_RULED_SECTION_HEADER_HEIGHT = mapLayout(
  SIDEBAR_SECTION_HEADER_HEIGHT,
  (height) => height + SECTION_RULE,
);
export const SIDEBAR_GROUP_HEADER_HEIGHT = bySizing(ITEM_HEIGHTS.groupHeader);
export const SIDEBAR_GROUP_LINK_HEIGHT = bySizing(ITEM_HEIGHTS.link);
/** The space under every row, link and group header. */
export const SIDEBAR_ITEM_GAP = 2;

/** Space from a section's bar to a group header under it. Every other first item matches it. */
const LEAD_ABOVE_GROUP_HEADER = 6;
/** Space from a row ending a section to the next section's rule. Every other last item matches it. */
const TAIL_BELOW_ROW = 8;

function centreOffset(sizing: ControlSizing, reference: SidebarItemKind, item: SidebarItemKind) {
  return (ITEM_HEIGHTS[reference][sizing] - ITEM_HEIGHTS[item][sizing]) / 2;
}

function lead(first: SidebarItemKind, sizing: ControlSizing): number {
  return LEAD_ABOVE_GROUP_HEADER + centreOffset(sizing, "groupHeader", first);
}

function tail(last: SidebarItemKind, sizing: ControlSizing): number {
  return TAIL_BELOW_ROW + centreOffset(sizing, "row", last);
}

/** Top padding that puts this first item's content where a group header's would be. */
export function sectionBodyLead(first: SidebarItemKind): LayoutValue {
  return bySizing({ touch: lead(first, "touch"), pointer: lead(first, "pointer") });
}

/** Bottom padding that leaves this last item's content where a row's would be. */
export function sectionBodyTail(last: SidebarItemKind): LayoutValue {
  return bySizing({ touch: tail(last, "touch"), pointer: tail(last, "pointer") });
}

/** How tall a ruled section is with these items under its bar, in order. */
export function sidebarSectionHeight(
  items: readonly SidebarItemKind[],
  sizing: ControlSizing,
): number {
  const bar = SECTION_RULE + SECTION_HEADER_HEIGHTS[sizing];
  const first = items[0];
  const last = items[items.length - 1];
  if (first === undefined || last === undefined) return bar;
  const stacked = items.reduce(
    (sum, item) => sum + ITEM_HEIGHTS[item][sizing] + SIDEBAR_ITEM_GAP,
    0,
  );
  return bar + lead(first, sizing) + stacked + tail(last, sizing);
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
 * A trailing control's box beside a fold chevron, such as a project header's kebab, and the space
 * between the two. Their sum with half the chevron's box puts that control's column one slot in
 * from the glyph rail.
 */
export const SIDEBAR_TRAILING_CONTROL_BOXES = { touch: 32, pointer: 24 } satisfies SizingValue;
export const SIDEBAR_TRAILING_CONTROL_GAP = 2;

/**
 * A section header's action, such as the Workspaces display menu, with a glyph box of `boxSize`.
 * Touch-sized the header's chevron takes the glyph rail (see `SidebarSectionHeader`), so the action
 * sits in a trailing control's box beside it, on a project header kebab's column. Pointer-sized it
 * ends the bar, on the rail.
 */
export function sectionActionSlot(boxSize: number) {
  return {
    width: bySizing({ touch: SIDEBAR_TRAILING_CONTROL_BOXES.touch, pointer: boxSize }),
    alignItems: "center",
    marginRight: bySizing({ touch: 0, pointer: TRAILING_GLYPH_INSET - boxSize / 2 }),
  } as const;
}

/**
 * A chevron's ink reaches a quarter of its icon size past its centre: Lucide draws it from 6 to
 * 18 of 24. That ink edge is the rail's visible right edge.
 */
function railInkReach(sizing: ControlSizing): number {
  return iconSizeFor("sm")[sizing] / 4;
}

/** Optical: a glyph's ink ends about this far inside its text box. */
const TEXT_SIDE_BEARING = 0.5;

/**
 * The right margin that ends right-aligned trailing text, such as a row's time or diff, where
 * the rail's glyphs visibly end rather than where their boxes do.
 */
export const TRAILING_TEXT_END_MARGIN: LayoutValue = bySizing({
  touch: TRAILING_GLYPH_INSET - railInkReach("touch") - TEXT_SIDE_BEARING,
  pointer: TRAILING_GLYPH_INSET - railInkReach("pointer") - TEXT_SIDE_BEARING,
});

/** How far that trailing text reaches past its slot's end, for whatever must cover it. */
export const TRAILING_TEXT_OVERHANG: LayoutValue = mapLayout(
  TRAILING_TEXT_END_MARGIN,
  (margin) => -margin,
);

import {
  bySizing,
  iconSizeFor,
  mapLayout,
  TOUCH_TARGET,
  type ControlSizing,
  type LayoutValue,
  type SizingValue,
} from "@/components/ui/control-geometry";
import { ROW_HEIGHTS, TIGHT_ROW_HEIGHTS } from "@/styles/density";
import { FONT_SIZE, SPACING } from "@/styles/theme";

/**
 * The sidebar list's shared measurements: how tall each kind of item is, where a section's
 * content starts and ends around them, and the right rail every trailing glyph sits on.
 *
 * Sections are spaced on what the eye sees, by two distances. A section title's line sits
 * `TITLE_TO_CONTENT` above the first glyph under it (an icon, an avatar, a project tile), and
 * `SECTION_TO_TITLE` below the last glyph or text line of the section before. Each kind of item
 * holds its glyphs at its own depth in its box, which follows from the kind's height, glyph and
 * padding below; a section body's lead and tail are those distances less the kind's depth, so the
 * visible spacing is the same whatever the first and last items are.
 *
 * Pointer-sized, a rule sets sections apart, and a folded bar stacks on the next one. Touch-sized
 * there are no rules, and a folded bar ends its section like an open one.
 */

/** Keep rows at their default size when text is made smaller. */
export function sidebarScale(baseFontSize: number): number {
  return Math.max(1, baseFontSize / FONT_SIZE.base);
}

export function scaleSidebarMetric(value: number, scale: number): number {
  return Math.round(value * scale);
}

export function scaleSidebarLayout(value: LayoutValue, scale: number): LayoutValue {
  return mapLayout(value, (height) => scaleSidebarMetric(height, scale));
}

/** What a sidebar list item is, as far as the spacing around it goes. */
export type SidebarItemKind = "row" | "headerRow" | "groupHeader" | "link";

// Pointer-sized, these are the desktop's spacing as it was drawn before the model named them, kept
// to the pixel; they are off the spacing scale.
/** From a section title's line to the top of the first glyph under it. */
const TITLE_TO_CONTENT: SizingValue = { touch: SPACING[4], pointer: 21 };
/** From a section's last glyph or text line to the next section title's line. */
const SECTION_TO_TITLE: SizingValue = { touch: SPACING[8], pointer: 29 };

/**
 * A section title's line. A link's label is counted at this line too; it sets no line height of
 * its own and is centred in the link, so the font's line only moves it within its box.
 */
export const SIDEBAR_TEXT_LINE = 16;
/** Above and below a section title's line, inside its bar. Touch-sized the bar leans on its body. */
const TITLE_PADDINGS = {
  touch: { above: SPACING[4], below: SPACING[1] },
  pointer: { above: SPACING[2], below: SPACING[2] },
} as const;
/** The rule on top of a ruled section's bar. Set touch to 1 to draw the rules there too. */
const SECTION_RULES: SizingValue = { touch: 0, pointer: 1 };
/** A docked section's top edge, such as Archived's over the list. */
const DOCK_EDGE = 1;

/** The glyph that starts every kind of item: a row's avatar, a plugin icon, a project tile. */
const LEADING_GLYPH = iconSizeFor("md");
/** A workspace row's padding, above its title line and below its last line. */
export const SIDEBAR_ROW_PADDING = SPACING[2];
/** A workspace row's title line, which centres its avatar. */
export const SIDEBAR_ROW_TITLE_LINE = 20;
/** A workspace row's meta line, under its title. */
export const SIDEBAR_ROW_META_LINE = 16;
/**
 * The meta line the table counts in a workspace row. A row draws it whenever it has items to show,
 * at either sizing, and a row's real height is measured where it matters (the archived dock).
 * Touch-sized the table spaces the two-line row a phone shows; pointer-sized it spaces the one-line
 * row the desktop's spacing was drawn for.
 */
const ROW_META_LINES: SizingValue = { touch: SIDEBAR_ROW_META_LINE, pointer: 0 };
/**
 * A one-line sidebar row, such as a plugin item. Touch-sized it is a workspace row without its
 * meta line; pointer-sized it is a tight row.
 */
const ONE_LINE_ROW_HEIGHTS: SizingValue = {
  touch: SIDEBAR_ROW_PADDING + SIDEBAR_ROW_TITLE_LINE + SIDEBAR_ROW_PADDING,
  pointer: TIGHT_ROW_HEIGHTS.pointer,
};

/**
 * How each kind holds its glyphs: its box height, how far down its first glyph starts, and how far
 * up its last glyph or line ends. A one-line item centres its content.
 */
interface ItemGeometry {
  height: SizingValue;
  glyphTop: SizingValue;
  contentEnd: SizingValue;
}

function perSizing(value: (sizing: ControlSizing) => number): SizingValue {
  return { touch: value("touch"), pointer: value("pointer") };
}

function oneLine(height: SizingValue, content: SizingValue): ItemGeometry {
  const inset = perSizing((sizing) => (height[sizing] - content[sizing]) / 2);
  return { height, glyphTop: inset, contentEnd: inset };
}

const ITEMS: Record<SidebarItemKind, ItemGeometry> = {
  // Padding, the title line that centres the avatar, the meta line if counted, padding; never
  // shorter than a row. With a meta line the row ends with it, else with the avatar.
  row: {
    height: perSizing((sizing) =>
      Math.max(
        ROW_HEIGHTS[sizing],
        SIDEBAR_ROW_PADDING + SIDEBAR_ROW_TITLE_LINE + ROW_META_LINES[sizing] + SIDEBAR_ROW_PADDING,
      ),
    ),
    glyphTop: perSizing(
      (sizing) => SIDEBAR_ROW_PADDING + (SIDEBAR_ROW_TITLE_LINE - LEADING_GLYPH[sizing]) / 2,
    ),
    contentEnd: perSizing(
      (sizing) =>
        SIDEBAR_ROW_PADDING +
        (ROW_META_LINES[sizing] > 0 ? 0 : (SIDEBAR_ROW_TITLE_LINE - LEADING_GLYPH[sizing]) / 2),
    ),
  },
  headerRow: oneLine(ONE_LINE_ROW_HEIGHTS, LEADING_GLYPH),
  // Shorter than a row on pointer, so a group header reads as the level above its rows.
  groupHeader: oneLine({ touch: TOUCH_TARGET, pointer: 30 }, LEADING_GLYPH),
  // "Show 3 more", "New workspace": shorter than a row, so a link never reads as one more row.
  link: oneLine(
    { touch: 36, pointer: 24 },
    { touch: SIDEBAR_TEXT_LINE, pointer: SIDEBAR_TEXT_LINE },
  ),
};

const SECTION_HEADER_HEIGHTS = perSizing(
  (sizing) => TITLE_PADDINGS[sizing].above + SIDEBAR_TEXT_LINE + TITLE_PADDINGS[sizing].below,
);

export const SIDEBAR_SECTION_HEADER_HEIGHT = bySizing(SECTION_HEADER_HEIGHTS);
export const SIDEBAR_SECTION_TITLE_PADDING_TOP = bySizing(
  perSizing((sizing) => TITLE_PADDINGS[sizing].above),
);
export const SIDEBAR_SECTION_TITLE_PADDING_BOTTOM = bySizing(
  perSizing((sizing) => TITLE_PADDINGS[sizing].below),
);
export const SIDEBAR_SECTION_RULE = bySizing(SECTION_RULES);
/** A ruled bar draws its rule on top of the bar's height. */
export const SIDEBAR_RULED_SECTION_HEADER_HEIGHT = bySizing(
  perSizing((sizing) => SECTION_HEADER_HEIGHTS[sizing] + SECTION_RULES[sizing]),
);
/** Under a folded bar: touch-sized its title ends the section as an open section's content does. */
export const SIDEBAR_FOLDED_SECTION_TAIL = bySizing({
  touch: SECTION_TO_TITLE.touch - TITLE_PADDINGS.touch.below - TITLE_PADDINGS.touch.above,
  pointer: 0,
});
export const SIDEBAR_GROUP_HEADER_HEIGHT = bySizing(ITEMS.groupHeader.height);
export const SIDEBAR_ONE_LINE_ROW_HEIGHT = bySizing(ITEMS.headerRow.height);
export const SIDEBAR_GROUP_LINK_HEIGHT = bySizing(ITEMS.link.height);
/** The space under every row, link and group header. */
export const SIDEBAR_ITEM_GAP = SPACING[0.5];
/** Each item's press area reaches across its half of the gaps beside it. */
export const SIDEBAR_ITEM_HIT_SLOP = { top: SIDEBAR_ITEM_GAP / 2, bottom: SIDEBAR_ITEM_GAP / 2 };

/** Touch-sized, a bar's press area reaches a touch target's height around the drawn bar. */
export function sectionHeaderHitSlop(sizing: ControlSizing): { top: number; bottom: number } {
  const reach = sizing === "touch" ? (TOUCH_TARGET - SECTION_HEADER_HEIGHTS.touch) / 2 : 0;
  return { top: reach, bottom: reach };
}

function px(value: number, scale: number): number {
  return scaleSidebarMetric(value, scale);
}

/**
 * One item's box at `scale`. Scale 1 matches `ITEMS` to the pixel. Glyphs stay at their
 * default size; the text line and the box around it grow, so a glyph stays centred in a
 * taller slot.
 */
function placed(kind: SidebarItemKind, sizing: ControlSizing, scale: number) {
  const glyph = LEADING_GLYPH[sizing];
  if (kind === "row") {
    const pad = px(SIDEBAR_ROW_PADDING, scale);
    const title = px(SIDEBAR_ROW_TITLE_LINE, scale);
    const meta = sizing === "touch" ? px(SIDEBAR_ROW_META_LINE, scale) : 0;
    const height = Math.max(px(ROW_HEIGHTS[sizing], scale), pad + title + meta + pad);
    const avatarInset = (title - glyph) / 2;
    return {
      height,
      glyphTop: pad + avatarInset,
      contentEnd: pad + (meta > 0 ? 0 : avatarInset),
    };
  }
  let height: number;
  if (kind === "headerRow") {
    height =
      sizing === "touch"
        ? px(SIDEBAR_ROW_PADDING, scale) +
          px(SIDEBAR_ROW_TITLE_LINE, scale) +
          px(SIDEBAR_ROW_PADDING, scale)
        : px(TIGHT_ROW_HEIGHTS.pointer, scale);
  } else if (kind === "groupHeader") {
    height = sizing === "touch" ? px(TOUCH_TARGET, scale) : px(30, scale);
  } else {
    height = sizing === "touch" ? px(36, scale) : px(24, scale);
  }
  const content = kind === "link" ? px(SIDEBAR_TEXT_LINE, scale) : glyph;
  const inset = (height - content) / 2;
  return { height, glyphTop: inset, contentEnd: inset };
}

function lead(first: SidebarItemKind, sizing: ControlSizing, scale: number): number {
  return (
    px(TITLE_TO_CONTENT[sizing], scale) -
    px(TITLE_PADDINGS[sizing].below, scale) -
    placed(first, sizing, scale).glyphTop
  );
}

/** From the last item's gap to the next bar's top, its rule included. The rule stays 1px. */
function tail(last: SidebarItemKind, sizing: ControlSizing, scale: number): number {
  return (
    px(SECTION_TO_TITLE[sizing], scale) -
    placed(last, sizing, scale).contentEnd -
    px(SIDEBAR_ITEM_GAP, scale) -
    SECTION_RULES[sizing] -
    px(TITLE_PADDINGS[sizing].above, scale)
  );
}

/** How tall the table counts an item of this kind, for code that adds the list up. */
export function sidebarItemHeight(kind: SidebarItemKind, sizing: ControlSizing, scale = 1): number {
  return placed(kind, sizing, scale ?? 1).height;
}

/**
 * Under a line of `height` that leads the list and centres a glyph of `glyph`, such as the phone
 * list's close button line: the first bar follows it as it follows a section.
 */
export function leadingLineGap(height: number, glyph: SizingValue, scale = 1): LayoutValue {
  const factor = scale ?? 1;
  return bySizing(
    perSizing(
      (sizing) =>
        px(SECTION_TO_TITLE[sizing], factor) -
        (height - glyph[sizing]) / 2 -
        SECTION_RULES[sizing] -
        px(TITLE_PADDINGS[sizing].above, factor),
    ),
  );
}

/** Top padding of a section body that starts with this item. */
export function sectionBodyLead(first: SidebarItemKind, scale = 1): LayoutValue {
  const factor = scale ?? 1;
  return bySizing(perSizing((sizing) => lead(first, sizing, factor)));
}

/** Bottom padding of a section body that ends with this item. */
export function sectionBodyTail(last: SidebarItemKind, scale = 1): LayoutValue {
  const factor = scale ?? 1;
  return bySizing(perSizing((sizing) => tail(last, sizing, factor)));
}

/** How tall a docked section is with these items above its bar, in order. */
export function sidebarSectionHeight(
  items: readonly SidebarItemKind[],
  sizing: ControlSizing,
  scale = 1,
): number {
  const factor = scale ?? 1;
  const bar =
    DOCK_EDGE +
    px(TITLE_PADDINGS[sizing].above, factor) +
    px(SIDEBAR_TEXT_LINE, factor) +
    px(TITLE_PADDINGS[sizing].below, factor);
  const first = items[0];
  const last = items[items.length - 1];
  if (first === undefined || last === undefined) return bar;
  const stacked = items.reduce(
    (sum, item) => sum + placed(item, sizing, factor).height + px(SIDEBAR_ITEM_GAP, factor),
    0,
  );
  return bar + lead(first, sizing, factor) + stacked + tail(last, sizing, factor);
}

/** A ruled bar: the scaled header, plus the unscaled rule (0 touch-sized, 1 pointer-sized). */
export function scaledRuledSectionHeaderHeight(scale = 1): LayoutValue {
  const factor = scale ?? 1;
  return bySizing(
    perSizing(
      (sizing) =>
        px(TITLE_PADDINGS[sizing].above, factor) +
        px(SIDEBAR_TEXT_LINE, factor) +
        px(TITLE_PADDINGS[sizing].below, factor) +
        SECTION_RULES[sizing],
    ),
  );
}

/**
 * Rows, links, group headers and section headers end their content this far in from a row's
 * box, so text such as a row's time ends on one right rail.
 */
export const SIDEBAR_CONTENT_END_INSET = 12;

/** Trailing glyphs centre this far in from the content's end: a row kebab's place. */
export const TRAILING_GLYPH_INSET = 2;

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

/** Space between adjacent trailing controls on a pointer project header (`+` and chevron). */
export const SIDEBAR_TRAILING_CONTROL_GAP = 2;

/**
 * A section header's action, such as the Workspaces display menu, centred on the trailing glyph rail.
 */
export function sectionActionSlot(boxSize: SizingValue | number) {
  const boxes = typeof boxSize === "number" ? { touch: boxSize, pointer: boxSize } : boxSize;
  return {
    width: bySizing(boxes),
    alignItems: "center",
    marginRight: trailingRailMargin(boxes),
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

import {
  bySizing,
  iconSizeFor,
  mapLayout,
  TOUCH_TARGET,
  type ControlSizing,
  type LayoutValue,
  type SizingValue,
} from "@/components/ui/control-geometry";
import { initialUiBaseFontSize } from "@/constants/presentation";
import { density, ROW_HEIGHTS, TIGHT_ROW_HEIGHTS } from "@/styles/density";
import { SPACING } from "@/styles/theme";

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

/**
 * Keep rows at their default size when text is made smaller. Scale 1 is this platform's default
 * interface size (`initialUiBaseFontSize`), so the sidebar matches the unscaled layout at every
 * platform's default.
 */
export function sidebarScale(
  baseFontSize: number,
  defaultFontSize: number = initialUiBaseFontSize,
): number {
  return Math.max(1, baseFontSize / defaultFontSize);
}

function scaleSidebarMetric(value: number, scale: number): number {
  return Math.round(value * scale);
}

function scaleSidebarLayout(value: LayoutValue, scale: number): LayoutValue {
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

function perSizing(value: (sizing: ControlSizing) => number): SizingValue {
  return { touch: value("touch"), pointer: value("pointer") };
}

const ITEM_HEIGHTS: Record<SidebarItemKind, SizingValue> = {
  row: perSizing((sizing) =>
    Math.max(
      ROW_HEIGHTS[sizing],
      2 * SIDEBAR_ROW_PADDING + SIDEBAR_ROW_TITLE_LINE + ROW_META_LINES[sizing],
    ),
  ),
  headerRow: ONE_LINE_ROW_HEIGHTS,
  groupHeader: { touch: TOUCH_TARGET, pointer: 30 },
  link: { touch: 36, pointer: 24 },
};

const SECTION_HEADER_HEIGHTS = perSizing(
  (sizing) => TITLE_PADDINGS[sizing].above + SIDEBAR_TEXT_LINE + TITLE_PADDINGS[sizing].below,
);

const SIDEBAR_SECTION_HEADER_HEIGHT = bySizing(SECTION_HEADER_HEIGHTS);
export const SIDEBAR_SECTION_TITLE_PADDING_TOP = bySizing(
  perSizing((sizing) => TITLE_PADDINGS[sizing].above),
);
export const SIDEBAR_SECTION_TITLE_PADDING_BOTTOM = bySizing(
  perSizing((sizing) => TITLE_PADDINGS[sizing].below),
);
export const SIDEBAR_SECTION_RULE = bySizing(SECTION_RULES);
/** Under a folded bar: touch-sized its title ends the section as an open section's content does. */
export const SIDEBAR_FOLDED_SECTION_TAIL = bySizing({
  touch: SECTION_TO_TITLE.touch - TITLE_PADDINGS.touch.below - TITLE_PADDINGS.touch.above,
  pointer: 0,
});
const SIDEBAR_GROUP_HEADER_HEIGHT = bySizing(ITEM_HEIGHTS.groupHeader);
export const SIDEBAR_ONE_LINE_ROW_HEIGHT = bySizing(ITEM_HEIGHTS.headerRow);
const SIDEBAR_GROUP_LINK_HEIGHT = bySizing(ITEM_HEIGHTS.link);
/** The space under every row, link and group header. */
export const SIDEBAR_ITEM_GAP = SPACING[0.5];
/** Each item's press area reaches across its half of the gaps beside it. */
export const SIDEBAR_ITEM_HIT_SLOP = { top: SIDEBAR_ITEM_GAP / 2, bottom: SIDEBAR_ITEM_GAP / 2 };

export function sidebarMetrics(baseFontSize: number, defaultFontSize = initialUiBaseFontSize) {
  const scale = sidebarScale(baseFontSize, defaultFontSize);
  return {
    scale,
    titleLine: scaleSidebarMetric(SIDEBAR_ROW_TITLE_LINE, scale),
    metaLine: scaleSidebarMetric(SIDEBAR_ROW_META_LINE, scale),
    rowPadding: scaleSidebarMetric(SIDEBAR_ROW_PADDING, scale),
    itemGap: scaleSidebarMetric(SIDEBAR_ITEM_GAP, scale),
    textLine: scaleSidebarMetric(SIDEBAR_TEXT_LINE, scale),
    groupFontSize: scaleSidebarMetric(13, scale),
    compactPadding: scaleSidebarMetric(SPACING[1], scale),
    groupPadding: scaleSidebarMetric(SPACING[3.5], scale),
    rowHeight: scaleSidebarLayout(density.rowHeight, scale),
    groupHeight: scaleSidebarLayout(SIDEBAR_GROUP_HEADER_HEIGHT, scale),
    linkHeight: scaleSidebarLayout(SIDEBAR_GROUP_LINK_HEIGHT, scale),
    compactHeight: scaleSidebarLayout(SIDEBAR_ONE_LINE_ROW_HEIGHT, scale),
    sectionHeight: scaleSidebarLayout(SIDEBAR_SECTION_HEADER_HEIGHT, scale),
    sectionTop: scaleSidebarLayout(SIDEBAR_SECTION_TITLE_PADDING_TOP, scale),
    sectionBottom: scaleSidebarLayout(SIDEBAR_SECTION_TITLE_PADDING_BOTTOM, scale),
    foldedTail: scaleSidebarLayout(SIDEBAR_FOLDED_SECTION_TAIL, scale),
    ruledHeight: scaledRuledSectionHeaderHeight(scale),
  };
}

/** Touch-sized, a bar's press area reaches a touch target's height around the drawn bar. */
export function sectionHeaderHitSlop(sizing: ControlSizing): {
  top: number;
  bottom: number;
} {
  const reach = sizing === "touch" ? (TOUCH_TARGET - SECTION_HEADER_HEIGHTS.touch) / 2 : 0;
  return { top: reach, bottom: reach };
}

/**
 * How far down an item's first glyph starts (`glyphTop`) and how far up its last glyph or text
 * line ends (`contentEnd`) at `scale`. Glyphs keep their size and stay centered in taller slots.
 */
function placed(kind: SidebarItemKind, sizing: ControlSizing, scale: number) {
  const glyph = LEADING_GLYPH[sizing];
  if (kind === "row") {
    const pad = scaleSidebarMetric(SIDEBAR_ROW_PADDING, scale);
    const title = scaleSidebarMetric(SIDEBAR_ROW_TITLE_LINE, scale);
    const meta = scaleSidebarMetric(ROW_META_LINES[sizing], scale);
    const avatarInset = (title - glyph) / 2;
    return {
      glyphTop: pad + avatarInset,
      contentEnd: pad + (meta > 0 ? 0 : avatarInset),
    };
  }
  const height = sidebarItemHeight(kind, sizing, scale);
  const content = kind === "link" ? scaleSidebarMetric(SIDEBAR_TEXT_LINE, scale) : glyph;
  const inset = (height - content) / 2;
  return { glyphTop: inset, contentEnd: inset };
}

function lead(first: SidebarItemKind, sizing: ControlSizing, scale: number): number {
  return (
    scaleSidebarMetric(TITLE_TO_CONTENT[sizing], scale) -
    scaleSidebarMetric(TITLE_PADDINGS[sizing].below, scale) -
    placed(first, sizing, scale).glyphTop
  );
}

/** From the last item's gap to the next bar's top, its rule included. The rule stays 1px. */
function tail(last: SidebarItemKind, sizing: ControlSizing, scale: number): number {
  return (
    scaleSidebarMetric(SECTION_TO_TITLE[sizing], scale) -
    placed(last, sizing, scale).contentEnd -
    scaleSidebarMetric(SIDEBAR_ITEM_GAP, scale) -
    SECTION_RULES[sizing] -
    scaleSidebarMetric(TITLE_PADDINGS[sizing].above, scale)
  );
}

/** How tall the table counts an item of this kind, for code that adds the list up. */
export function sidebarItemHeight(kind: SidebarItemKind, sizing: ControlSizing, scale = 1): number {
  return scaleSidebarMetric(ITEM_HEIGHTS[kind][sizing], scale);
}

/**
 * Under a line of `height` that leads the list and centres a glyph of `glyph`, such as the phone
 * list's close button line: the first bar follows it as it follows a section.
 */
export function leadingLineGap(height: number, glyph: SizingValue): LayoutValue {
  return bySizing(
    perSizing(
      (sizing) =>
        SECTION_TO_TITLE[sizing] -
        (height - glyph[sizing]) / 2 -
        SECTION_RULES[sizing] -
        TITLE_PADDINGS[sizing].above,
    ),
  );
}

/** Top padding of a section body that starts with this item. */
export function sectionBodyLead(first: SidebarItemKind, scale = 1): LayoutValue {
  return bySizing(perSizing((sizing) => lead(first, sizing, scale)));
}

/** Bottom padding of a section body that ends with this item. */
export function sectionBodyTail(last: SidebarItemKind, scale = 1): LayoutValue {
  return bySizing(perSizing((sizing) => tail(last, sizing, scale)));
}

/** A ruled bar: the scaled header, plus the unscaled rule (0 touch-sized, 1 pointer-sized). */
function scaledRuledSectionHeaderHeight(scale = 1): LayoutValue {
  return bySizing(
    perSizing(
      (sizing) => scaleSidebarMetric(SECTION_HEADER_HEIGHTS[sizing], scale) + SECTION_RULES[sizing],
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

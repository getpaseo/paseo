import { describe, expect, it, vi } from "vitest";
import { iconSizeFor, type ControlSizing } from "@/components/ui/control-geometry";

// Pin this platform's default interface size to the native default (15) so the single-argument
// `sidebarScale` calls below pin the default parameter itself, not this environment's default.
vi.mock("@/constants/presentation", async (importOriginal: () => Promise<unknown>) => {
  const actual = (await importOriginal()) as typeof import("@/constants/presentation");
  return { ...actual, initialUiBaseFontSize: 15 };
});
import {
  scaleSidebarLayout,
  scaleSidebarMetric,
  sidebarScale,
  leadingLineGap,
  sectionBodyLead,
  sectionBodyTail,
  SIDEBAR_FOLDED_SECTION_TAIL,
  SIDEBAR_ITEM_GAP,
  SIDEBAR_ROW_PADDING,
  SIDEBAR_ROW_TITLE_LINE,
  SIDEBAR_SECTION_RULE,
  SIDEBAR_SECTION_TITLE_PADDING_BOTTOM,
  SIDEBAR_SECTION_TITLE_PADDING_TOP,
  SIDEBAR_TEXT_LINE,
  sidebarItemHeight,
  type SidebarItemKind,
} from "./sidebar-metrics";

// The unit runtime has no touch primary pointer: `xs` holds the touch value, `md` the pointer one.
interface Layout {
  xs: number;
  md: number;
}
const BREAKPOINT = { touch: "xs", pointer: "md" } as const satisfies Record<ControlSizing, string>;
function at(value: unknown, sizing: ControlSizing): number {
  return (value as Layout)[BREAKPOINT[sizing]];
}

const KINDS: SidebarItemKind[] = ["row", "headerRow", "groupHeader", "link"];
const SIZINGS: ControlSizing[] = ["touch", "pointer"];
/** The two distances the sidebar spaces sections by. */
const TITLE_TO_CONTENT = { touch: 16, pointer: 21 };
const SECTION_TO_TITLE = { touch: 32, pointer: 29 };

/**
 * Where each kind draws, from its own layout: a one-line item centres its glyph or label, a
 * workspace row centres its avatar on its title line, and touch-sized ends on its meta line.
 */
function drawnContent(kind: SidebarItemKind, sizing: ControlSizing) {
  const height = sidebarItemHeight(kind, sizing);
  const glyph = iconSizeFor("md")[sizing];
  if (kind === "link") {
    const inset = (height - SIDEBAR_TEXT_LINE) / 2;
    return { top: inset, bottomInset: inset };
  }
  if (kind === "row") {
    const avatarInset = SIDEBAR_ROW_PADDING + (SIDEBAR_ROW_TITLE_LINE - glyph) / 2;
    return {
      top: avatarInset,
      bottomInset: sizing === "touch" ? SIDEBAR_ROW_PADDING : avatarInset,
    };
  }
  const inset = (height - glyph) / 2;
  return { top: inset, bottomInset: inset };
}

describe("sidebar section spacing", () => {
  for (const sizing of SIZINGS) {
    describe(sizing, () => {
      for (const kind of KINDS) {
        it(`puts the first ${kind}'s glyph the same distance under the title line`, () => {
          const titleToGlyph =
            at(SIDEBAR_SECTION_TITLE_PADDING_BOTTOM, sizing) +
            at(sectionBodyLead(kind), sizing) +
            drawnContent(kind, sizing).top;
          expect(titleToGlyph).toBe(TITLE_TO_CONTENT[sizing]);
        });

        it(`puts the next title line the same distance under a last ${kind}`, () => {
          const contentToTitle =
            drawnContent(kind, sizing).bottomInset +
            SIDEBAR_ITEM_GAP +
            at(sectionBodyTail(kind), sizing) +
            at(SIDEBAR_SECTION_RULE, sizing) +
            at(SIDEBAR_SECTION_TITLE_PADDING_TOP, sizing);
          expect(contentToTitle).toBe(SECTION_TO_TITLE[sizing]);
        });
      }
    });
  }

  it("ends a folded touch section as an open one ends, and stacks folded pointer bars", () => {
    const foldedTitleToNextTitle = (sizing: ControlSizing) =>
      at(SIDEBAR_SECTION_TITLE_PADDING_BOTTOM, sizing) +
      at(SIDEBAR_FOLDED_SECTION_TAIL, sizing) +
      at(SIDEBAR_SECTION_RULE, sizing) +
      at(SIDEBAR_SECTION_TITLE_PADDING_TOP, sizing);
    expect(foldedTitleToNextTitle("touch")).toBe(SECTION_TO_TITLE.touch);
    expect(at(SIDEBAR_FOLDED_SECTION_TAIL, "pointer")).toBe(0);
  });

  it("draws section rules only pointer-sized", () => {
    expect(at(SIDEBAR_SECTION_RULE, "touch")).toBe(0);
    expect(at(SIDEBAR_SECTION_RULE, "pointer")).toBe(1);
  });

  it("puts the first title under the phone's close-button line as under a section", () => {
    const LINE = 44;
    const glyph = iconSizeFor("sm");
    const gap = leadingLineGap(LINE, glyph);
    for (const sizing of SIZINGS) {
      const glyphToTitle =
        (LINE - glyph[sizing]) / 2 +
        at(gap, sizing) +
        at(SIDEBAR_SECTION_RULE, sizing) +
        at(SIDEBAR_SECTION_TITLE_PADDING_TOP, sizing);
      expect(glyphToTitle).toBe(SECTION_TO_TITLE[sizing]);
    }
  });
});

describe("sidebar rows scale with the interface size", () => {
  it("keeps the default dimensions and rounds larger dimensions", () => {
    // Two-argument calls pin the denominator explicitly; the single-argument calls at the end
    // rely on the mocked platform default above (15), not on this environment's default (14).
    expect(sidebarScale(14, 14)).toBe(1);
    expect(sidebarScale(10, 14)).toBe(1);
    expect(sidebarScale(21, 14)).toBe(1.5);
    expect(sidebarScale(15, 15)).toBe(1);
    expect(sidebarScale(21, 15)).toBe(1.4);
    expect(sidebarScale(15)).toBe(1);
    expect(scaleSidebarLayout({ xs: 44, md: 36 }, sidebarScale(14, 14))).toEqual({
      xs: 44,
      md: 36,
    });
    expect(scaleSidebarLayout({ xs: 44, md: 36 }, sidebarScale(21, 14))).toEqual({
      xs: 66,
      md: 54,
    });
    expect(
      [36, 30, 24, 32, 20, 16, 13].map((n) => scaleSidebarMetric(n, sidebarScale(14, 14))),
    ).toEqual([36, 30, 24, 32, 20, 16, 13]);
    expect(
      [36, 30, 24, 32, 20, 16, 13].map((n) => scaleSidebarMetric(n, sidebarScale(21, 14))),
    ).toEqual([54, 45, 36, 48, 30, 24, 20]);
  });
});

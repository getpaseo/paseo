import { describe, expect, it } from "vitest";
import {
  treeRowPaddingLeft,
  WORKSPACE_PANE_TRAILING_GLYPH_RAIL,
} from "@/components/tree-primitives";
import { TOOLBAR_LABEL_PADDING } from "@/components/ui/control-geometry";
import { smallIconButtonChromeFrameSize } from "@/components/ui/icon-button-chrome";
import {
  PANE_TOOLBAR_LEADING_PADDING,
  paneContentToolbarIconSize,
  paneContentToolbarTrailingPadding,
  paneContentToolbarTrailingStyle,
} from "@/components/ui/pane-content-toolbar";
import { TOOLBAR_LABEL_TRIGGER_END_PADDING } from "@/components/ui/toolbar-label-trigger";

/** Where the last control's painted edge lands, measured from the row's right edge. */
function trailingInkRail(isCompact: boolean, trailing: "glyph" | "framed"): number {
  const padding = paneContentToolbarTrailingPadding(isCompact, trailing);
  if (trailing === "framed") return padding;
  const frameOverhang =
    (smallIconButtonChromeFrameSize(isCompact) - paneContentToolbarIconSize(isCompact)) / 2;
  return padding + frameOverhang;
}

describe("pane content toolbar trailing rail", () => {
  it("lands a bare glyph on the shared rail by letting its hitbox overhang the row", () => {
    expect(trailingInkRail(false, "glyph")).toBe(WORKSPACE_PANE_TRAILING_GLYPH_RAIL);
    expect(trailingInkRail(true, "glyph")).toBe(WORKSPACE_PANE_TRAILING_GLYPH_RAIL);
    expect(paneContentToolbarTrailingPadding(true, "glyph")).toBeLessThan(
      WORKSPACE_PANE_TRAILING_GLYPH_RAIL,
    );
  });

  it("runs the row past its edge on touch, where the hitbox overhangs more than the rail", () => {
    expect(paneContentToolbarTrailingStyle(true, "glyph")).toEqual({
      paddingRight: 0,
      marginRight: paneContentToolbarTrailingPadding(true, "glyph"),
    });
    expect(paneContentToolbarTrailingStyle(false, "glyph")).toEqual({
      paddingRight: paneContentToolbarTrailingPadding(false, "glyph"),
      marginRight: 0,
    });
  });

  it("lands a framed control on the shared rail, because its frame is the ink", () => {
    expect(trailingInkRail(false, "framed")).toBe(WORKSPACE_PANE_TRAILING_GLYPH_RAIL);
    expect(trailingInkRail(true, "framed")).toBe(WORKSPACE_PANE_TRAILING_GLYPH_RAIL);
    expect(paneContentToolbarTrailingPadding(true, "framed")).toBe(
      WORKSPACE_PANE_TRAILING_GLYPH_RAIL,
    );
  });

  it("lands a label trigger's content on the shared rail and keeps its highlight off the edge", () => {
    const padding = paneContentToolbarTrailingPadding(false, "label");
    expect(padding + TOOLBAR_LABEL_TRIGGER_END_PADDING).toBe(WORKSPACE_PANE_TRAILING_GLYPH_RAIL);
    expect(padding).toBeGreaterThan(0);
    expect(paneContentToolbarTrailingPadding(true, "label")).toBe(padding);
  });

  it("pads a framed control more than a glyph, since the glyph's frame is bigger on compact", () => {
    expect(paneContentToolbarTrailingPadding(true, "framed")).toBeGreaterThan(
      paneContentToolbarTrailingPadding(true, "glyph"),
    );
    expect(paneContentToolbarTrailingPadding(false, "framed")).toBeGreaterThan(
      paneContentToolbarTrailingPadding(false, "glyph"),
    );
  });
});

describe("pane content toolbar leading rail", () => {
  it("starts a label trigger's text where the pane's tree rows start", () => {
    expect(PANE_TOOLBAR_LEADING_PADDING + TOOLBAR_LABEL_PADDING).toBe(treeRowPaddingLeft(0));
    expect(PANE_TOOLBAR_LEADING_PADDING).toBeGreaterThan(0);
  });
});

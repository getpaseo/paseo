import { describe, expect, it } from "vitest";
import { BAR_HEIGHT } from "@/constants/layout";
import { FLOATING_CONTROL_SIZE, FLOATING_GAP } from "./floating-control";
import {
  hasRenderableChild,
  resolveToolbarStyle,
  resolveWideTopRowClearance,
  resolveWideTouchTopRowPadding,
} from "./toolbar-chrome";

describe("resolveToolbarStyle", () => {
  it("uses pill chrome whenever touch is the primary pointer", () => {
    expect(resolveToolbarStyle(true)).toBe("pill");
  });

  it("keeps bare-icon chrome on pointer-primary devices regardless of window width", () => {
    expect(resolveToolbarStyle(false)).toBe("bare-icon");
  });
});

describe("resolveWideTopRowClearance", () => {
  it("keeps the 36pt desktop header height for bare-icon style", () => {
    expect(resolveWideTopRowClearance(0, "bare-icon")).toBe(BAR_HEIGHT.pointer);
    expect(resolveWideTopRowClearance(26, "bare-icon")).toBe(26 + BAR_HEIGHT.pointer);
  });

  it("reserves 12pt clearance below 48pt pills centered on the 44pt touch top row", () => {
    // Duo poses (topInset = 26): pill center = 26 + 22 = 48, pill bottom = 48 + 24 = 72,
    // plus 12pt FLOATING_GAP = 84pt.
    expect(resolveWideTopRowClearance(26, "pill")).toBe(
      26 + BAR_HEIGHT.touch / 2 + FLOATING_CONTROL_SIZE / 2 + FLOATING_GAP,
    );
    expect(resolveWideTopRowClearance(26, "pill")).toBe(84);
  });
});

describe("resolveWideTouchTopRowPadding", () => {
  it("centers 48pt pills at topInset + 22 and matches resolveWideTopRowClearance exactly", () => {
    expect(resolveWideTouchTopRowPadding(26)).toEqual({ paddingTop: 26, paddingBottom: 14 });
    expect(26 + BAR_HEIGHT.touch + 14).toBe(resolveWideTopRowClearance(26, "pill"));

    // Guard prevents clipping 2pt overhang above y=0 when topInset is 0 (e.g. tablet browser).
    expect(resolveWideTouchTopRowPadding(0)).toEqual({ paddingTop: 2, paddingBottom: 12 });
    expect(2 + BAR_HEIGHT.touch + 12).toBe(resolveWideTopRowClearance(0, "pill"));
  });
});

describe("hasRenderableChild", () => {
  it("returns false for nullish, boolean, empty arrays, and empty iterables", () => {
    expect(hasRenderableChild(null)).toBe(false);
    expect(hasRenderableChild(undefined)).toBe(false);
    expect(hasRenderableChild(false)).toBe(false);
    expect(hasRenderableChild(true)).toBe(false);
    expect(hasRenderableChild([])).toBe(false);
    expect(hasRenderableChild([null, false, [undefined, []]])).toBe(false);
    expect(hasRenderableChild(new Set())).toBe(false);
    expect(hasRenderableChild(new Set([null, false]))).toBe(false);
  });

  it("returns true when any primitive text, number, or iterable entry is present", () => {
    expect(hasRenderableChild("x")).toBe(true);
    expect(hasRenderableChild(0)).toBe(true);
    expect(hasRenderableChild([null, [false, "ok"]])).toBe(true);
    expect(hasRenderableChild(new Set([null, "item"]))).toBe(true);
  });
});

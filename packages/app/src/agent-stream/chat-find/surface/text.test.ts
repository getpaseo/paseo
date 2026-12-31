import { expect, it } from "vitest";
import { findInText, textFindReport, type TextLine } from "./text";

const TEXT = "find the Target\nthen the target  again";
/** The lines a renderer lays `TEXT` out as, wrapping the second paragraph. */
const LINES: TextLine[] = [
  { text: "find the Target", y: 0, height: 20 },
  { text: "then the ", y: 20, height: 20 },
  { text: "target  again", y: 40, height: 20 },
];

it("splits text around the active match only", () => {
  expect(findInText(TEXT, "target", 1)).toEqual({
    count: 2,
    active: { before: "find the Target\nthen the ", match: "target", after: "  again" },
  });
  expect(findInText(TEXT, "target", -1)).toEqual({ count: 2, active: null });
  expect(findInText(TEXT, "absent", 0)).toEqual({ count: 0, active: null });
});

it("treats whitespace in the query as any run of whitespace, line breaks included", () => {
  expect(findInText(TEXT, "Target then", 0).active?.match).toBe("Target\nthen");
  expect(findInText(TEXT, "target again", 0).active?.match).toBe("target  again");
});

it("places the active match on the line that draws it", () => {
  expect(textFindReport(TEXT, "target", 0, LINES)).toEqual({
    query: "target",
    count: 2,
    activeIndex: 0,
    activeRect: { top: 0, height: 20 },
  });
  expect(textFindReport(TEXT, "target", 1, LINES)?.activeRect).toEqual({ top: 40, height: 20 });
});

it("counts before layout, and waits for layout to report a highlight", () => {
  expect(textFindReport(TEXT, "target", -1, null)).toEqual({ query: "target", count: 2 });
  expect(textFindReport(TEXT, "target", 1, null)).toBeNull();
});

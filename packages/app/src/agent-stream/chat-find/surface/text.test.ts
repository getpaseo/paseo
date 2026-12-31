import { expect, it } from "vitest";
import { searchText, type TextLine } from "./text";

const TEXT = "find the Target\nthen the target  again";
/** The lines a renderer lays `TEXT` out as, wrapping the second paragraph. */
const LINES: TextLine[] = [
  { text: "find the Target", y: 0, height: 20 },
  { text: "then the ", y: 20, height: 20 },
  { text: "target  again", y: 40, height: 20 },
];

it("splits text around the active match only", () => {
  expect(searchText(TEXT, "target", 1, LINES)).toMatchObject({
    active: { before: "find the Target\nthen the ", match: "target", after: "  again" },
    report: { count: 2 },
  });
  expect(searchText(TEXT, "target", -1, LINES).active).toBeNull();
  expect(searchText(TEXT, "absent", 0, LINES)).toEqual({
    active: null,
    report: { query: "absent", count: 0 },
  });
});

it("treats whitespace in the query as any run of whitespace, line breaks included", () => {
  expect(searchText(TEXT, "Target then", 0, null).active?.match).toBe("Target\nthen");
  expect(searchText(TEXT, "target again", 0, null).active?.match).toBe("target  again");
});

it("places the active match on the line that draws it", () => {
  expect(searchText(TEXT, "target", 0, LINES).report).toEqual({
    query: "target",
    count: 2,
    activeIndex: 0,
    activeRect: { top: 0, height: 20 },
  });
  expect(searchText(TEXT, "target", 1, LINES).report?.activeRect).toEqual({ top: 40, height: 20 });
});

it("counts before layout, and waits for layout to report a highlight", () => {
  expect(searchText(TEXT, "target", -1, null).report).toEqual({ query: "target", count: 2 });
  expect(searchText(TEXT, "target", 1, null).report).toBeNull();
});

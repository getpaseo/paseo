import { describe, expect, it } from "vitest";
import { findTextChange, normalizeLineBreaks, normalizeSelection } from "./text-change";

function apply(before: string, after: string): string {
  const change = findTextChange(before, after);
  if (!change) return before;
  return before.slice(0, change.start) + change.insert + before.slice(change.end);
}

describe("findTextChange", () => {
  it("finds nothing between equal texts", () => {
    expect(findTextChange("same", "same")).toBeNull();
  });

  it("replaces only the part that differs", () => {
    expect(findTextChange("run /co now", "run /compact now")).toEqual({
      start: 7,
      end: 7,
      insert: "mpact",
    });
    expect(findTextChange("hello world", "hello")).toEqual({ start: 5, end: 11, insert: "" });
  });

  it("never splits an emoji when its neighbor changes", () => {
    const change = findTextChange("a😀b", "a😃b");
    expect(change).toEqual({ start: 1, end: 3, insert: "😃" });
    expect(apply("😀😀", "😀😃😀")).toBe("😀😃😀");
    expect(apply("x😀", "x😀😀")).toBe("x😀😀");
  });

  it("turns the empty text into any text and back", () => {
    expect(findTextChange("", "draft")).toEqual({ start: 0, end: 0, insert: "draft" });
    expect(findTextChange("draft", "")).toEqual({ start: 0, end: 5, insert: "" });
  });
});

describe("normalizeLineBreaks", () => {
  it("turns every line break style into a line feed", () => {
    expect(normalizeLineBreaks("a\r\nb\rc\nd")).toBe("a\nb\nc\nd");
  });
});

describe("normalizeSelection", () => {
  it("moves offsets past carriage returns onto the normalized text", () => {
    expect(normalizeSelection("a\r\nb\rc", { start: 3, end: 6 })).toEqual({ start: 2, end: 5 });
  });

  it("puts an offset inside a CRLF after the line break", () => {
    expect(normalizeSelection("a\r\nb", { start: 2, end: 2 })).toEqual({ start: 2, end: 2 });
  });
});

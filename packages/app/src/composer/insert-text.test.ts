import { describe, expect, it } from "vitest";
import { insertAtSelection, insertSpacedAtSelection } from "./insert-text";

describe("insertAtSelection", () => {
  it("inserts at the caret and moves the caret after the insertion", () => {
    expect(insertAtSelection({ text: "ab", selection: { start: 1, end: 1 } }, "XY")).toEqual({
      text: "aXYb",
      selection: { start: 3, end: 3 },
    });
  });

  it("replaces the selection, however it was dragged", () => {
    expect(insertAtSelection({ text: "abcd", selection: { start: 3, end: 1 } }, "-")).toEqual({
      text: "a-d",
      selection: { start: 2, end: 2 },
    });
  });
});

describe("insertSpacedAtSelection", () => {
  it("separates the insertion from the words on either side", () => {
    expect(
      insertSpacedAtSelection({ text: "open this", selection: { start: 9, end: 9 } }, "C:\\work"),
    ).toEqual({
      text: "open this C:\\work ",
      selection: { start: 18, end: 18 },
    });
    expect(
      insertSpacedAtSelection({ text: "seeplease", selection: { start: 3, end: 3 } }, "/tmp/a"),
    ).toEqual({
      text: "see /tmp/a please",
      selection: { start: 11, end: 11 },
    });
  });

  it("adds no space where whitespace or the start of the text already separates", () => {
    expect(
      insertSpacedAtSelection({ text: "a \nb", selection: { start: 2, end: 2 } }, "/tmp/a"),
    ).toEqual({
      text: "a /tmp/a\nb",
      selection: { start: 8, end: 8 },
    });
    expect(
      insertSpacedAtSelection({ text: "", selection: { start: 0, end: 0 } }, "/tmp/a"),
    ).toEqual({ text: "/tmp/a ", selection: { start: 7, end: 7 } });
  });
});

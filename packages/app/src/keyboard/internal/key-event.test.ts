import { describe, expect, it } from "vitest";
import { parseBindingChord } from "./key-event";

describe("parseBindingChord", () => {
  it("yields an empty chord for a binding that ships without a default combo", () => {
    expect(parseBindingChord("")).toEqual([]);
  });

  it("parses a normal combo into one step", () => {
    expect(parseBindingChord("Ctrl+T")).toHaveLength(1);
  });

  it("parses a chord into one step per combo", () => {
    expect(parseBindingChord("Ctrl+W S")).toHaveLength(2);
  });

  it("still throws on an unparseable combo", () => {
    expect(() => parseBindingChord("Ctrl+Nonsense")).toThrow();
  });
});

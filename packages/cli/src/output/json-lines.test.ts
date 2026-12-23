import { describe, expect, it } from "vitest";
import { createJsonLineWriter, usesJsonOutput } from "./json-lines.js";

describe("usesJsonOutput", () => {
  it.each([
    [{ json: true }, true],
    [{ format: "json" }, true],
    [{ format: " JSON " }, true],
    [{ format: "table" }, false],
    [{}, false],
  ])("%j selects JSON: %s", (options, expected) => {
    expect(usesJsonOutput(options)).toBe(expected);
  });
});

describe("createJsonLineWriter", () => {
  it("writes each item as one parseable line and keeps unknown nested fields", () => {
    const items = [
      { type: "user_message", text: "hello\n한국어" },
      { type: "future", nested: { x: [1, null, true] } },
    ];
    const chunks: string[] = [];
    const writer = createJsonLineWriter((chunk) => chunks.push(chunk));
    for (const item of items) writer.push(item);
    const lines = chunks.join("").split("\n");
    expect(lines.pop()).toBe("");
    expect(lines.map((line) => JSON.parse(line))).toEqual(items);
  });
});

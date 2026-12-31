import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { findPattern } from "./pattern";

// Native Markdown find runs these same vectors in its Rust tests. CI does not run those, so run
// `cargo test` on that crate after changing a vector or this rule.
const VECTORS = new URL(
  "../../../../react-native-enriched-markdown/desktop/find-vectors.json",
  import.meta.url,
);

interface Vector {
  name: string;
  query: string;
  text: string;
  /** UTF-16 offsets. */
  ranges: [number, number][];
}

const vectors = JSON.parse(readFileSync(VECTORS, "utf8")) as Vector[];

describe("findPattern", () => {
  it.each(vectors)("$name", ({ query, text, ranges }) => {
    const pattern = findPattern(query);
    const found = pattern
      ? Array.from(text.matchAll(pattern), (match) => [match.index, match.index + match[0].length])
      : [];

    expect(found).toEqual(ranges);
  });
});

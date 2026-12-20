import { describe, expect, it } from "vitest";
import { fragmentTextForRange } from "./model";
import { nativeTextRuns, type NativeTextRun } from "./native-text-runs";
import type { DiffCell, DiffFragment, DiffGrapheme, DiffTokenRun } from "./types";

function referenceNativeTextRuns(cell: DiffCell, fragment: DiffFragment): NativeTextRun[] {
  return cell.tokens.flatMap((token) => {
    const start = Math.max(fragment.start, token.start);
    const end = Math.min(fragment.end, token.end);
    if (end <= start) return [];
    let left = 0;
    for (const grapheme of fragment.graphemes) {
      if (grapheme.end <= start) left += grapheme.width;
    }
    return [{ color: token.color, left, text: fragmentTextForRange(fragment, start, end) }];
  });
}

function makeCell(content: string, tokens: DiffTokenRun[], fragments: DiffFragment[]): DiffCell {
  return {
    type: "context",
    content,
    lineNumber: 1,
    tokens,
    fragments,
    reviewTarget: null,
    sourceIdentity: { hunkIndex: 0, lineIndex: 1, side: "new" },
  };
}

describe("native diff text runs", () => {
  it("positions adjacent token text without redrawing through clipped color bands", () => {
    const fragment: DiffFragment = {
      start: 0,
      end: 6,
      text: "import",
      width: 42,
      top: 0,
      baseline: 14,
      graphemes: [..."import"].map((text, index) => ({
        start: index,
        end: index + 1,
        text,
        width: 7,
      })),
    };
    const cell = makeCell(
      "import",
      [
        { start: 0, end: 2, color: "purple" },
        { start: 2, end: 6, color: "blue" },
      ],
      [fragment],
    );

    expect(nativeTextRuns(cell, fragment)).toEqual([
      { color: "purple", left: 0, text: "im" },
      { color: "blue", left: 14, text: "port" },
    ]);
  });

  it("matches reference output on syntax-dense 200-token lines with fractional widths", () => {
    const colors = ["#c678dd", "#61afef", "#98c379", "#e5c07b", "#e06c75", "#abb2bf"];
    const tokens: DiffTokenRun[] = [];
    const graphemes: DiffGrapheme[] = [];
    let offset = 0;
    let totalWidth = 0;
    let text = "";

    for (let t = 0; t < 200; t += 1) {
      let tokenText = `arg${t},`;
      if (t % 3 === 0) tokenText = `fn${t}`;
      else if (t % 3 === 1) tokenText = " = ";
      const tokenStart = offset;
      for (const ch of tokenText) {
        const width = 6.75 + (offset % 5) * 0.13;
        graphemes.push({ start: offset, end: offset + ch.length, text: ch, width });
        totalWidth += width;
        offset += ch.length;
        text += ch;
      }
      tokens.push({ start: tokenStart, end: offset, color: colors[t % colors.length]! });
    }

    const fragment: DiffFragment = {
      start: 0,
      end: offset,
      text,
      width: totalWidth,
      top: 0,
      baseline: 14,
      graphemes,
    };
    const cell = makeCell(text, tokens, [fragment]);

    expect(nativeTextRuns(cell, fragment)).toEqual(referenceNativeTextRuns(cell, fragment));
  });

  it("matches reference output across wrapped fragments and out-of-fragment tokens", () => {
    const line = "const result = computeValue(alpha, beta, gamma) + delta;";
    const tokens: DiffTokenRun[] = [
      { start: 0, end: 5, color: "keyword" },
      { start: 5, end: 12, color: "ident" },
      { start: 12, end: 15, color: "op" },
      { start: 15, end: 27, color: "call" },
      { start: 27, end: 47, color: "args" },
      { start: 47, end: 56, color: "tail" },
    ];
    const makeFragment = (start: number, end: number, top: number): DiffFragment => {
      const graphemes: DiffGrapheme[] = [];
      let width = 0;
      for (let i = start; i < end; i += 1) {
        const w = 7.2;
        graphemes.push({ start: i, end: i + 1, text: line[i]!, width: w });
        width += w;
      }
      return {
        start,
        end,
        text: line.slice(start, end),
        width,
        top,
        baseline: top + 14,
        graphemes,
      };
    };

    const fragments = [
      makeFragment(0, 18, 0),
      makeFragment(18, 36, 18),
      makeFragment(36, line.length, 36),
    ];
    const cell = makeCell(line, tokens, fragments);

    for (const fragment of fragments) {
      expect(nativeTextRuns(cell, fragment)).toEqual(referenceNativeTextRuns(cell, fragment));
    }

    // Single token covering the entire middle fragment
    const singleTokenCell = makeCell(line, [{ start: 10, end: 50, color: "span" }], fragments);
    expect(nativeTextRuns(singleTokenCell, fragments[1]!)).toEqual(
      referenceNativeTextRuns(singleTokenCell, fragments[1]!),
    );
  });

  it("handles Unicode/emoji graphemes, expanded tabs, and mid-grapheme token splits", () => {
    const family = "👨‍👩‍👧‍👦"; // 11 UTF-16 code units
    const rocket = "🚀"; // 2 UTF-16 code units
    const combining = "e\u0301"; // 2 UTF-16 code units
    const parts: Array<{ raw: string; display: string; width: number }> = [
      { raw: "\t", display: "  ", width: 14.4 },
      { raw: family, display: family, width: 16.5 },
      { raw: " ", display: " ", width: 7.2 },
      { raw: rocket, display: rocket, width: 14.0 },
      { raw: combining, display: combining, width: 7.5 },
      { raw: "漢", display: "漢", width: 14.4 },
    ];

    let offset = 0;
    let totalWidth = 0;
    let rawText = "";
    let displayText = "";
    const graphemes: DiffGrapheme[] = [];
    for (const part of parts) {
      graphemes.push({
        start: offset,
        end: offset + part.raw.length,
        text: part.display,
        width: part.width,
      });
      offset += part.raw.length;
      totalWidth += part.width;
      rawText += part.raw;
      displayText += part.display;
    }

    const fragment: DiffFragment = {
      start: 0,
      end: offset,
      text: displayText,
      width: totalWidth,
      top: 0,
      baseline: 14,
      graphemes,
    };

    // Normal grapheme-aligned tokens
    const alignedTokens: DiffTokenRun[] = [
      { start: 0, end: 1, color: "tab" },
      { start: 1, end: 1 + family.length, color: "emoji" },
      { start: 1 + family.length, end: 2 + family.length + rocket.length, color: "mixed" },
      { start: 2 + family.length + rocket.length, end: offset, color: "tail" },
    ];
    const alignedCell = makeCell(rawText, alignedTokens, [fragment]);
    expect(nativeTextRuns(alignedCell, fragment)).toEqual(
      referenceNativeTextRuns(alignedCell, fragment),
    );

    // Mid-grapheme split inside the ZWJ family emoji
    const splitTokens: DiffTokenRun[] = [
      { start: 0, end: 5, color: "a" },
      { start: 5, end: 1 + family.length, color: "b" },
      { start: 1 + family.length, end: offset, color: "c" },
    ];
    const splitCell = makeCell(rawText, splitTokens, [fragment]);
    expect(nativeTextRuns(splitCell, fragment)).toEqual(
      referenceNativeTextRuns(splitCell, fragment),
    );
  });

  it("preserves exact results for overlapping, unsorted, gapped, and empty-grapheme inputs", () => {
    const fragment: DiffFragment = {
      start: 0,
      end: 8,
      text: "abcdefgh",
      width: 56.8,
      top: 0,
      baseline: 14,
      graphemes: [..."abcdefgh"].map((ch, i) => ({
        start: i,
        end: i + 1,
        text: ch,
        width: 7.1,
      })),
    };

    const edgeTokenSets: DiffTokenRun[][] = [
      [],
      // Gapped tokens
      [
        { start: 0, end: 2, color: "a" },
        { start: 5, end: 7, color: "b" },
      ],
      // Overlapping tokens
      [
        { start: 0, end: 5, color: "a" },
        { start: 2, end: 6, color: "b" },
        { start: 4, end: 8, color: "c" },
      ],
      // Unsorted tokens
      [
        { start: 5, end: 8, color: "c" },
        { start: 0, end: 3, color: "a" },
        { start: 2, end: 6, color: "b" },
      ],
    ];

    for (const tokens of edgeTokenSets) {
      const cell = makeCell("abcdefgh", tokens, [fragment]);
      expect(nativeTextRuns(cell, fragment)).toEqual(referenceNativeTextRuns(cell, fragment));
    }

    // Empty graphemes with non-empty fragment text
    const emptyGraphemeFragment: DiffFragment = {
      start: 0,
      end: 4,
      text: "test",
      width: 28,
      top: 0,
      baseline: 14,
      graphemes: [],
    };
    const fullSpanCell = makeCell(
      "test",
      [
        { start: 0, end: 4, color: "full" },
        { start: 1, end: 3, color: "partial" },
      ],
      [emptyGraphemeFragment],
    );
    expect(nativeTextRuns(fullSpanCell, emptyGraphemeFragment)).toEqual(
      referenceNativeTextRuns(fullSpanCell, emptyGraphemeFragment),
    );
  });
});

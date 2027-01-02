import { describe, expect, test } from "vitest";

import { type ClaudeSessionCandidate, selectRecentClaudeSessionCandidates } from "./agent.js";

function makeCandidate(index: number, mtimeMs: number): ClaudeSessionCandidate {
  return {
    path: `/tmp/claude/projects/proj-${index % 17}/session-${index}.jsonl`,
    mtime: new Date(mtimeMs),
    cacheKey: `/tmp/claude/projects/proj-${index % 17}/session-${index}.jsonl\u00001:${index}:1024:${mtimeMs}:${mtimeMs}`,
  };
}

function baselineSelect(
  candidates: readonly ClaudeSessionCandidate[],
  limit: number,
): ClaudeSessionCandidate[] {
  const maxResults = Math.floor(limit);
  if (candidates.length === 0 || !(maxResults > 0)) {
    return [];
  }
  return candidates
    .slice()
    .sort((a, b) => b.mtime.getTime() - a.mtime.getTime())
    .slice(0, maxResults);
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("selectRecentClaudeSessionCandidates", () => {
  test("handles empty input and non-positive or NaN limits", () => {
    const candidates = [makeCandidate(0, 1000), makeCandidate(1, 2000)];
    expect(selectRecentClaudeSessionCandidates([], 20)).toEqual([]);
    expect(selectRecentClaudeSessionCandidates(candidates, 0)).toEqual([]);
    expect(selectRecentClaudeSessionCandidates(candidates, -5)).toEqual([]);
    expect(selectRecentClaudeSessionCandidates(candidates, Number.NaN)).toEqual([]);
  });

  test("handles limit = 1 fast path with ties and single-element input", () => {
    const single = [makeCandidate(0, 1_700_000_000_000)];
    expect(selectRecentClaudeSessionCandidates(single, 1)).toEqual(single);
    expect(selectRecentClaudeSessionCandidates(single, 20)).toEqual(single);

    const tied = [
      makeCandidate(0, 1000),
      makeCandidate(1, 3000),
      makeCandidate(2, 3000),
      makeCandidate(3, 2000),
      makeCandidate(4, 3000),
    ];
    expect(selectRecentClaudeSessionCandidates(tied, 1)).toEqual(baselineSelect(tied, 1));
    expect(selectRecentClaudeSessionCandidates(tied, 1)[0]).toBe(tied[1]);
  });

  test("preserves exact descending order and stable tie-breaking for limit = 20, 50, and >N", () => {
    const base = 1_730_000_000_000;
    const candidates: ClaudeSessionCandidate[] = [];
    for (let i = 0; i < 200; i += 1) {
      // Create deliberate clusters of identical timestamps.
      const bucket = (i * 37) % 15;
      candidates.push(makeCandidate(i, base + bucket * 1000));
    }
    const snapshot = candidates.slice();

    for (const limit of [1, 2, 5, 20, 50, 100, 150, 200, 500, Number.POSITIVE_INFINITY, 20.9]) {
      const actual = selectRecentClaudeSessionCandidates(candidates, limit);
      const expected = baselineSelect(candidates, limit);
      expect(actual).toEqual(expected);
      // Verify exact object identity (not just structural equality) to confirm stable tie-breaking.
      for (let i = 0; i < actual.length; i += 1) {
        expect(actual[i]).toBe(expected[i]);
      }
    }

    // Input array must not be mutated.
    expect(candidates).toEqual(snapshot);
  });

  test("handles all-equal mtimes stably across scalar, heap, and fallback paths", () => {
    const ts = 1_730_000_000_000;
    const candidates = Array.from({ length: 120 }, (_, i) => makeCandidate(i, ts));
    for (const limit of [1, 2, 20, 50, 60, 80, 120, 200]) {
      const actual = selectRecentClaudeSessionCandidates(candidates, limit);
      const expected = baselineSelect(candidates, limit);
      expect(actual).toEqual(expected);
      expect(actual.map((c) => c.path)).toEqual(
        candidates.slice(0, Math.min(limit, candidates.length)).map((c) => c.path),
      );
    }
  });

  test("matches baseline exactly when invalid (NaN) dates appear at any position", () => {
    const cases: ClaudeSessionCandidate[][] = [
      // NaN at index 0
      [
        makeCandidate(0, Number.NaN),
        makeCandidate(1, 5000),
        makeCandidate(2, 3000),
        makeCandidate(3, 8000),
        makeCandidate(4, 1000),
      ],
      // NaN inside first k
      [
        makeCandidate(0, 2000),
        makeCandidate(1, Number.NaN),
        makeCandidate(2, 9000),
        makeCandidate(3, 4000),
        makeCandidate(4, 7000),
        makeCandidate(5, 6000),
      ],
      // NaN after first k
      [
        makeCandidate(0, 1000),
        makeCandidate(1, 2000),
        makeCandidate(2, 3000),
        makeCandidate(3, 4000),
        makeCandidate(4, Number.NaN),
        makeCandidate(5, 5000),
        makeCandidate(6, 6000),
      ],
      // All NaN
      [makeCandidate(0, Number.NaN), makeCandidate(1, Number.NaN), makeCandidate(2, Number.NaN)],
    ];

    for (const candidates of cases) {
      for (const limit of [1, 2, 3, 5, 10]) {
        const actual = selectRecentClaudeSessionCandidates(candidates, limit);
        const expected = baselineSelect(candidates, limit);
        expect(actual).toEqual(expected);
        for (let i = 0; i < actual.length; i += 1) {
          expect(actual[i]).toBe(expected[i]);
        }
      }
    }
  });

  test("matches baseline across randomized distributions and limits", () => {
    const rand = createMulberry32(0xc1a0de55);
    const base = 1_730_000_000_000;
    const sizes = [1, 2, 3, 15, 50, 128, 500];
    const limits = [0, 1, 2, 10, 20, 50, 100, 600];

    for (const size of sizes) {
      // Uniform random
      const uniform = Array.from({ length: size }, (_, i) =>
        makeCandidate(i, base + Math.floor(rand() * 100_000)),
      );
      // Strictly ascending (worst case for min-heap replacements)
      const ascending = Array.from({ length: size }, (_, i) => makeCandidate(i, base + i * 1000));
      // Strictly descending
      const descending = Array.from({ length: size }, (_, i) =>
        makeCandidate(i, base + (size - i) * 1000),
      );
      // Heavy ties (only 5 distinct timestamps)
      const heavyTies = Array.from({ length: size }, (_, i) =>
        makeCandidate(i, base + Math.floor(rand() * 5) * 1000),
      );

      for (const dataset of [uniform, ascending, descending, heavyTies]) {
        for (const limit of limits) {
          const actual = selectRecentClaudeSessionCandidates(dataset, limit);
          const expected = baselineSelect(dataset, limit);
          expect(actual.length).toBe(expected.length);
          for (let i = 0; i < actual.length; i += 1) {
            expect(actual[i]).toBe(expected[i]);
          }
        }
      }
    }
  });
});

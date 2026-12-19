import { describe, expect, test } from "vitest";
import {
  getOpenCodeSessionTimestamp,
  selectTopOpenCodeSessions,
  type OpenCodeSessionTimestampSource,
} from "./opencode-agent.js";

interface TestOpenCodeSession extends OpenCodeSessionTimestampSource {
  id: string;
}

function baselineSelectTopOpenCodeSessions<TSession extends OpenCodeSessionTimestampSource>(
  sessions: readonly TSession[],
  limit?: number,
): TSession[] {
  const sorted = sessions
    .slice()
    .sort((left, right) => getOpenCodeSessionTimestamp(right) - getOpenCodeSessionTimestamp(left));
  if (limit === undefined) {
    return sorted;
  }
  const maxResults = Math.floor(limit);
  if (!(maxResults > 0)) {
    return [];
  }
  return sorted.slice(0, maxResults);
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

describe("selectTopOpenCodeSessions", () => {
  test("handles empty and single-element inputs across limits", () => {
    expect(selectTopOpenCodeSessions([], 0)).toEqual([]);
    expect(selectTopOpenCodeSessions([], 1)).toEqual([]);
    expect(selectTopOpenCodeSessions([], 20)).toEqual([]);
    expect(selectTopOpenCodeSessions([], undefined)).toEqual([]);

    const single: TestOpenCodeSession[] = [{ id: "only", time: { updated: 1000 } }];
    expect(selectTopOpenCodeSessions(single, 0)).toEqual([]);
    expect(selectTopOpenCodeSessions(single, -5)).toEqual([]);
    expect(selectTopOpenCodeSessions(single, Number.NaN)).toEqual([]);
    expect(selectTopOpenCodeSessions(single, 1)).toEqual(single);
    expect(selectTopOpenCodeSessions(single, 20)).toEqual(single);
    expect(selectTopOpenCodeSessions(single, undefined)).toEqual(single);
    expect(selectTopOpenCodeSessions(single, Number.POSITIVE_INFINITY)).toEqual(single);
  });

  test("does not mutate the input array", () => {
    const sessions: TestOpenCodeSession[] = [
      { id: "s1", time: { updated: 100 } },
      { id: "s2", time: { updated: 300 } },
      { id: "s3", time: { updated: 200 } },
    ];
    const snapshot = sessions.slice();

    expect(selectTopOpenCodeSessions(sessions, 2).map((s) => s.id)).toEqual(["s2", "s3"]);
    expect(sessions).toEqual(snapshot);
  });

  test("handles missing, partial, zero, and negative timestamps", () => {
    const sessions: TestOpenCodeSession[] = [
      { id: "missing_time" },
      { id: "empty_time", time: {} },
      { id: "created_only", time: { created: 500 } },
      { id: "updated_zero_over_created", time: { created: 999, updated: 0 } },
      { id: "updated_wins", time: { created: 2000, updated: 1000 } },
      { id: "negative_updated", time: { updated: -100 } },
      { id: "highest", time: { updated: 1500 } },
    ];

    for (const limit of [0, 1, 2, 3, 5, 7, 20, undefined]) {
      expect(selectTopOpenCodeSessions(sessions, limit)).toEqual(
        baselineSelectTopOpenCodeSessions(sessions, limit),
      );
    }
  });

  test("preserves stable input order on equal timestamps across scalar, heap, and full paths", () => {
    const sessions: TestOpenCodeSession[] = [];
    for (let i = 0; i < 120; i += 1) {
      const bucket = i % 4;
      sessions.push({
        id: `ses_${i}`,
        time: { updated: 10_000 + bucket * 1_000 },
      });
    }

    for (const limit of [0, 1, 2, 10, 20, 50, 60, 61, 100, 120, 150, undefined]) {
      expect(selectTopOpenCodeSessions(sessions, limit)).toEqual(
        baselineSelectTopOpenCodeSessions(sessions, limit),
      );
    }
  });

  test("preserves exact NaN and Infinity parity with Array.prototype.sort across all paths", () => {
    const cases: TestOpenCodeSession[][] = [
      [
        { id: "nan_first", time: { updated: Number.NaN } },
        { id: "a", time: { updated: 200 } },
        { id: "b", time: { updated: 500 } },
        { id: "c", time: { updated: 300 } },
        { id: "d", time: { updated: 100 } },
      ],
      [
        { id: "a", time: { updated: 200 } },
        { id: "b", time: { updated: 500 } },
        { id: "nan_mid", time: { updated: Number.NaN } },
        { id: "c", time: { updated: 300 } },
        { id: "d", time: { updated: 100 } },
        { id: "e", time: { updated: 400 } },
      ],
      [
        { id: "a", time: { updated: 200 } },
        { id: "b", time: { updated: 500 } },
        { id: "c", time: { updated: 300 } },
        { id: "d", time: { updated: 100 } },
        { id: "nan_last", time: { updated: Number.NaN } },
      ],
      [
        { id: "inf_1", time: { updated: Number.POSITIVE_INFINITY } },
        { id: "fin_1", time: { updated: 100 } },
        { id: "ninf_1", time: { updated: Number.NEGATIVE_INFINITY } },
        { id: "inf_2", time: { updated: Number.POSITIVE_INFINITY } },
        { id: "ninf_2", time: { updated: Number.NEGATIVE_INFINITY } },
        { id: "fin_2", time: { updated: 100 } },
      ],
    ];

    for (const sessions of cases) {
      for (const limit of [0, 1, 2, 3, 4, 5, 10, undefined]) {
        expect(selectTopOpenCodeSessions(sessions, limit)).toEqual(
          baselineSelectTopOpenCodeSessions(sessions, limit),
        );
      }
    }
  });

  test("matches baseline across random, ascending, descending, and heavy-tie distributions", () => {
    const rand = createMulberry32(42);
    const distributions = ["random", "ascending", "descending", "heavy-ties"] as const;

    for (const distribution of distributions) {
      const sessions: TestOpenCodeSession[] = [];
      for (let i = 0; i < 200; i += 1) {
        let updated: number | undefined;
        let created: number | undefined;
        if (distribution === "ascending") {
          updated = 1_700_000_000_000 + i * 1_000;
        } else if (distribution === "descending") {
          updated = 1_700_000_000_000 + (200 - i) * 1_000;
        } else if (distribution === "heavy-ties") {
          updated = 1_700_000_000_000 + Math.floor(rand() * 8) * 60_000;
        } else {
          const roll = rand();
          if (roll < 0.1) {
            created = 1_700_000_000_000 + Math.floor(rand() * 100_000);
          } else if (roll < 0.15) {
            // missing both updated and created
          } else {
            updated = 1_700_000_000_000 + Math.floor(rand() * 100_000);
          }
        }
        sessions.push({
          id: `${distribution}_${i}`,
          time:
            updated === undefined && created === undefined
              ? undefined
              : {
                  ...(created !== undefined ? { created } : {}),
                  ...(updated !== undefined ? { updated } : {}),
                },
        });
      }

      for (const limit of [0, 1, 2.7, 20, 50, 99, 100, 101, 200, 250, undefined]) {
        expect(selectTopOpenCodeSessions(sessions, limit)).toEqual(
          baselineSelectTopOpenCodeSessions(sessions, limit),
        );
      }
    }
  });
});

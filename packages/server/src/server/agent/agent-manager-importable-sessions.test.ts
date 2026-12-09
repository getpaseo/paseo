import { describe, expect, test } from "vitest";
import {
  mergeTopImportableProviderSessions,
  type ManagedImportableProviderSession,
} from "./agent-manager.js";
import type { AgentProvider } from "./agent-sdk-types.js";

function makeSession(params: {
  provider?: AgentProvider;
  providerHandleId: string;
  lastActivityAt: Date | number | string;
}): ManagedImportableProviderSession {
  return {
    provider: params.provider ?? "codex",
    providerHandleId: params.providerHandleId,
    cwd: "/workspace/paseo",
    title: `Session ${params.providerHandleId}`,
    lastActivityAt:
      params.lastActivityAt instanceof Date
        ? params.lastActivityAt
        : new Date(params.lastActivityAt),
    firstPromptPreview: "First prompt",
    lastPromptPreview: "Last prompt",
  };
}

function baselineMergeTopImportableProviderSessions(
  providerResults: readonly (readonly ManagedImportableProviderSession[])[],
  limit: number,
): ManagedImportableProviderSession[] {
  if (Number.isNaN(limit) || limit <= 0) {
    return [];
  }
  const flattened = providerResults.flatMap((list) => list);
  const maxItems = Number.isFinite(limit) ? Math.trunc(limit) : flattened.length;
  if (maxItems <= 0) {
    return [];
  }
  return flattened
    .sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime())
    .slice(0, maxItems);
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

describe("mergeTopImportableProviderSessions", () => {
  test("handles empty provider lists and empty session arrays", () => {
    expect(mergeTopImportableProviderSessions([], 20)).toEqual([]);
    expect(mergeTopImportableProviderSessions([[], [], []], 20)).toEqual([]);
    expect(mergeTopImportableProviderSessions([[]], 1)).toEqual([]);
  });

  test("handles single-provider sorted and unsorted lists across limits", () => {
    const baseMs = Date.parse("2026-05-01T12:00:00.000Z");
    const unsorted = Array.from({ length: 30 }, (_, index) =>
      makeSession({
        provider: "codex",
        providerHandleId: `codex-${index}`,
        lastActivityAt: baseMs + ((index * 17) % 30) * 1000,
      }),
    );
    const sortedDesc = [...unsorted].sort(
      (a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime(),
    );
    const sortedAsc = sortedDesc.toReversed();

    for (const list of [unsorted, sortedDesc, sortedAsc]) {
      const snapshot = [...list];
      for (const limit of [
        0,
        -1,
        Number.NaN,
        0.5,
        1,
        2,
        3.9,
        20,
        30,
        50,
        Number.POSITIVE_INFINITY,
      ]) {
        const actual = mergeTopImportableProviderSessions([list], limit);
        const expected = baselineMergeTopImportableProviderSessions([list], limit);
        expect(actual).toEqual(expected);
      }
      // Must not mutate input array
      expect(list).toEqual(snapshot);
    }
  });

  test("merges multi-provider sorted and unsorted lists identically to baseline", () => {
    const baseMs = Date.parse("2026-05-01T12:00:00.000Z");
    const providers: AgentProvider[] = ["codex", "claude", "pi", "omp"];

    const unsortedProviders: ManagedImportableProviderSession[][] = [];
    for (let providerIndex = 0; providerIndex < providers.length; providerIndex += 1) {
      const provider = providers[providerIndex]!;
      const list: ManagedImportableProviderSession[] = [];
      for (let i = 0; i < 25; i += 1) {
        list.push(
          makeSession({
            provider,
            providerHandleId: `${provider}-${i}`,
            lastActivityAt: baseMs + ((i * 19 + providerIndex * 7) % 100) * 1000,
          }),
        );
      }
      unsortedProviders.push(list);
    }
    const sortedProviders: ManagedImportableProviderSession[][] = [];
    for (const list of unsortedProviders) {
      sortedProviders.push(
        [...list].sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime()),
      );
    }
    const sparseProviders = [[], unsortedProviders[0]!, [], unsortedProviders[2]!, []];

    for (const input of [unsortedProviders, sortedProviders, sparseProviders]) {
      for (const limit of [0, 1, 5, 20, 50, 100, 200]) {
        const actual = mergeTopImportableProviderSessions(input, limit);
        const expected = baselineMergeTopImportableProviderSessions(input, limit);
        expect(actual).toEqual(expected);
      }
    }
  });

  test("preserves stable input order on equal timestamps across providers", () => {
    const tNew = Date.parse("2026-05-01T12:10:00.000Z");
    const tTie = Date.parse("2026-05-01T12:05:00.000Z");
    const tOld = Date.parse("2026-05-01T12:00:00.000Z");

    const providerResults: ManagedImportableProviderSession[][] = [
      [
        makeSession({ provider: "codex", providerHandleId: "codex-tie-0", lastActivityAt: tTie }),
        makeSession({ provider: "codex", providerHandleId: "codex-old", lastActivityAt: tOld }),
        makeSession({ provider: "codex", providerHandleId: "codex-new-0", lastActivityAt: tNew }),
      ],
      [
        makeSession({ provider: "claude", providerHandleId: "claude-tie-1", lastActivityAt: tTie }),
        makeSession({ provider: "claude", providerHandleId: "claude-new-1", lastActivityAt: tNew }),
        makeSession({ provider: "claude", providerHandleId: "claude-tie-2", lastActivityAt: tTie }),
      ],
      [
        makeSession({ provider: "pi", providerHandleId: "pi-tie-3", lastActivityAt: tTie }),
        makeSession({ provider: "pi", providerHandleId: "pi-old", lastActivityAt: tOld }),
      ],
    ];

    // limit = 1 fast path
    expect(
      mergeTopImportableProviderSessions(providerResults, 1).map((s) => s.providerHandleId),
    ).toEqual(["codex-new-0"]);

    // bounded min-heap path
    expect(
      mergeTopImportableProviderSessions(providerResults, 4).map((s) => s.providerHandleId),
    ).toEqual(["codex-new-0", "claude-new-1", "codex-tie-0", "claude-tie-1"]);

    // fallback full-sort path (limit >= totalCount)
    expect(
      mergeTopImportableProviderSessions(providerResults, 20).map((s) => s.providerHandleId),
    ).toEqual([
      "codex-new-0",
      "claude-new-1",
      "codex-tie-0",
      "claude-tie-1",
      "claude-tie-2",
      "pi-tie-3",
      "codex-old",
      "pi-old",
    ]);
  });

  test("orders invalid/NaN dates deterministically after valid dates across all paths", () => {
    const providerResults: ManagedImportableProviderSession[][] = [
      [
        makeSession({
          provider: "codex",
          providerHandleId: "invalid-0",
          lastActivityAt: "not-a-date",
        }),
        makeSession({
          provider: "codex",
          providerHandleId: "older",
          lastActivityAt: "2026-05-01T10:00:00.000Z",
        }),
      ],
      [
        makeSession({
          provider: "claude",
          providerHandleId: "invalid-1",
          lastActivityAt: "invalid",
        }),
        makeSession({
          provider: "claude",
          providerHandleId: "newer",
          lastActivityAt: "2026-05-01T12:00:00.000Z",
        }),
        makeSession({
          provider: "claude",
          providerHandleId: "invalid-2",
          lastActivityAt: Number.NaN,
        }),
      ],
    ];

    // limit = 1 picks valid newer over leading NaN
    expect(
      mergeTopImportableProviderSessions(providerResults, 1).map((s) => s.providerHandleId),
    ).toEqual(["newer"]);

    // bounded heap path: valid dates descending, then NaN dates in input order
    expect(
      mergeTopImportableProviderSessions(providerResults, 3).map((s) => s.providerHandleId),
    ).toEqual(["newer", "older", "invalid-0"]);

    // fallback path: valid dates descending, then NaN dates in input order
    expect(
      mergeTopImportableProviderSessions(providerResults, 10).map((s) => s.providerHandleId),
    ).toEqual(["newer", "older", "invalid-0", "invalid-1", "invalid-2"]);

    // all-NaN input preserves original provider + index order across limit = 1, heap, and fallback
    const allInvalid: ManagedImportableProviderSession[][] = [
      [makeSession({ provider: "codex", providerHandleId: "nan-0", lastActivityAt: Number.NaN })],
      [
        makeSession({ provider: "claude", providerHandleId: "nan-1", lastActivityAt: Number.NaN }),
        makeSession({ provider: "claude", providerHandleId: "nan-2", lastActivityAt: Number.NaN }),
      ],
    ];
    expect(
      mergeTopImportableProviderSessions(allInvalid, 1).map((s) => s.providerHandleId),
    ).toEqual(["nan-0"]);
    expect(
      mergeTopImportableProviderSessions(allInvalid, 2).map((s) => s.providerHandleId),
    ).toEqual(["nan-0", "nan-1"]);
    expect(
      mergeTopImportableProviderSessions(allInvalid, 5).map((s) => s.providerHandleId),
    ).toEqual(["nan-0", "nan-1", "nan-2"]);
  });

  test("handles large limits above heap threshold (> 1024) identically to baseline", () => {
    const baseMs = Date.parse("2026-05-01T12:00:00.000Z");
    const rand = createMulberry32(0x51a7b3c9);
    const providerResults: ManagedImportableProviderSession[][] = [
      Array.from({ length: 800 }, (_, i) =>
        makeSession({
          provider: "codex",
          providerHandleId: `codex-${i}`,
          lastActivityAt: baseMs - Math.floor(rand() * 200) * 1000,
        }),
      ),
      Array.from({ length: 800 }, (_, i) =>
        makeSession({
          provider: "claude",
          providerHandleId: `claude-${i}`,
          lastActivityAt: baseMs - Math.floor(rand() * 200) * 1000,
        }),
      ),
    ];

    const actual = mergeTopImportableProviderSessions(providerResults, 1200);
    const expected = baselineMergeTopImportableProviderSessions(providerResults, 1200);
    expect(actual).toEqual(expected);
  });

  test("matches baseline across randomized multi-provider datasets and tie densities", () => {
    const baseMs = Date.parse("2026-05-01T12:00:00.000Z");
    const providers: AgentProvider[] = ["codex", "claude", "pi", "omp"];

    for (const seed of [1, 42, 1337, 99999]) {
      const rand = createMulberry32(seed);
      const providerCount = 1 + Math.floor(rand() * 6);
      const bucketCount = seed % 2 === 0 ? 15 : 5000;
      const providerResults: ManagedImportableProviderSession[][] = [];

      for (let p = 0; p < providerCount; p += 1) {
        const provider = providers[p % providers.length]!;
        const size = Math.floor(rand() * 120);
        const list: ManagedImportableProviderSession[] = [];
        for (let i = 0; i < size; i += 1) {
          list.push(
            makeSession({
              provider,
              providerHandleId: `p${p}-s${i}`,
              lastActivityAt: baseMs - Math.floor(rand() * bucketCount) * 1000,
            }),
          );
        }
        providerResults.push(list);
      }

      for (const limit of [0, 1, 2, 7, 20, 64, 500]) {
        const actual = mergeTopImportableProviderSessions(providerResults, limit);
        const expected = baselineMergeTopImportableProviderSessions(providerResults, limit);
        expect(actual).toEqual(expected);
      }
    }
  });
});

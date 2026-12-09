import { describe, expect, it } from "vitest";
import {
  selectBranchSuggestionNames,
  selectExactBranchSuggestions,
  sortBranchSuggestions,
  type BranchSuggestion,
  type BranchSuggestionMeta,
  type GitRef,
} from "./checkout-git.js";

function baselineSortBranchSuggestions(
  branchNames: readonly string[],
  branchMeta: ReadonlyMap<string, BranchSuggestionMeta>,
  query: string,
): string[] {
  const normalizedQuery = query.trim().toLowerCase();
  const hasQuery = normalizedQuery.length > 0;
  return [...branchNames].sort((a, b) => {
    if (hasQuery) {
      const aPrefix = a.toLowerCase().startsWith(normalizedQuery);
      const bPrefix = b.toLowerCase().startsWith(normalizedQuery);
      if (aPrefix !== bPrefix) {
        return aPrefix ? -1 : 1;
      }
    }

    const aDate = branchMeta.get(a)?.committerDate ?? 0;
    const bDate = branchMeta.get(b)?.committerDate ?? 0;
    if (aDate !== bDate) {
      return bDate - aDate;
    }

    return a.localeCompare(b);
  });
}

function baselineSelectDefaultBranchNames(
  branchMeta: ReadonlyMap<string, BranchSuggestionMeta>,
  query: string,
  limit: number,
): string[] {
  const maxResults = Math.floor(limit);
  if (maxResults <= 0) {
    return [];
  }
  const normalizedQuery = query.trim().toLowerCase();
  const filteredNames = Array.from(branchMeta.keys()).filter((name) =>
    normalizedQuery ? name.toLowerCase().includes(normalizedQuery) : true,
  );
  if (filteredNames.length === 0) {
    return [];
  }
  return baselineSortBranchSuggestions(filteredNames, branchMeta, normalizedQuery).slice(
    0,
    maxResults,
  );
}

function baselineSelectExactBranchSuggestions(
  refs: readonly GitRef[],
  query: string,
  limit: number,
): BranchSuggestion[] {
  const maxResults = Math.floor(limit);
  if (maxResults <= 0) {
    return [];
  }
  const rawQuery = query.trim().toLowerCase();
  const branches = refs.filter((ref) => {
    const isBranch = ref.name.startsWith("refs/heads/") || ref.name.startsWith("refs/remotes/");
    return isBranch && !ref.name.endsWith("/HEAD") && ref.name.toLowerCase().includes(rawQuery);
  });
  branches.sort((a, b) => b.committerDate - a.committerDate || a.name.localeCompare(b.name));
  return branches.slice(0, maxResults).map((ref) => ({
    name: ref.name,
    committerDate: ref.committerDate,
    hasLocal: ref.name.startsWith("refs/heads/"),
    hasRemote: ref.name.startsWith("refs/remotes/"),
  }));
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

describe("branch suggestion sorting and top-K selection", () => {
  it("prioritizes prefix matches before non-prefix matches, then committerDate desc, then localeCompare asc", () => {
    const branchMeta = new Map<string, BranchSuggestionMeta>([
      ["team/feat-newest", { committerDate: 900, hasLocal: true, hasRemote: false }],
      ["feat/older", { committerDate: 100, hasLocal: true, hasRemote: false }],
      ["Feat/newer", { committerDate: 200, hasLocal: true, hasRemote: false }],
      ["feat/tie-b", { committerDate: 200, hasLocal: true, hasRemote: false }],
      ["feat/tie-a", { committerDate: 200, hasLocal: true, hasRemote: false }],
      ["other/feat-tie-b", { committerDate: 900, hasLocal: false, hasRemote: true }],
      ["other/feat-tie-a", { committerDate: 900, hasLocal: false, hasRemote: true }],
      ["unrelated/main", { committerDate: 1000, hasLocal: true, hasRemote: true }],
    ]);

    const expected = baselineSelectDefaultBranchNames(branchMeta, "  FEAT  ", 10);
    expect(selectBranchSuggestionNames(branchMeta, "  FEAT  ", 10)).toEqual(expected);
    expect(expected).toEqual([
      "Feat/newer",
      "feat/tie-a",
      "feat/tie-b",
      "feat/older",
      "other/feat-tie-a",
      "other/feat-tie-b",
      "team/feat-newest",
    ]);

    expect(selectBranchSuggestionNames(branchMeta, "  FEAT  ", 3)).toEqual(expected.slice(0, 3));
    expect(selectBranchSuggestionNames(branchMeta, "  FEAT  ", 1)).toEqual(expected.slice(0, 1));
  });

  it("handles empty or whitespace queries without prefix bias", () => {
    const branchMeta = new Map<string, BranchSuggestionMeta>([
      ["z-branch", { committerDate: 500, hasLocal: true, hasRemote: false }],
      ["a-branch", { committerDate: 500, hasLocal: true, hasRemote: false }],
      ["m-branch", { committerDate: 800, hasLocal: true, hasRemote: false }],
      ["b-branch", { committerDate: 100, hasLocal: false, hasRemote: true }],
    ]);

    const expected = ["m-branch", "a-branch", "z-branch", "b-branch"];
    expect(selectBranchSuggestionNames(branchMeta, "", 10)).toEqual(expected);
    expect(selectBranchSuggestionNames(branchMeta, "   ", 10)).toEqual(expected);
    expect(selectBranchSuggestionNames(branchMeta, "", 2)).toEqual(["m-branch", "a-branch"]);
    expect(sortBranchSuggestions(Array.from(branchMeta.keys()), branchMeta, "", 2)).toEqual([
      "m-branch",
      "a-branch",
    ]);
  });

  it("handles limit edge cases and missing metadata entries", () => {
    const branchMeta = new Map<string, BranchSuggestionMeta>([
      ["alpha", { committerDate: 20, hasLocal: true, hasRemote: false }],
      ["beta", { committerDate: 10, hasLocal: true, hasRemote: false }],
    ]);
    const names = ["missing", "beta", "alpha"];

    expect(sortBranchSuggestions(names, branchMeta, "")).toEqual(["alpha", "beta", "missing"]);
    expect(sortBranchSuggestions(names, branchMeta, "", 0)).toEqual([]);
    expect(sortBranchSuggestions(names, branchMeta, "", -5)).toEqual([]);
    expect(sortBranchSuggestions(names, branchMeta, "", 1)).toEqual(["alpha"]);
    expect(sortBranchSuggestions(names, branchMeta, "", 2.9)).toEqual(["alpha", "beta"]);
    expect(sortBranchSuggestions(names, branchMeta, "", 50)).toEqual(["alpha", "beta", "missing"]);
    expect(sortBranchSuggestions([], branchMeta, "a", 10)).toEqual([]);

    expect(selectBranchSuggestionNames(branchMeta, "", 0)).toEqual([]);
    expect(selectBranchSuggestionNames(branchMeta, "", -1)).toEqual([]);
    expect(selectBranchSuggestionNames(new Map(), "a", 10)).toEqual([]);
  });

  it("filters and orders exact refs without prefix boost", () => {
    const refs: GitRef[] = [
      { name: "refs/tags/v1.0.0", committerDate: 9999, oid: "tag1" },
      { name: "refs/remotes/origin/HEAD", committerDate: 9998, oid: "head1" },
      { name: "refs/heads/HEAD", committerDate: 9997, oid: "head2" },
      { name: "refs/stash", committerDate: 9996, oid: "stash1" },
      { name: "refs/heads/feat/older", committerDate: 100, oid: "a" },
      { name: "refs/remotes/origin/team/feat-newer", committerDate: 500, oid: "b" },
      { name: "refs/heads/team/feat-newer", committerDate: 500, oid: "c" },
      { name: "refs/remotes/upstream/feat/mid", committerDate: 300, oid: "d" },
      { name: "refs/heads/main", committerDate: 800, oid: "e" },
    ];

    const expectedAll = baselineSelectExactBranchSuggestions(refs, "FEAT", 50);
    expect(selectExactBranchSuggestions(refs, "FEAT", 50)).toEqual(expectedAll);
    expect(expectedAll).toEqual([
      {
        name: "refs/heads/team/feat-newer",
        committerDate: 500,
        hasLocal: true,
        hasRemote: false,
      },
      {
        name: "refs/remotes/origin/team/feat-newer",
        committerDate: 500,
        hasLocal: false,
        hasRemote: true,
      },
      {
        name: "refs/remotes/upstream/feat/mid",
        committerDate: 300,
        hasLocal: false,
        hasRemote: true,
      },
      {
        name: "refs/heads/feat/older",
        committerDate: 100,
        hasLocal: true,
        hasRemote: false,
      },
    ]);

    expect(selectExactBranchSuggestions(refs, "FEAT", 2)).toEqual(expectedAll.slice(0, 2));
    expect(selectExactBranchSuggestions(refs, "", 2)).toEqual(
      baselineSelectExactBranchSuggestions(refs, "", 2),
    );
    expect(selectExactBranchSuggestions(refs, "", 0)).toEqual([]);
    expect(selectExactBranchSuggestions([], "", 10)).toEqual([]);
  });

  it("matches baseline identically across randomized default and exact datasets", () => {
    const rand = createMulberry32(0x20261209);
    const prefixes = ["feat/", "Feature/", "fix/", "chore/", "team/feat-", "release/", "hotfix/"];
    const branchMeta = new Map<string, BranchSuggestionMeta>();
    const refs: GitRef[] = [];

    // Include descending, ascending, and heavily tied timestamps to exercise every heap path.
    const count = 1_500;
    for (let i = 0; i < count; i += 1) {
      const prefix = prefixes[Math.floor(rand() * prefixes.length)]!;
      const suffix = `${String.fromCharCode(65 + (i % 26))}-${Math.floor(rand() * 1000)}-${i}`;
      const name = `${prefix}${suffix}`;
      const committerDate =
        i % 3 === 0 ? 1_700_000_000 + (i % 15) : 1_700_000_000 + Math.floor(rand() * 200);
      branchMeta.set(name, {
        committerDate,
        hasLocal: i % 2 === 0,
        hasRemote: i % 3 !== 0,
      });

      let refName: string;
      if (i % 10 === 0) {
        refName = `refs/tags/v${i}`;
      } else if (i % 10 === 1) {
        refName = "refs/remotes/origin/HEAD";
      } else if (i % 2 === 0) {
        refName = `refs/heads/${name}`;
      } else {
        refName = `refs/remotes/origin/${name}`;
      }
      refs.push({
        name: refName,
        committerDate,
        oid: `oid-${i}`,
      });
    }

    const queries = ["", "feat", "FEAT/", "team", "release/", "no-such-branch-xyz"];
    const limits = [1, 5, 25, 50, 200, 2000];
    const allNames = Array.from(branchMeta.keys());

    for (const query of queries) {
      for (const limit of limits) {
        const expectedDefault = baselineSelectDefaultBranchNames(branchMeta, query, limit);
        const actualDefault = selectBranchSuggestionNames(branchMeta, query, limit);
        expect(actualDefault).toEqual(expectedDefault);

        const expectedSorted = baselineSortBranchSuggestions(allNames, branchMeta, query).slice(
          0,
          limit,
        );
        const actualSorted = sortBranchSuggestions(allNames, branchMeta, query, limit);
        expect(actualSorted).toEqual(expectedSorted);

        const expectedExact = baselineSelectExactBranchSuggestions(refs, query, limit);
        const actualExact = selectExactBranchSuggestions(refs, query, limit);
        expect(actualExact).toEqual(expectedExact);
      }
    }
  });
});

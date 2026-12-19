import {
  compareMatchScores,
  scoreTextFields,
  type MatchScore,
} from "@getpaseo/protocol/search/text-match";
import { describe, expect, it } from "vitest";
import { rankProviderCatalog, type SearchableCatalogEntry } from "./provider-catalog-search";

const entries = [
  { id: "kiro-cli", title: "Kiro CLI" },
  { id: "goose", title: "goose" },
  { id: "kimi", title: "Kimi Code CLI" },
  { id: "gemini", title: "Gemini CLI" },
  { id: "qwen-code", title: "Qwen Code" },
  { id: "codex-acp", title: "Codex" },
];

function baselineRankProviderCatalog<T extends SearchableCatalogEntry>(
  list: readonly T[],
  query: string,
): T[] {
  const compareTitles = (a: SearchableCatalogEntry, b: SearchableCatalogEntry) =>
    a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
  if (!query.trim()) return [...list].sort(compareTitles);

  const scored: { entry: T; score: MatchScore }[] = [];
  for (const entry of list) {
    const score = scoreTextFields(query, [entry.title, entry.id]);
    if (score) scored.push({ entry, score });
  }
  scored.sort((a, b) => compareMatchScores(a.score, b.score) || compareTitles(a.entry, b.entry));
  return scored.map(({ entry }) => entry);
}

function titles(list: { title: string }[]): string[] {
  return list.map((entry) => entry.title);
}

describe("rankProviderCatalog", () => {
  it("lists every provider alphabetically by name without a query", () => {
    expect(titles(rankProviderCatalog(entries, ""))).toEqual([
      "Codex",
      "Gemini CLI",
      "goose",
      "Kimi Code CLI",
      "Kiro CLI",
      "Qwen Code",
    ]);
    expect(titles(rankProviderCatalog(entries, "  \t\n "))).toEqual([
      "Codex",
      "Gemini CLI",
      "goose",
      "Kimi Code CLI",
      "Kiro CLI",
      "Qwen Code",
    ]);
  });

  it("does not mutate the input array and handles empty and single-entry lists", () => {
    const original = entries.slice();
    expect(rankProviderCatalog([], "")).toEqual([]);
    expect(rankProviderCatalog([], "codex")).toEqual([]);
    const single = [{ id: "codex-acp", title: "Codex" }];
    const emptyQueryResult = rankProviderCatalog(single, "");
    expect(emptyQueryResult).toEqual(single);
    expect(emptyQueryResult).not.toBe(single);
    expect(rankProviderCatalog(single, "codex")).toEqual(single);
    expect(rankProviderCatalog(single, "nomatch")).toEqual([]);
    rankProviderCatalog(original, "");
    expect(original).toEqual(entries);
  });

  it("sorts alphabetically with base sensitivity for case and diacritics", () => {
    const accented = [
      { id: "z", title: "Zeta" },
      { id: "e-plain", title: "eclair" },
      { id: "e-acute", title: "Éclair" },
      { id: "a-upper", title: "Alpha" },
      { id: "a-lower", title: "alpha" },
      { id: "b", title: "beta" },
    ];
    expect(rankProviderCatalog(accented, "")).toEqual(baselineRankProviderCatalog(accented, ""));
  });

  it("ranks the strongest match first and drops providers that do not match", () => {
    expect(titles(rankProviderCatalog(entries, "cod"))).toEqual([
      "Codex",
      "Kimi Code CLI",
      "Qwen Code",
    ]);
  });

  it("matches in-word subsequences and multiple tokens like the other pickers", () => {
    expect(titles(rankProviderCatalog(entries, "gmni"))).toEqual(["Gemini CLI"]);
    expect(titles(rankProviderCatalog(entries, "qw cod"))).toEqual(["Qwen Code"]);
  });

  it("matches the provider id", () => {
    expect(titles(rankProviderCatalog(entries, "kiro-cli"))).toEqual(["Kiro CLI"]);
  });

  it("breaks score ties alphabetically by title with base sensitivity", () => {
    const tied = [
      { id: "p-zeta", title: "Zeta CLI" },
      { id: "p-alfa", title: "alfa CLI" },
      { id: "p-beta", title: "Beta CLI" },
      { id: "p-beta-dup", title: "Beta CLI" },
    ];
    expect(rankProviderCatalog(tied, "cli")).toEqual([
      { id: "p-alfa", title: "alfa CLI" },
      { id: "p-beta", title: "Beta CLI" },
      { id: "p-beta-dup", title: "Beta CLI" },
      { id: "p-zeta", title: "Zeta CLI" },
    ]);
  });

  it("matches baseline results exactly across diverse entries and queries", () => {
    const corpus: SearchableCatalogEntry[] = [
      ...entries,
      { id: "claude-code", title: "Claude Code" },
      { id: "claude-acp", title: "claude" },
      { id: "openai-codex", title: "OpenAI Codex" },
      { id: "mistral-vibe", title: "Mistral Vibe CLI" },
      { id: "deepseek-r1", title: "DeepSeek R1" },
      { id: "cafe-agent", title: "Café Agent" },
      { id: "cafe-plain", title: "cafe agent" },
      { id: "nbsp-title", title: "Foo\u00a0Bar Agent" },
      { id: "dup-1", title: "Same Title" },
      { id: "dup-2", title: "Same Title" },
      { id: "short", title: "Go" },
      { id: "exact-id", title: "Unrelated Display Name" },
    ];

    const queries = [
      "",
      "   ",
      "c",
      "cl",
      "cli",
      "cod",
      "codex",
      "claude",
      "CLAUDE CODE",
      "code cli",
      "qw cod",
      "gmni",
      "kiro-cli",
      "exact-id",
      "exact-id unrelated",
      "foo bar",
      "fbar",
      "cafe",
      "café",
      "go",
      "r1",
      "same title",
      "cli cli",
      "nonexistent-xyz",
    ];

    for (const query of queries) {
      expect(rankProviderCatalog(corpus, query)).toEqual(
        baselineRankProviderCatalog(corpus, query),
      );
    }
  });
});

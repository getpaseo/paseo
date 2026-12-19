import { describe, expect, it } from "vitest";
import { compareMatchScores, scoreTextFields } from "@getpaseo/protocol/search/text-match";
import { rankModels } from "./rank-models";

interface TestModel {
  id: string;
  label: string;
  description?: string;
}

function baselineRankModels<T>(items: T[], query: string, fields: (item: T) => string[]): T[] {
  if (!query) return items;
  const scored = items
    .map((item) => ({ item, score: scoreTextFields(query, fields(item)) }))
    .filter(
      (entry): entry is { item: T; score: NonNullable<typeof entry.score> } => entry.score !== null,
    );
  scored.sort((a, b) => compareMatchScores(a.score, b.score));
  return scored.map((entry) => entry.item);
}

function modelFields(model: TestModel): string[] {
  return [model.label, model.id, model.description ?? ""];
}

const catalog: TestModel[] = [
  {
    id: "anthropic/claude-3-5-sonnet-20241022",
    label: "Claude 3.5 Sonnet",
    description: "Balanced reasoning and coding model",
  },
  {
    id: "anthropic/claude-3-5-haiku-20241022",
    label: "Claude 3.5 Haiku",
    description: "Fast lightweight assistant",
  },
  {
    id: "anthropic/claude-3-opus",
    label: "Claude 3 Opus",
    description: "Deep analysis and complex tasks",
  },
  {
    id: "openai/gpt-4o",
    label: "GPT-4o",
    description: "Multimodal flagship model",
  },
  {
    id: "openai/gpt-4o-mini",
    label: "GPT-4o Mini",
    description: "Fast affordable multimodal model",
  },
  {
    id: "openai/o3-mini",
    label: "o3-mini",
    description: "Compact reasoning model",
  },
  {
    id: "google/gemini-2.5-pro",
    label: "Gemini 2.5 Pro",
    description: "Long context reasoning and coding",
  },
  {
    id: "meta/llama-3.3-70b-instruct",
    label: "Llama 3.3 70B Instruct",
    description: "Open weights instruction model",
  },
];

describe("rankModels", () => {
  it("returns items unchanged for empty and whitespace-only queries", () => {
    expect(rankModels(catalog, "", modelFields)).toBe(catalog);
    expect(rankModels(catalog, "   \t\n  ", modelFields)).toBe(catalog);
    const empty: TestModel[] = [];
    expect(rankModels(empty, "claude", modelFields)).toBe(empty);
  });

  it("ranks exact, whole-word, prefix, word-start, substring, and subsequence matches in tier order", () => {
    const items: TestModel[] = [
      { id: "subsequence", label: "p-r-o-x-y-z", description: "" },
      { id: "substring", label: "multiprocessor", description: "" },
      { id: "word-start", label: "ultra promax", description: "" },
      { id: "prefix", label: "provider", description: "" },
      { id: "whole-word", label: "gemini pro", description: "" },
      { id: "exact", label: "pro", description: "" },
    ];

    const ranked = rankModels(items, "pro", modelFields);
    expect(ranked.map((item) => item.id)).toEqual([
      "exact",
      "whole-word",
      "prefix",
      "word-start",
      "substring",
      "subsequence",
    ]);
    expect(ranked).toEqual(baselineRankModels(items, "pro", modelFields));
  });

  it("supports multi-token queries across separate fields and normalizes extra whitespace", () => {
    const ranked = rankModels(catalog, "  CLAUDE   coding  ", modelFields);
    expect(ranked.map((item) => item.id)).toEqual(["anthropic/claude-3-5-sonnet-20241022"]);
    expect(ranked).toEqual(baselineRankModels(catalog, "  CLAUDE   coding  ", modelFields));
  });

  it("preserves original input order for equal scores", () => {
    const tied: TestModel[] = [
      { id: "third", label: "alpha beta", description: "shared" },
      { id: "first", label: "alpha beta", description: "shared" },
      { id: "second", label: "alpha beta", description: "shared" },
    ];

    const ranked = rankModels(tied, "alpha", modelFields);
    expect(ranked.map((item) => item.id)).toEqual(["third", "first", "second"]);
    expect(ranked).toEqual(baselineRankModels(tied, "alpha", modelFields));
  });

  it("handles no-match and single-match queries", () => {
    expect(rankModels(catalog, "nonexistent-model-xyz", modelFields)).toEqual([]);
    expect(rankModels(catalog, "o3-mini", modelFields).map((item) => item.id)).toEqual([
      "openai/o3-mini",
    ]);
  });

  it("preserves exact equivalence across incremental typing, backspacing, and repeated queries", () => {
    const items = catalog.slice();
    const sequence = [
      "c",
      "cl",
      "cla",
      "clau",
      "claud",
      "claude",
      "claude ",
      "claude 3",
      "claude 3.5",
      "claude 3.5 ",
      "claude 3.5 s",
      "claude 3.5 sonnet",
      "claude 3.5 sonnet",
      "claude 3.5",
      "claude",
      "gpt",
      "gpt 4o",
      "gpt 4o mini",
      "reasoning",
      "reasoning model",
      "reasoning compact",
      "no-such-match",
      "no-such-match-longer",
      "pro",
      "   ",
      "",
    ];

    for (const query of sequence) {
      expect(rankModels(items, query, modelFields)).toEqual(
        baselineRankModels(items, query, modelFields),
      );
    }
  });

  it("does not cross-contaminate cache entries across different field extractors on the same array", () => {
    const items: TestModel[] = [
      { id: "alpha", label: "Zeta", description: "hidden" },
      { id: "beta", label: "Alpha", description: "visible" },
    ];
    const idOnly = (item: TestModel) => [item.id];
    const labelOnly = (item: TestModel) => [item.label];

    expect(rankModels(items, "alpha", idOnly).map((item) => item.id)).toEqual(["alpha"]);
    expect(rankModels(items, "alpha", labelOnly).map((item) => item.id)).toEqual(["beta"]);
    expect(rankModels(items, "alpha", idOnly).map((item) => item.id)).toEqual(["alpha"]);
  });

  it("matches baseline identically on a large synthetic catalog with ties and multi-token queries", () => {
    const providers = ["anthropic", "openai", "google", "meta", "mistral", "deepseek"];
    const families = ["Claude", "GPT", "Gemini", "Llama", "Mistral", "DeepSeek"];
    const tiers = ["Pro", "Mini", "Fast", "Sonnet", "Opus", "Haiku", "Flash", "Instruct"];
    const large: TestModel[] = Array.from({ length: 1_500 }, (_, i) => {
      const provider = providers[i % providers.length];
      const family = families[i % families.length];
      const tier = tiers[(i * 3) % tiers.length];
      const version = `${(i % 4) + 1}.${i % 10}`;
      return {
        id: `${provider}/${family.toLowerCase()}-${version}-${tier.toLowerCase()}-${i}`,
        label: `${family} ${version} ${tier}`,
        description: i % 5 === 0 ? undefined : `Generation ${i % 7} ${tier.toLowerCase()} coding`,
      };
    });

    const queries = [
      "claude",
      "claude 3",
      "claude 3.5",
      "claude 3.5 sonnet",
      "claude sonnet coding",
      "pro",
      "mini fast",
      "gpt-4",
      "anthropic/claude-2",
      "deepseek instruct 149",
      "gmni",
      "zzznomatch",
    ];

    for (const query of queries) {
      expect(rankModels(large, query, modelFields)).toEqual(
        baselineRankModels(large, query, modelFields),
      );
    }
  });
});

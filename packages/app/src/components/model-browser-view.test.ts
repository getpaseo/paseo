import { describe, expect, it } from "vitest";
import { compareMatchScores, scoreTextFields } from "@getpaseo/protocol/search/text-match";
import type {
  ProviderSelectionModelRow,
  ProviderSelectorProvider,
} from "@/provider-selection/provider-selection";
import {
  MODEL_BROWSER_CREATE_PROFILE_KEY,
  filterAndRankProfileRows,
  groupProfilesByProviderModel,
  modelBrowserModelKey,
  modelBrowserProfileKey,
  modelBrowserProviderKey,
  moveModelBrowserActiveKey,
  resolveActiveModelBrowserKey,
  resolveInitialModelBrowserView,
  resolveModelBrowserAllView,
  resolveModelBrowserKeyCommand,
  resolveModelBrowserNavItems,
  resolveModelBrowserProjection,
} from "./model-browser-view";

function provider(
  id: string,
  label: string,
  rows: ProviderSelectionModelRow[] = [],
): ProviderSelectorProvider {
  return {
    id,
    label,
    modelSelection: { kind: "models", rows },
  };
}

function modelRow(
  providerId: string,
  providerLabel: string,
  modelId: string,
  modelLabel: string,
): ProviderSelectionModelRow {
  return {
    favoriteKey: `${providerId}:${modelId}`,
    provider: providerId,
    providerLabel,
    modelId,
    modelLabel,
    description: modelId,
  };
}

describe("model browser initial view", () => {
  const codex = provider("codex", "Codex");
  const pi = provider("pi", "Pi");

  it("opens a sole provider directly", () => {
    expect(
      resolveInitialModelBrowserView({
        providers: [pi],
        selectedProvider: "",
        selectedModel: "",
        hasProfiles: false,
      }),
    ).toEqual({ kind: "provider", providerId: "pi", providerLabel: "Pi" });
  });

  it("opens the selected provider when there is one", () => {
    expect(
      resolveInitialModelBrowserView({
        providers: [codex, pi],
        selectedProvider: "pi",
        selectedModel: "pi-pro",
        hasProfiles: false,
      }),
    ).toEqual({ kind: "provider", providerId: "pi", providerLabel: "Pi" });
  });

  it("opens the root so pinned profiles are reachable", () => {
    expect(
      resolveInitialModelBrowserView({
        providers: [codex, pi],
        selectedProvider: "pi",
        selectedModel: "pi-pro",
        hasProfiles: true,
      }),
    ).toEqual({ kind: "all" });
  });

  it("opens a sole provider directly regardless of root content", () => {
    expect(
      resolveInitialModelBrowserView({
        providers: [pi],
        selectedProvider: "pi",
        selectedModel: "pi-pro",
        hasProfiles: true,
      }),
    ).toEqual({ kind: "provider", providerId: "pi", providerLabel: "Pi" });
  });

  it("falls back to the root when the selected provider is gone", () => {
    expect(
      resolveInitialModelBrowserView({
        providers: [codex, pi],
        selectedProvider: "gemini",
        selectedModel: "gemini-3",
        hasProfiles: false,
      }),
    ).toEqual({ kind: "all" });
  });
});

describe("groupProfilesByProviderModel", () => {
  it("groups profiles by provider and model, skipping profiles without a model", () => {
    const lookup = groupProfilesByProviderModel([
      { provider: "claude", modelId: "opus-5" },
      { provider: "claude", modelId: "opus-5" },
      { provider: "claude", modelId: "sonnet-4.6" },
      { provider: "claude", modelId: "" },
      { provider: "codex", modelId: "gpt-5.4" },
    ]);

    expect(lookup.get("claude:opus-5")).toHaveLength(2);
    expect(lookup.get("claude:sonnet-4.6")).toHaveLength(1);
    expect(lookup.get("codex:gpt-5.4")).toHaveLength(1);
    expect(lookup.has("claude:")).toBe(false);
  });

  it("trims model ids so whitespace cannot create a separate key", () => {
    const lookup = groupProfilesByProviderModel([
      { provider: "claude", modelId: "opus-5" },
      { provider: "claude", modelId: "  opus-5  " },
    ]);

    expect(lookup.get("claude:opus-5")).toHaveLength(2);
  });

  it("returns an empty map for no refs", () => {
    expect(groupProfilesByProviderModel([]).size).toBe(0);
  });
});

describe("model browser all view", () => {
  const claude = provider("claude", "Claude Code", [
    modelRow("claude", "Claude Code", "opus-5", "Opus 5"),
    modelRow("claude", "Claude Code", "sonnet-4.6", "Sonnet 4.6"),
  ]);
  const copilot = provider("copilot", "Copilot", [
    modelRow("copilot", "Copilot", "claude-opus-5", "Opus 5"),
  ]);
  const codex = provider("codex", "Codex", [modelRow("codex", "Codex", "gpt-5.4", "GPT-5.4")]);
  const providers = [claude, copilot, codex];

  it("browses providers while the query is empty", () => {
    expect(
      resolveModelBrowserAllView({
        providers,
        profiles: [],
        normalizedQuery: "",
      }),
    ).toEqual({
      kind: "browse",
    });
  });

  it("ranks the same model label across every provider that offers it", () => {
    const view = resolveModelBrowserAllView({
      providers,
      profiles: [],
      normalizedQuery: "opus",
    });

    expect(view.kind).toBe("searchResults");
    expect(view.kind === "searchResults" ? view.rows.map((row) => row.favoriteKey) : []).toEqual([
      "claude:opus-5",
      "copilot:claude-opus-5",
    ]);
  });

  it("matches models by their provider label", () => {
    const view = resolveModelBrowserAllView({
      providers,
      profiles: [],
      normalizedQuery: "codex",
    });

    expect(view.kind === "searchResults" ? view.rows.map((row) => row.modelId) : []).toEqual([
      "gpt-5.4",
    ]);
  });

  it("reports no matches instead of falling back to the provider list", () => {
    expect(
      resolveModelBrowserAllView({
        providers,
        profiles: [],
        normalizedQuery: "zzzz",
      }),
    ).toEqual({ kind: "noSearchMatches" });
  });

  it("ignores providers that are still loading or errored", () => {
    const loading: ProviderSelectorProvider = {
      id: "opencode",
      label: "OpenCode",
      modelSelection: { kind: "loading" },
    };
    const failed: ProviderSelectorProvider = {
      id: "pi",
      label: "Pi",
      modelSelection: { kind: "error", message: "unavailable" },
    };

    expect(
      resolveModelBrowserAllView({
        providers: [loading, failed],
        profiles: [],
        normalizedQuery: "opus",
      }),
    ).toEqual({ kind: "noSearchMatches" });
  });
});

describe("model browser profile search", () => {
  const claude = provider("claude", "Claude Code", [
    modelRow("claude", "Claude Code", "opus-5", "Opus 5"),
  ]);
  const reviewer = { id: "reviewer", name: "Reviewer", summary: "Claude Code · Opus 5 · Plan" };
  const quick = { id: "quick", name: "Quick fix", summary: "Codex · GPT-5.4" };
  const profiles = [reviewer, quick];

  it("offers profiles whose name matches the query", () => {
    const view = resolveModelBrowserAllView({
      providers: [claude],
      profiles,
      normalizedQuery: "review",
    });

    expect(view).toEqual({ kind: "searchResults", profiles: [reviewer], rows: [] });
  });

  it("offers profiles whose summary names the queried model next to the model itself", () => {
    const view = resolveModelBrowserAllView({
      providers: [claude],
      profiles,
      normalizedQuery: "opus",
    });

    expect(view.kind === "searchResults" ? view.profiles : []).toEqual([reviewer]);
    expect(view.kind === "searchResults" ? view.rows.map((row) => row.modelId) : []).toEqual([
      "opus-5",
    ]);
  });

  it("lists every profile while the focused query is empty", () => {
    const result = filterAndRankProfileRows(profiles, "");
    expect(result).toEqual(profiles);
    expect(result).not.toBe(profiles);
  });

  it("handles empty rows and whitespace-only queries identically to baseline", () => {
    const unsorted = [
      { id: "z", name: "Zeta", summary: "Codex · GPT-5.4" },
      { id: "a", name: "Alpha", summary: "Claude Code · Opus 5" },
      { id: "m", name: "Mid", summary: "Gemini · Pro" },
    ];
    expect(filterAndRankProfileRows([], "alpha")).toEqual([]);
    expect(filterAndRankProfileRows(unsorted, "   ").map((p) => p.id)).toEqual(["a", "m", "z"]);
    expect(filterAndRankProfileRows(unsorted, "\t\n ").map((p) => p.id)).toEqual(["a", "m", "z"]);
  });

  it("orders exact, whole-word, prefix, word-start, substring, and subsequence tiers and breaks ties by name", () => {
    const tiered = [
      { id: "subseq", name: "r-e-v-w", summary: "Other" },
      { id: "substr", name: "xrevwx", summary: "Other" },
      { id: "word-start", name: "fast revwpro", summary: "Other" },
      { id: "prefix", name: "revwpro", summary: "Other" },
      { id: "whole-word", name: "code revw bot", summary: "Other" },
      { id: "exact", name: "Revw", summary: "Other" },
    ];
    expect(filterAndRankProfileRows(tiered, "revw").map((p) => p.id)).toEqual([
      "exact",
      "whole-word",
      "prefix",
      "word-start",
      "substr",
      "subseq",
    ]);

    const tied = [
      { id: "b", name: "Beta", summary: "Claude Code · SharedTag" },
      { id: "a1", name: "Alpha", summary: "Claude Code · SharedTag" },
      { id: "a2", name: "Alpha", summary: "Claude Code · SharedTag" },
    ];
    expect(filterAndRankProfileRows(tied, "sharedtag").map((p) => p.id)).toEqual(["a1", "a2", "b"]);
  });

  it("matches baseline scoreTextFields ordering across multi-token, incremental, and repeated queries", () => {
    const baseline = <T extends { name: string; summary: string }>(
      rows: readonly T[],
      query: string,
    ): T[] => {
      if (!query) return [...rows];
      return rows
        .map((row) => ({ row, score: scoreTextFields(query, [row.name, row.summary]) }))
        .filter((entry): entry is { row: T; score: NonNullable<typeof entry.score> } =>
          Boolean(entry.score),
        )
        .sort(
          (a, b) => compareMatchScores(a.score, b.score) || a.row.name.localeCompare(b.row.name),
        )
        .map((entry) => entry.row);
    };

    const corpus = [
      { id: "p1", name: "Reviewer", summary: "Claude Code · Opus 5 · Plan" },
      { id: "p2", name: "Quick fix", summary: "Codex · GPT-5.4 · Auto" },
      { id: "p3", name: "Code Reviewer", summary: "Codex · GPT-5.4 · Plan" },
      { id: "p4", name: "Architect", summary: "Claude Code · Sonnet 4.6 · Plan" },
      { id: "p5", name: "Fast-Review-Bot", summary: "Gemini · Pro · Edit" },
    ];

    const queries = [
      "r",
      "re",
      "rev",
      "review",
      "reviewer",
      "reviewer plan",
      "reviewer plan",
      "claude plan",
      "codex gpt54",
      "frb",
      "nonexistent",
      "   ",
      "",
    ];

    for (const query of queries) {
      expect(filterAndRankProfileRows(corpus, query)).toEqual(baseline(corpus, query));
    }
  });
});

describe("model browser keyboard navigation", () => {
  const claude = provider("claude", "Claude Code", [
    modelRow("claude", "Claude Code", "opus-5", "Opus 5"),
    modelRow("claude", "Claude Code", "sonnet-4.6", "Sonnet 4.6"),
  ]);
  const codex = provider("codex", "Codex", [modelRow("codex", "Codex", "gpt-5.4", "GPT-5.4")]);
  const providers = [claude, codex];
  const reviewer = {
    id: "reviewer",
    provider: "claude",
    name: "Reviewer",
    summary: "Claude Code · Opus 5 · Plan",
  };
  const quick = {
    id: "quick",
    provider: "codex",
    name: "Quick fix",
    summary: "Codex · GPT-5.4",
  };
  const profiles = [reviewer, quick];

  it("orders profiles before providers on the root browse view", () => {
    const items = resolveModelBrowserNavItems({
      view: { kind: "all" },
      providers,
      profiles,
      canCreateProfileRow: true,
      normalizedQuery: "",
    });

    expect(items.map((item) => item.key)).toEqual([
      modelBrowserProfileKey("reviewer"),
      modelBrowserProfileKey("quick"),
      modelBrowserProviderKey("claude"),
      modelBrowserProviderKey("codex"),
    ]);
  });

  it("includes Create profile before providers when profiles are empty and editable", () => {
    const items = resolveModelBrowserNavItems({
      view: { kind: "all" },
      providers,
      profiles: [],
      canCreateProfileRow: true,
      normalizedQuery: "",
    });

    expect(items.map((item) => item.key)).toEqual([
      MODEL_BROWSER_CREATE_PROFILE_KEY,
      modelBrowserProviderKey("claude"),
      modelBrowserProviderKey("codex"),
    ]);
  });

  it("orders matching profiles before matching models with model indexes in search results", () => {
    const items = resolveModelBrowserNavItems({
      view: { kind: "all" },
      providers,
      profiles,
      canCreateProfileRow: true,
      normalizedQuery: "opus",
    });

    expect(items).toEqual([
      { key: modelBrowserProfileKey("reviewer"), kind: "profile", profileId: "reviewer" },
      {
        key: modelBrowserModelKey("claude:opus-5"),
        kind: "model",
        provider: "claude",
        modelId: "opus-5",
        modelIndex: 0,
      },
    ]);
  });

  it("orders provider profiles before models inside a provider view and skips loading providers", () => {
    const items = resolveModelBrowserNavItems({
      view: { kind: "provider", providerId: "claude", providerLabel: "Claude Code" },
      providers,
      profiles,
      canCreateProfileRow: true,
      normalizedQuery: "",
    });

    expect(items.map((item) => item.key)).toEqual([
      modelBrowserProfileKey("reviewer"),
      modelBrowserModelKey("claude:opus-5"),
      modelBrowserModelKey("claude:sonnet-4.6"),
    ]);

    const loadingItems = resolveModelBrowserNavItems({
      view: { kind: "provider", providerId: "pi", providerLabel: "Pi" },
      providers: [{ id: "pi", label: "Pi", modelSelection: { kind: "loading" } }],
      profiles: null,
      canCreateProfileRow: false,
      normalizedQuery: "",
    });
    expect(loadingItems).toEqual([]);
  });

  it("highlights the selected model in an unfiltered provider view and resets to first match on search", () => {
    const view = { kind: "provider", providerId: "claude", providerLabel: "Claude Code" } as const;
    const unfilteredItems = resolveModelBrowserNavItems({
      view,
      providers,
      profiles,
      canCreateProfileRow: false,
      normalizedQuery: "",
    });

    expect(
      resolveActiveModelBrowserKey({
        explicitActiveKey: null,
        items: unfilteredItems,
        view,
        normalizedQuery: "",
        selectedProvider: "claude",
        selectedModel: "sonnet-4.6",
      }),
    ).toBe(modelBrowserModelKey("claude:sonnet-4.6"));

    expect(
      resolveActiveModelBrowserKey({
        explicitActiveKey: null,
        items: unfilteredItems,
        view,
        normalizedQuery: "opus",
        selectedProvider: "claude",
        selectedModel: "sonnet-4.6",
      }),
    ).toBe(modelBrowserProfileKey("reviewer"));
  });

  it("restores preferred provider highlight when returning to the root view", () => {
    const items = resolveModelBrowserNavItems({
      view: { kind: "all" },
      providers,
      profiles,
      canCreateProfileRow: false,
      normalizedQuery: "",
    });

    expect(
      resolveActiveModelBrowserKey({
        explicitActiveKey: null,
        items,
        view: { kind: "all" },
        normalizedQuery: "",
        selectedProvider: "codex",
        selectedModel: "gpt-5.4",
        preferredKey: modelBrowserProviderKey("codex"),
      }),
    ).toBe(modelBrowserProviderKey("codex"));
  });

  it("omits initial highlight when suppressed on native touch until an arrow key moves selection", () => {
    const items = resolveModelBrowserNavItems({
      view: { kind: "all" },
      providers,
      profiles,
      canCreateProfileRow: false,
      normalizedQuery: "",
    });

    expect(
      resolveActiveModelBrowserKey({
        explicitActiveKey: null,
        items,
        view: { kind: "all" },
        normalizedQuery: "",
        selectedProvider: "claude",
        selectedModel: "opus-5",
        suppressInitialActive: true,
      }),
    ).toBeNull();

    const firstMove = moveModelBrowserActiveKey({ items, activeKey: null, key: "ArrowDown" });
    expect(firstMove).toBe(modelBrowserProfileKey("reviewer"));
    expect(
      resolveActiveModelBrowserKey({
        explicitActiveKey: firstMove,
        items,
        view: { kind: "all" },
        normalizedQuery: "",
        selectedProvider: "claude",
        selectedModel: "opus-5",
        suppressInitialActive: true,
      }),
    ).toBe(modelBrowserProfileKey("reviewer"));

    expect(moveModelBrowserActiveKey({ items, activeKey: null, key: "ArrowUp" })).toBe(
      modelBrowserProviderKey("codex"),
    );
  });

  it("projects rendered sections and keyboard nav items from a single model", () => {
    const browse = resolveModelBrowserProjection({
      view: { kind: "all" },
      providers,
      profiles,
      canCreateProfileRow: true,
      normalizedQuery: "",
    });
    expect(browse.kind).toBe("browse");
    if (browse.kind === "browse") {
      expect(browse.profileSection).toEqual({ kind: "profiles", rows: profiles });
      expect(browse.providers.map((entry) => entry.id)).toEqual(["claude", "codex"]);
      expect(browse.showProvidersHeading).toBe(true);
      expect(browse.isEmpty).toBe(false);
      expect(browse.navItems.map((item) => item.key)).toEqual([
        modelBrowserProfileKey("reviewer"),
        modelBrowserProfileKey("quick"),
        modelBrowserProviderKey("claude"),
        modelBrowserProviderKey("codex"),
      ]);
    }

    const providerSearch = resolveModelBrowserProjection({
      view: { kind: "provider", providerId: "claude", providerLabel: "Claude Code" },
      providers,
      profiles,
      canCreateProfileRow: true,
      normalizedQuery: "opus",
    });
    expect(providerSearch.kind).toBe("modelList");
    if (providerSearch.kind === "modelList") {
      expect(providerSearch.showProviderLabel).toBe(false);
      expect(providerSearch.profileSection).toEqual({
        kind: "searchProfiles",
        rows: [reviewer],
        showModelsHeading: true,
      });
      expect(providerSearch.modelRows.map((row) => row.modelId)).toEqual(["opus-5"]);
      expect(providerSearch.navItems.map((item) => item.key)).toEqual([
        modelBrowserProfileKey("reviewer"),
        modelBrowserModelKey("claude:opus-5"),
      ]);
    }

    expect(
      resolveModelBrowserProjection({
        view: { kind: "provider", providerId: "pi", providerLabel: "Pi" },
        providers: [{ id: "pi", label: "Pi", modelSelection: { kind: "error", message: "boom" } }],
        profiles: null,
        canCreateProfileRow: false,
        normalizedQuery: "",
      }),
    ).toEqual({
      kind: "providerError",
      providerId: "pi",
      message: "boom",
      navItems: [],
    });

    expect(
      resolveModelBrowserProjection({
        view: { kind: "all" },
        providers,
        profiles,
        canCreateProfileRow: true,
        normalizedQuery: "zzzz",
      }),
    ).toEqual({
      kind: "noSearchMatches",
      navItems: [],
    });
  });

  it("wraps active key movement across all items", () => {
    const items = resolveModelBrowserNavItems({
      view: { kind: "all" },
      providers,
      profiles: [reviewer],
      canCreateProfileRow: false,
      normalizedQuery: "",
    });

    expect(
      moveModelBrowserActiveKey({
        items,
        activeKey: modelBrowserProfileKey("reviewer"),
        key: "ArrowUp",
      }),
    ).toBe(modelBrowserProviderKey("codex"));

    expect(
      moveModelBrowserActiveKey({
        items,
        activeKey: modelBrowserProviderKey("codex"),
        key: "ArrowDown",
      }),
    ).toBe(modelBrowserProfileKey("reviewer"));
  });

  it("resolves arrow, enter, drill-down, and back commands while respecting text editing and focused controls", () => {
    const rootItems = resolveModelBrowserNavItems({
      view: { kind: "all" },
      providers,
      profiles: [reviewer],
      canCreateProfileRow: false,
      normalizedQuery: "",
    });

    expect(
      resolveModelBrowserKeyCommand({
        event: { key: "ArrowDown" },
        view: { kind: "all" },
        items: rootItems,
        activeKey: modelBrowserProfileKey("reviewer"),
        searchQuery: "",
        canGoBack: true,
        focusedControlOwnsEnter: false,
      }),
    ).toEqual({ kind: "move", nextKey: modelBrowserProviderKey("claude") });

    expect(
      resolveModelBrowserKeyCommand({
        event: { key: "ArrowDown", metaKey: true },
        view: { kind: "all" },
        items: rootItems,
        activeKey: modelBrowserProfileKey("reviewer"),
        searchQuery: "",
        canGoBack: true,
        focusedControlOwnsEnter: false,
      }),
    ).toBeNull();

    expect(
      resolveModelBrowserKeyCommand({
        event: { key: "ArrowRight" },
        view: { kind: "all" },
        items: rootItems,
        activeKey: modelBrowserProviderKey("claude"),
        searchQuery: "",
        canGoBack: true,
        focusedControlOwnsEnter: false,
      }),
    ).toEqual({ kind: "drillDown", providerId: "claude", providerLabel: "Claude Code" });

    // ArrowRight stays with the search input when query text exists.
    expect(
      resolveModelBrowserKeyCommand({
        event: { key: "ArrowRight" },
        view: { kind: "all" },
        items: rootItems,
        activeKey: modelBrowserProviderKey("claude"),
        searchQuery: "cl",
        canGoBack: true,
        focusedControlOwnsEnter: false,
      }),
    ).toBeNull();

    // Enter yields when a secondary button (such as Back or Edit profiles) has DOM focus.
    expect(
      resolveModelBrowserKeyCommand({
        event: { key: "Enter" },
        view: { kind: "all" },
        items: rootItems,
        activeKey: modelBrowserProfileKey("reviewer"),
        searchQuery: "",
        canGoBack: true,
        focusedControlOwnsEnter: true,
      }),
    ).toBeNull();

    expect(
      resolveModelBrowserKeyCommand({
        event: { key: "Enter" },
        view: { kind: "all" },
        items: rootItems,
        activeKey: modelBrowserProfileKey("reviewer"),
        searchQuery: "",
        canGoBack: true,
        focusedControlOwnsEnter: false,
      }),
    ).toEqual({
      kind: "activate",
      item: { key: modelBrowserProfileKey("reviewer"), kind: "profile", profileId: "reviewer" },
    });

    const providerView = {
      kind: "provider",
      providerId: "claude",
      providerLabel: "Claude Code",
    } as const;
    expect(
      resolveModelBrowserKeyCommand({
        event: { key: "ArrowLeft" },
        view: providerView,
        items: rootItems,
        activeKey: modelBrowserProfileKey("reviewer"),
        searchQuery: "",
        canGoBack: true,
        focusedControlOwnsEnter: false,
      }),
    ).toEqual({ kind: "back", providerId: "claude" });

    expect(
      resolveModelBrowserKeyCommand({
        event: { key: "Backspace" },
        view: providerView,
        items: rootItems,
        activeKey: modelBrowserProfileKey("reviewer"),
        searchQuery: "o",
        canGoBack: true,
        focusedControlOwnsEnter: false,
      }),
    ).toBeNull();

    expect(
      resolveModelBrowserKeyCommand({
        event: { key: "Backspace" },
        view: providerView,
        items: rootItems,
        activeKey: modelBrowserProfileKey("reviewer"),
        searchQuery: "",
        canGoBack: false,
        focusedControlOwnsEnter: false,
      }),
    ).toBeNull();
  });
});

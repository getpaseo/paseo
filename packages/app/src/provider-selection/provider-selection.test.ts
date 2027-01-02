import { describe, expect, it } from "vitest";
import type { AgentModelDefinition, ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { AgentProviderDefinition } from "@getpaseo/protocol/provider-manifest";
import { compareMatchScores, scoreTextFields } from "@getpaseo/protocol/search/text-match";
import { i18n } from "@/i18n/i18next";
import {
  buildProviderQualifiedDescription,
  buildProviderSelectorProviders,
  buildSelectableProviderSelectorProviders,
  buildSelectedTriggerLabel,
  buildSelectorProvider,
  filterAndRankModelRows,
  matchesModelSearch,
  resolveEffectiveComposerModeId,
  resolveSelectedModelLabel,
  resolveSubmissionReadiness,
  scoreModelRow,
  type ProviderSelectionModelRow,
} from "./provider-selection";

describe("combined model selector data", () => {
  it("shows a disconnected error for unfinished catalogs while keeping known models", () => {
    const providers = buildSelectableProviderSelectorProviders(
      [
        snapshotEntry({ provider: "waiting", status: "loading", models: [] }),
        snapshotEntry({ provider: "codex", status: "ready", models: [codexModel] }),
      ],
      { isConnected: false, selectedProvider: null },
    );
    expect(providers[0].modelSelection).toEqual({
      kind: "error",
      message: "Host is not connected",
    });
    expect(providers[1].modelSelection.kind).toBe("models");
  });

  const codexModel: AgentModelDefinition = {
    provider: "codex",
    id: "gpt-5.4",
    label: "GPT-5.4",
  };

  function snapshotEntry(
    overrides: Partial<ProviderSnapshotEntry> & Pick<ProviderSnapshotEntry, "provider">,
  ): ProviderSnapshotEntry {
    return {
      ...overrides,
      provider: overrides.provider,
      status: overrides.status ?? "ready",
      enabled: overrides.enabled ?? true,
      label: overrides.label ?? overrides.provider,
      description: overrides.description ?? `${overrides.provider} provider`,
      defaultModeId: overrides.defaultModeId ?? "default",
      modes: overrides.modes ?? [],
      models: overrides.models ?? [codexModel],
    };
  }

  it("builds selector providers from ready enabled snapshot entries", () => {
    expect(
      buildSelectableProviderSelectorProviders(
        [
          snapshotEntry({
            provider: "codex",
            label: "Codex",
            models: [codexModel],
          }),
        ],
        { selectedProvider: null },
      ),
    ).toEqual([
      {
        id: "codex",
        label: "Codex",
        modelSelection: {
          kind: "models",
          rows: [
            {
              favoriteKey: "codex:gpt-5.4",
              provider: "codex",
              providerLabel: "Codex",
              modelId: "gpt-5.4",
              modelLabel: "GPT-5.4",
              description: "gpt-5.4",
              isDefault: undefined,
            },
          ],
        },
      },
    ]);
  });

  it("hides compatibility-only model entries from new clients", () => {
    const compatibilityModel: AgentModelDefinition = {
      ...codexModel,
      id: "gpt-5.4-legacy",
      label: "GPT-5.4 legacy",
      isSelectable: false,
    };

    const [provider] = buildSelectableProviderSelectorProviders(
      [snapshotEntry({ provider: "codex", models: [codexModel, compatibilityModel] })],
      { selectedProvider: null },
    );

    expect(provider?.modelSelection).toMatchObject({
      kind: "models",
      rows: [{ modelId: "gpt-5.4" }],
    });
  });

  it("synthesizes a default model row for ready enabled providers without explicit models", () => {
    expect(
      buildSelectableProviderSelectorProviders(
        [
          snapshotEntry({
            provider: "codewhale",
            label: "CodeWhale",
            models: [],
          }),
        ],
        { selectedProvider: null },
      ),
    ).toEqual([
      {
        id: "codewhale",
        label: "CodeWhale",
        modelSelection: {
          kind: "models",
          rows: [
            {
              favoriteKey: "codewhale:",
              provider: "codewhale",
              providerLabel: "CodeWhale",
              modelId: "",
              modelLabel: "Default",
              description: undefined,
              isDefault: true,
            },
          ],
        },
      },
    ]);
  });

  it("excludes disabled providers from selector data", () => {
    expect(
      buildSelectableProviderSelectorProviders(
        [
          snapshotEntry({
            provider: "codewhale",
            label: "CodeWhale",
            enabled: false,
            models: [],
          }),
        ],
        { selectedProvider: null },
      ),
    ).toEqual([]);
  });

  it("surfaces non-ready providers with their state-specific selection", () => {
    expect(
      buildSelectableProviderSelectorProviders(
        [
          snapshotEntry({ provider: "loading-provider", status: "loading", models: [] }),
          snapshotEntry({
            provider: "error-provider",
            status: "error",
            error: "boom",
            models: [],
          }),
        ],
        { selectedProvider: null },
      ),
    ).toEqual([
      {
        id: "loading-provider",
        label: "loading-provider",
        modelSelection: { kind: "loading" },
      },
      {
        id: "error-provider",
        label: "error-provider",
        modelSelection: { kind: "error", message: "boom" },
      },
    ]);
  });

  it("leaves out enabled providers that are not installed", () => {
    expect(
      buildSelectableProviderSelectorProviders(
        [
          snapshotEntry({ provider: "codex", label: "Codex" }),
          snapshotEntry({ provider: "gemini", status: "unavailable", models: [] }),
        ],
        { selectedProvider: null },
      ).map((provider) => provider.id),
    ).toEqual(["codex"]);
  });

  it("keeps a saved choice whose provider is not installed, labelled Unavailable", () => {
    const providers = buildSelectableProviderSelectorProviders(
      [
        snapshotEntry({ provider: "codex", label: "Codex" }),
        snapshotEntry({ provider: "gemini", status: "unavailable", models: [] }),
      ],
      { selectedProvider: "gemini" },
    );
    expect(providers.map((provider) => provider.id)).toEqual(["codex", "gemini"]);
    expect(providers[1].modelSelection).toEqual({ kind: "error", message: "Unavailable" });
  });

  it("keeps an agent's own provider in its selector when that provider is not installed", () => {
    expect(
      buildSelectorProvider(
        snapshotEntry({ provider: "gemini", status: "unavailable", models: [] }),
      ),
    ).toEqual({
      id: "gemini",
      label: "gemini",
      modelSelection: { kind: "error", message: "Unavailable" },
    });
  });

  it("builds selector providers from an already-curated provider list", () => {
    const providerDefinitions: AgentProviderDefinition[] = [
      {
        id: "codex",
        label: "Codex",
        description: "Codex provider",
        defaultModeId: "auto",
        modes: [],
      },
    ];

    expect(
      buildProviderSelectorProviders({
        providerDefinitions,
        modelsByProvider: new Map([["codex", [codexModel]]]),
      }),
    ).toEqual([
      {
        id: "codex",
        label: "Codex",
        modelSelection: {
          kind: "models",
          rows: [
            expect.objectContaining({
              provider: "codex",
              providerLabel: "Codex",
              modelId: "gpt-5.4",
              modelLabel: "GPT-5.4",
            }),
          ],
        },
      },
    ]);
  });

  it("matches across label, provider, and description with multi-token fuzzy search", () => {
    const row = {
      favoriteKey: "opencode:opencode-zen/kimi-k2.5",
      provider: "opencode",
      providerLabel: "OpenCode",
      modelId: "opencode-zen/kimi-k2.5",
      modelLabel: "Kimi K2.5",
      description: "OpenCode Zen - kimi",
    };

    expect(matchesModelSearch(row, "kimi zen")).toBe(true);
    expect(matchesModelSearch(row, "zen kimi")).toBe(true);
    expect(matchesModelSearch(row, "k2.5 zen")).toBe(true);
    expect(matchesModelSearch(row, "kimi gemini")).toBe(false);
  });

  it("ranks model search results by fuzzy match quality", () => {
    const rows = [
      {
        favoriteKey: "openai:gpt-4.1",
        provider: "openai",
        providerLabel: "OpenAI",
        modelId: "gpt-4.1",
        modelLabel: "GPT-4.1",
      },
      {
        favoriteKey: "openai:gpt-5.4",
        provider: "openai",
        providerLabel: "OpenAI",
        modelId: "gpt-5.4",
        modelLabel: "GPT-5.4",
      },
      {
        favoriteKey: "google:gemini",
        provider: "google",
        providerLabel: "Google",
        modelId: "gemini",
        modelLabel: "Gemini",
      },
    ];

    expect(filterAndRankModelRows(rows, "gpt54").map((row) => row.modelId)).toEqual(["gpt-5.4"]);
  });

  it("keeps the selected trigger label model-only", () => {
    expect(buildSelectedTriggerLabel("GPT-5.4")).toBe("GPT-5.4");
  });

  it("names the provider first when a model row is shown outside its provider", () => {
    const row = {
      favoriteKey: "copilot:claude-opus-5",
      provider: "copilot",
      providerLabel: "Copilot",
      modelId: "claude-opus-5",
      modelLabel: "Opus 5",
      description: "claude-opus-5",
    };

    expect(buildProviderQualifiedDescription(row)).toBe("Copilot · claude-opus-5");
    expect(buildProviderQualifiedDescription({ ...row, description: undefined })).toBe("Copilot");
  });

  it("resolves selected labels from explicit provider model-selection state", () => {
    const providers = buildSelectableProviderSelectorProviders(
      [
        snapshotEntry({
          provider: "codex",
          label: "Codex",
          models: [codexModel],
        }),
        snapshotEntry({
          provider: "codewhale",
          label: "CodeWhale",
          models: [],
        }),
      ],
      { selectedProvider: null },
    );

    expect(
      resolveSelectedModelLabel({
        providers,
        selectedProvider: "codex",
        selectedModel: "gpt-5.4",
        isLoading: false,
      }),
    ).toBe("GPT-5.4");
    expect(
      resolveSelectedModelLabel({
        providers,
        selectedProvider: "codewhale",
        selectedModel: "",
        isLoading: false,
      }),
    ).toBe("Default");
  });

  it("distinguishes a loading selection from a resolved empty selection", () => {
    expect(
      resolveSelectedModelLabel({
        providers: [],
        selectedProvider: "",
        selectedModel: "",
        isLoading: true,
      }),
    ).toBe("Loading...");
    expect(
      resolveSelectedModelLabel({
        providers: [],
        selectedProvider: "",
        selectedModel: "",
        isLoading: false,
      }),
    ).toBe("Select model");
  });

  it("keeps a known selected model visible instead of flashing Loading... while snapshots load", () => {
    expect(
      resolveSelectedModelLabel({
        providers: [],
        selectedProvider: "claude",
        selectedModel: "claude-opus-4-6",
        isLoading: true,
      }),
    ).toBe("claude-opus-4-6");

    const loadingProviders = buildSelectableProviderSelectorProviders(
      [
        snapshotEntry({
          provider: "claude",
          label: "Claude",
          status: "loading",
          models: [],
        }),
      ],
      { selectedProvider: "claude" },
    );

    expect(
      resolveSelectedModelLabel({
        providers: loadingProviders,
        selectedProvider: "claude",
        selectedModel: "claude-opus-4-6",
        isLoading: true,
      }),
    ).toBe("claude-opus-4-6");
  });

  it("keeps a stored selected model visible when current snapshot rows no longer offer it", () => {
    const providers = buildSelectableProviderSelectorProviders(
      [
        snapshotEntry({
          provider: "codex",
          label: "Codex",
          models: [{ provider: "codex", id: "gpt-5.4", label: "GPT-5.4", isDefault: true }],
        }),
      ],
      { selectedProvider: null },
    );

    expect(
      resolveSelectedModelLabel({
        providers,
        selectedProvider: "codex",
        selectedModel: "gpt-5.3",
        isLoading: false,
      }),
    ).toBe("gpt-5.3");
  });

  it("keeps provider snapshot errors visible in the selected trigger label", () => {
    const providers = buildSelectableProviderSelectorProviders(
      [
        snapshotEntry({
          provider: "opencode",
          label: "OpenCode",
          status: "error",
          error: "OpenCode app.agents timed out after 10s",
          models: [],
        }),
      ],
      { selectedProvider: null },
    );

    expect(
      resolveSelectedModelLabel({
        providers,
        selectedProvider: "opencode",
        selectedModel: "",
        isLoading: false,
      }),
    ).toBe("Error");
  });

  it("returns observable submission readiness reasons", () => {
    expect(
      resolveSubmissionReadiness({
        text: "hello",
        allowsEmptyAutoSubmit: false,
        providerCount: 1,
        selection: {
          provider: "codex",
          modelId: "",
          availableModels: [codexModel],
          isModelLoading: false,
        },
        autoSubmitConfig: null,
        workspaceDirectory: "/repo",
        isConnected: true,
      }),
    ).toEqual({
      ok: false,
      code: "no_model_available",
      reason: "No model is available for the selected provider",
    });

    expect(
      resolveSubmissionReadiness({
        text: "hello",
        allowsEmptyAutoSubmit: false,
        providerCount: 1,
        selection: {
          provider: "codewhale",
          modelId: "",
          availableModels: [],
          isModelLoading: false,
        },
        autoSubmitConfig: null,
        workspaceDirectory: "/repo",
        isConnected: true,
      }),
    ).toEqual({ ok: true });
  });

  it("uses the active app language for utility labels", async () => {
    await i18n.changeLanguage("zh-CN");
    try {
      const providers = buildSelectableProviderSelectorProviders(
        [
          snapshotEntry({
            provider: "deepseek-tui",
            label: "DeepSeek TUI",
            models: [],
          }),
        ],
        { selectedProvider: null },
      );

      expect(getAllModelLabels(providers)).toContain("默认");
      expect(
        buildSelectorProvider(
          snapshotEntry({
            provider: "unavailable-provider",
            status: "unavailable",
            models: [],
          }),
        ).modelSelection,
      ).toEqual({
        kind: "error",
        message: "不可用",
      });
      expect(
        resolveSubmissionReadiness({
          text: "",
          allowsEmptyAutoSubmit: false,
          providerCount: 1,
          selection: {
            provider: "codex",
            modelId: "gpt-5.4",
            availableModels: [codexModel],
            isModelLoading: false,
          },
          autoSubmitConfig: null,
          workspaceDirectory: "/repo",
          isConnected: true,
        }),
      ).toEqual({ ok: false, code: "initial_prompt_required", reason: "初始提示词必填" });
    } finally {
      await i18n.changeLanguage("en");
    }
  });
});

function getAllModelLabels(providers: ReturnType<typeof buildSelectableProviderSelectorProviders>) {
  return providers.flatMap((provider) =>
    provider.modelSelection.kind === "models"
      ? provider.modelSelection.rows.map((row) => row.modelLabel)
      : [],
  );
}

describe("resolveEffectiveComposerModeId", () => {
  const selection = {
    provider: "pi",
    modelId: "",
    thinkingOptionId: "",
    availableModels: [],
  };

  it("drops a remembered mode when the provider offers no modes", () => {
    expect(
      resolveEffectiveComposerModeId({ ...selection, modeId: "build", modeOptions: [] }, false),
    ).toBe("");
  });

  it("submits the mode the picker shows when the remembered mode is not offered", () => {
    expect(
      resolveEffectiveComposerModeId(
        {
          ...selection,
          modeId: "plan",
          modeOptions: [
            { id: "build", label: "Build" },
            { id: "ask", label: "Ask" },
          ],
        },
        false,
      ),
    ).toBe("build");
  });

  it("keeps a selected mode the provider offers", () => {
    expect(
      resolveEffectiveComposerModeId(
        {
          ...selection,
          modeId: "ask",
          modeOptions: [
            { id: "build", label: "Build" },
            { id: "ask", label: "Ask" },
          ],
        },
        false,
      ),
    ).toBe("ask");
  });

  it("keeps the selected mode while the provider's modes are still loading", () => {
    expect(
      resolveEffectiveComposerModeId({ ...selection, modeId: "build", modeOptions: [] }, true),
    ).toBe("build");
  });
});

describe("filterAndRankModelRows and scoreModelRow", () => {
  function row(
    overrides: Partial<ProviderSelectionModelRow> &
      Pick<ProviderSelectionModelRow, "modelId" | "modelLabel">,
  ): ProviderSelectionModelRow {
    const provider = overrides.provider ?? "anthropic";
    return {
      favoriteKey: `${provider}:${overrides.modelId}`,
      provider,
      providerLabel: overrides.providerLabel ?? "Claude Code",
      description: overrides.description,
      ...overrides,
    };
  }

  function baselineFilterAndRank(
    rows: ProviderSelectionModelRow[],
    normalizedQuery: string,
  ): ProviderSelectionModelRow[] {
    if (!normalizedQuery) return rows;
    const scored = rows
      .map((entry) => ({
        row: entry,
        score: scoreTextFields(normalizedQuery, [
          entry.modelLabel,
          entry.modelId,
          entry.providerLabel,
          entry.description ?? "",
        ]),
      }))
      .filter(
        (
          entry,
        ): entry is { row: ProviderSelectionModelRow; score: NonNullable<typeof entry.score> } =>
          Boolean(entry.score),
      );
    scored.sort((a, b) => {
      const cmp = compareMatchScores(a.score, b.score);
      if (cmp !== 0) return cmp;
      return a.row.modelLabel.localeCompare(b.row.modelLabel);
    });
    return scored.map((entry) => entry.row);
  }

  it("handles empty rows, empty queries, and whitespace-only queries identically to baseline", () => {
    const rows = [
      row({ modelId: "z-model", modelLabel: "Zeta" }),
      row({ modelId: "a-model", modelLabel: "Alpha" }),
      row({ modelId: "m-model", modelLabel: "Mid" }),
    ];

    expect(filterAndRankModelRows([], "alpha")).toEqual([]);
    expect(filterAndRankModelRows(rows, "")).toBe(rows);
    expect(filterAndRankModelRows(rows, "   ")).toEqual(baselineFilterAndRank(rows, "   "));
    expect(filterAndRankModelRows(rows, "\t \n").map((r) => r.modelLabel)).toEqual([
      "Alpha",
      "Mid",
      "Zeta",
    ]);
    expect(scoreModelRow(rows[0], "   ")).toEqual({ tier: 0, offset: 0, spread: 0 });
  });

  it("orders exact, whole-word, prefix, word-start, substring, and subsequence tiers", () => {
    const rows = [
      row({ modelId: "subseq", modelLabel: "o-p-u-s", providerLabel: "Other" }),
      row({ modelId: "substr", modelLabel: "xopusx", providerLabel: "Other" }),
      row({ modelId: "word-start", modelLabel: "fast opuspro", providerLabel: "Other" }),
      row({ modelId: "prefix", modelLabel: "opuspro", providerLabel: "Other" }),
      row({ modelId: "whole-word", modelLabel: "claude opus 5", providerLabel: "Other" }),
      row({ modelId: "exact", modelLabel: "Opus", providerLabel: "Other" }),
    ];

    expect(filterAndRankModelRows(rows, "opus").map((r) => r.modelId)).toEqual([
      "exact",
      "whole-word",
      "prefix",
      "word-start",
      "substr",
      "subseq",
    ]);
  });

  it("breaks equal-score ties by modelLabel localeCompare and preserves order on identical labels", () => {
    const rows = [
      row({
        provider: "z-prov",
        providerLabel: "ZProv",
        modelId: "m-1",
        modelLabel: "Beta Pro",
        description: "shared-tag",
      }),
      row({
        provider: "a-prov",
        providerLabel: "AProv",
        modelId: "m-2",
        modelLabel: "Alpha Pro",
        description: "shared-tag",
      }),
      row({
        provider: "b-prov",
        providerLabel: "BProv",
        modelId: "m-3",
        modelLabel: "Alpha Pro",
        description: "shared-tag",
      }),
    ];

    expect(filterAndRankModelRows(rows, "shared-tag").map((r) => r.favoriteKey)).toEqual([
      "a-prov:m-2",
      "b-prov:m-3",
      "z-prov:m-1",
    ]);
  });

  it("handles multi-token queries across fields and incremental/repeated queries on the same rows", () => {
    const rows = [
      row({
        provider: "anthropic",
        providerLabel: "Claude Code",
        modelId: "claude-3.5-sonnet",
        modelLabel: "Claude 3.5 Sonnet",
        description: "Balanced reasoning model",
      }),
      row({
        provider: "anthropic",
        providerLabel: "Claude Code",
        modelId: "claude-3.5-haiku",
        modelLabel: "Claude 3.5 Haiku",
        description: "claude-3.5-haiku",
      }),
      row({
        provider: "openai",
        providerLabel: "Codex",
        modelId: "gpt-5.4",
        modelLabel: "GPT-5.4",
        description: undefined,
      }),
      row({
        provider: "copilot",
        providerLabel: "Copilot",
        modelId: "claude-opus-5",
        modelLabel: "Opus 5",
        description: "Deep reasoning assistant",
      }),
    ];

    const queries = [
      "c",
      "cl",
      "cla",
      "claude",
      "claude 3.5",
      "claude 3.5 sonnet",
      "claude 3.5 sonnet",
      "copilot reasoning",
      "gpt54",
      "c35s",
      "claude 3.5 haiku",
      "nonexistent",
      "   ",
      "",
    ];

    for (const query of queries) {
      expect(filterAndRankModelRows(rows, query)).toEqual(baselineFilterAndRank(rows, query));
      for (const entry of rows) {
        expect(scoreModelRow(entry, query)).toEqual(
          scoreTextFields(query, [
            entry.modelLabel,
            entry.modelId,
            entry.providerLabel,
            entry.description ?? "",
          ]),
        );
      }
    }
  });
});

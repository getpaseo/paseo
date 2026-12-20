import { describe, expect, it, vi } from "vitest";
import type { FetchRecentProviderSessionEntry } from "@getpaseo/client/internal/daemon-client";
import { runImportBatch } from "@/components/import-session-batch";
import {
  aggregateSessionEntries,
  ALL_FILTER_VALUE,
  buildProviderLabelMap,
  collectProviderErrorRows,
  computeEmptyState,
  formatDirectoryLabel,
  getPromptPreview,
  getSessionTitle,
  hasMoreSessions,
  nextPageLimit,
  PER_PROVIDER_LIMIT,
  resolveDirectoryLabel,
  resolveImportTarget,
  resolveProvidersToFetch,
  requiresImportSessionsHostUpgrade,
  type SessionsQueryResult,
  type SessionsListing,
  sumFilteredAlreadyImportedCount,
} from "@/components/import-session-sheet-view-model";

function entry(
  overrides: Partial<FetchRecentProviderSessionEntry> = {},
): FetchRecentProviderSessionEntry {
  return {
    providerId: "claude",
    providerLabel: "Claude Code",
    providerHandleId: "thread-1",
    cwd: "/repo/paseo",
    title: null,
    firstPromptPreview: null,
    lastPromptPreview: null,
    lastActivityAt: "2026-04-30T10:00:00.000Z",
    ...overrides,
  };
}

function settled(
  response: SessionsListing["response"],
  requestError: string | null = null,
): SessionsQueryResult {
  return {
    data: response || requestError !== null ? { response, requestError } : undefined,
    isLoading: false,
    isPending: false,
  };
}

describe("runImportBatch", () => {
  it("re-lists after imports to reach older matches beyond the largest page", async () => {
    const sessions = Array.from({ length: 201 }, (_, index) =>
      entry({ providerHandleId: `thread-${index}` }),
    );
    const imported: string[] = [];
    const fetchRecentProviderSessions = vi.fn(async () => ({
      requestId: "listing",
      entries: sessions.slice(imported.length, imported.length + 200),
    }));
    const result = await runImportBatch({
      client: { fetchRecentProviderSessions },
      providers: ["claude"],
      entries: [],
      cwd: "/repo/paseo",
      query: "invoice",
      importOne: async (row) => {
        imported.push(row.providerHandleId);
      },
      onProgress: vi.fn(),
    });

    expect(imported).toHaveLength(201);
    expect(new Set(imported).size).toBe(201);
    expect(imported.at(-1)).toBe("thread-200");
    expect(result.imported).toBe(201);
    const request = { cwd: "/repo/paseo", query: "invoice", providers: ["claude"], limit: 200 };
    expect(fetchRecentProviderSessions.mock.calls).toEqual([[request], [request]]);
  });

  it("stops on a repeated full page and reports both transport and provider failures", async () => {
    const page = Array.from({ length: 200 }, (_, i) => entry({ providerHandleId: String(i) }));
    const fetchRecentProviderSessions = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({
        requestId: "failed",
        entries: [],
        providerErrors: [{ provider: "pi", message: "unavailable" }],
      })
      .mockResolvedValueOnce({ requestId: "first", entries: page })
      .mockResolvedValueOnce({ requestId: "stale", entries: page })
      .mockResolvedValue({ requestId: "end", entries: [] });
    const result = await runImportBatch({
      client: { fetchRecentProviderSessions },
      providers: ["codex", "pi", "claude"],
      entries: [],
      cwd: null,
      query: "",
      importOne: vi.fn(),
      onProgress: vi.fn(),
    });

    expect(result.imported).toBe(200);
    expect(fetchRecentProviderSessions).toHaveBeenCalledTimes(4);
    expect(result.failedProviders).toEqual([
      { provider: "codex", message: "offline" },
      { provider: "pi", message: "unavailable" },
      { provider: "claude", message: null },
    ]);

    fetchRecentProviderSessions.mockResolvedValueOnce({ requestId: "still-stale", entries: page });
    const retryImport = vi.fn();
    await runImportBatch({
      client: { fetchRecentProviderSessions },
      providers: ["claude"],
      entries: [],
      previousImports: result.importedKeys,
      cwd: null,
      query: "",
      importOne: retryImport,
      onProgress: vi.fn(),
    });
    expect(retryImport).not.toHaveBeenCalled();
  });

  it("finds older sessions when excluded metadata made the first page short", async () => {
    const older = entry({ providerHandleId: "older" });
    const fetchRecentProviderSessions = vi
      .fn()
      .mockResolvedValueOnce({ requestId: "first", entries: [entry()] })
      .mockResolvedValueOnce({ requestId: "next", entries: [older] })
      .mockResolvedValue({ requestId: "empty", entries: [] });
    const imported: string[] = [];
    await runImportBatch({
      client: { fetchRecentProviderSessions },
      providers: ["claude"],
      entries: [],
      cwd: null,
      query: "",
      importOne: async (row) => {
        imported.push(row.providerHandleId);
      },
      onProgress: vi.fn(),
    });
    expect(imported).toEqual(["thread-1", "older"]);
  });

  it("continues after an item failure, keeping just that entry for retry", async () => {
    const first = entry();
    const failed = entry({ providerHandleId: "bad" });
    const last = entry({ providerId: "codex" });
    const imported: FetchRecentProviderSessionEntry[] = [];
    const result = await runImportBatch({
      client: { fetchRecentProviderSessions: vi.fn() },
      entries: [first, failed, first, last],
      providers: [],
      cwd: null,
      query: "",
      importOne: async (row) => {
        if (row === failed) throw new Error("file missing");
        imported.push(row);
      },
      onProgress: vi.fn(),
    });

    expect(imported).toEqual([first, last]);
    expect(result.failedEntries).toEqual([{ entry: failed, message: "file missing" }]);
  });
});

describe("resolveProvidersToFetch", () => {
  it("returns null when the daemon does not support provider snapshots", () => {
    expect(resolveProvidersToFetch(false, [{ provider: "claude" }])).toBeNull();
  });

  it("returns null while snapshot entries have not loaded yet", () => {
    expect(resolveProvidersToFetch(true, undefined)).toBeNull();
  });

  it("returns enabled providers", () => {
    const providers = resolveProvidersToFetch(true, [
      { provider: "claude" },
      { provider: "codex" },
      { provider: "opencode", enabled: false },
      { provider: "z-ai" },
    ]);
    expect(providers).toEqual(["claude", "codex", "z-ai"]);
  });

  it("returns an empty array when snapshot has no enabled providers", () => {
    const providers = resolveProvidersToFetch(true, [
      { provider: "claude", enabled: false },
      { provider: "z-ai", enabled: false },
    ]);
    expect(providers).toEqual([]);
  });
});

describe("requiresImportSessionsHostUpgrade", () => {
  it("allows home imports on hosts without workspace targeting", () => {
    expect(
      requiresImportSessionsHostUpgrade({
        supportsSnapshot: true,
        workspaceId: null,
        supportsWorkspaceTarget: false,
      }),
    ).toBe(false);
  });

  it("requires host support for imports opened from a workspace", () => {
    expect(
      requiresImportSessionsHostUpgrade({
        supportsSnapshot: true,
        workspaceId: "ws-current",
        supportsWorkspaceTarget: false,
      }),
    ).toBe(true);
    expect(
      requiresImportSessionsHostUpgrade({
        supportsSnapshot: true,
        workspaceId: "ws-current",
        supportsWorkspaceTarget: true,
      }),
    ).toBe(false);
  });
});

describe("buildProviderLabelMap", () => {
  it("returns an empty map when snapshot entries are missing", () => {
    expect(buildProviderLabelMap(undefined).size).toBe(0);
  });

  it("indexes labels by provider id, skipping entries without a label", () => {
    const labels = buildProviderLabelMap([
      { provider: "claude", label: "Claude Code" },
      { provider: "codex" },
      { provider: "z-ai", label: "Z.AI" },
    ]);
    expect(labels.get("claude")).toBe("Claude Code");
    expect(labels.get("codex")).toBeUndefined();
    expect(labels.get("z-ai")).toBe("Z.AI");
  });
});

describe("aggregateSessionEntries", () => {
  it("returns an empty array when no queries have data", () => {
    expect(aggregateSessionEntries([settled(undefined)])).toEqual([]);
  });

  it("dedupes by providerId+providerHandleId across query results", () => {
    const result = aggregateSessionEntries([
      settled({
        entries: [
          entry({ providerHandleId: "thread-1", lastActivityAt: "2026-04-30T10:00:00.000Z" }),
        ],
      }),
      settled({
        entries: [
          entry({ providerHandleId: "thread-1", lastActivityAt: "2026-04-30T11:00:00.000Z" }),
          entry({ providerHandleId: "thread-2", lastActivityAt: "2026-04-30T09:00:00.000Z" }),
        ],
      }),
    ]);
    expect(result.map((e) => e.providerHandleId)).toEqual(["thread-1", "thread-2"]);
  });

  it("sorts collected entries by lastActivityAt descending", () => {
    const result = aggregateSessionEntries([
      settled({
        entries: [
          entry({ providerHandleId: "old", lastActivityAt: "2026-04-29T10:00:00.000Z" }),
          entry({ providerHandleId: "new", lastActivityAt: "2026-04-30T10:00:00.000Z" }),
        ],
      }),
    ]);
    expect(result.map((e) => e.providerHandleId)).toEqual(["new", "old"]);
  });
});

describe("sumFilteredAlreadyImportedCount", () => {
  it("returns 0 when no queries report a filtered count", () => {
    expect(sumFilteredAlreadyImportedCount([settled({ entries: [] })])).toBe(0);
  });

  it("sums the filtered already-imported counts across queries", () => {
    const total = sumFilteredAlreadyImportedCount([
      settled({ entries: [], filteredAlreadyImportedCount: 2 }),
      settled({ entries: [], filteredAlreadyImportedCount: 3 }),
      settled(undefined),
    ]);
    expect(total).toBe(5);
  });
});

describe("collectProviderErrorRows", () => {
  it("returns no rows when no providers are being fetched", () => {
    expect(collectProviderErrorRows(null, [], new Map())).toEqual([]);
  });

  it("returns a row for each provider whose request failed", () => {
    const rows = collectProviderErrorRows(
      ["claude", "codex"],
      [settled(undefined, ""), settled({ entries: [] })],
      new Map([["claude", "Claude Code"]]),
    );
    expect(rows).toEqual([
      { provider: "claude", label: "Claude Code", message: null, retrying: false },
    ]);
  });

  it("returns a row for a provider the daemon reported as failed in a good response", () => {
    const rows = collectProviderErrorRows(
      ["codex"],
      [
        settled({
          entries: [],
          providerErrors: [{ provider: "codex", message: "timed out" }],
        }),
      ],
      new Map([["codex", "Codex"]]),
    );
    expect(rows).toEqual([
      { provider: "codex", label: "Codex", message: "timed out", retrying: false },
    ]);
  });

  it("uses provider id when the label map has no entry", () => {
    const rows = collectProviderErrorRows(["codex"], [settled(undefined, "")], new Map());
    expect(rows).toEqual([{ provider: "codex", label: "codex", message: null, retrying: false }]);
  });

  it("shows the current request failure instead of an older provider error", () => {
    const query = settled(
      { entries: [], providerErrors: [{ provider: "codex", message: "old provider failure" }] },
      "  Connection closed. Reconnect the host and retry.  ",
    );
    expect(collectProviderErrorRows(["codex"], [query], new Map())).toEqual([
      {
        provider: "codex",
        label: "codex",
        message: "Connection closed. Reconnect the host and retry.",
        retrying: false,
      },
    ]);
  });

  it("keeps the provider failure visible while its retry is in flight", () => {
    const query = {
      ...settled({
        entries: [],
        providerErrors: [{ provider: "codex", message: "Run codex login and retry." }],
      }),
      isFetching: true,
    };
    expect(collectProviderErrorRows(["codex"], [query], new Map())).toEqual([
      {
        provider: "codex",
        label: "codex",
        message: "Run codex login and retry.",
        retrying: true,
      },
    ]);
  });
});

describe("nextPageLimit", () => {
  it("grows the per-provider limit one step at a time", () => {
    expect(nextPageLimit(PER_PROVIDER_LIMIT)).toBe(45);
    expect(nextPageLimit(45)).toBe(90);
    expect(nextPageLimit(90)).toBe(200);
  });

  it("stops at the protocol ceiling", () => {
    expect(nextPageLimit(200)).toBe(200);
  });
});

describe("hasMoreSessions", () => {
  it("reports more when a provider filled the requested page", () => {
    expect(hasMoreSessions([settled({ entries: [entry(), entry()] })], 2)).toBe(true);
  });

  it("reports no more once every provider returned a short page", () => {
    expect(hasMoreSessions([settled({ entries: [entry()] })], 2)).toBe(false);
  });

  it("reports no more at the last page size, however full the page is", () => {
    expect(hasMoreSessions([settled({ entries: [entry(), entry()] })], 200)).toBe(false);
  });

  it("keeps reporting more while the next page replaces placeholder rows", () => {
    expect(
      hasMoreSessions([{ ...settled({ entries: [entry()] }), isPlaceholderData: true }], 45),
    ).toBe(true);
  });
});

describe("resolveDirectoryLabel", () => {
  const projects = [
    { rootPath: "/home/me/paseo", name: "paseo" },
    { rootPath: "/home/me/paseo/packages/app", name: "paseo app" },
  ];

  it("matches Windows roots across case and separator differences", () => {
    expect(
      resolveDirectoryLabel("c:/work/repo", [{ rootPath: "C:\\Work\\Repo\\", name: "Demo" }]),
    ).toEqual({ name: "Demo" });
  });

  it("keeps the original subdirectory casing under the deepest Windows project", () => {
    expect(
      resolveDirectoryLabel("C:\\Work\\Repo\\App\\Src\\UI", [
        { rootPath: "C:/work/repo/app", name: "App" },
        { rootPath: "C:/Work/Repo", name: "Demo" },
      ]),
    ).toEqual({ name: "App", detail: "Src/UI" });
  });

  it("matches UNC paths and drive roots", () => {
    expect(
      resolveDirectoryLabel("\\\\Host\\Share\\Docs", [{ rootPath: "//host/share", name: "Team" }]),
    ).toEqual({ name: "Team", detail: "Docs" });
    expect(resolveDirectoryLabel("D:\\Data", [{ rootPath: "d:/", name: "Drive" }])).toEqual({
      name: "Drive",
      detail: "Data",
    });
  });

  it("does not match Windows components of different lengths after case folding", () => {
    const directory = "C:/\u0130/Data";
    expect(resolveDirectoryLabel(directory, [{ rootPath: "C:/i\u0307", name: "Demo" }])).toEqual({
      name: directory,
    });
  });

  it("collapses repeated Windows separators without losing the UNC prefix", () => {
    expect(
      resolveDirectoryLabel("C:/Work/Repo//Src", [{ rootPath: "C:/Work/Repo", name: "Demo" }]),
    ).toEqual({ name: "Demo", detail: "Src" });
    expect(
      resolveDirectoryLabel("//Host/Share//Docs", [{ rootPath: "//Host/Share", name: "Team" }]),
    ).toEqual({ name: "Team", detail: "Docs" });
  });

  it("preserves unmatched Windows paths and case-sensitive POSIX labels", () => {
    expect(
      resolveDirectoryLabel("C:\\Work\\Repo2", [{ rootPath: "C:/work/repo", name: "Demo" }]),
    ).toEqual({ name: "C:\\Work\\Repo2" });
    expect(resolveDirectoryLabel("/home/me/Paseo", projects)).toEqual({ name: "/home/me/Paseo" });
  });

  it("names the project root after the project alone", () => {
    expect(resolveDirectoryLabel("/home/me/paseo", projects)).toEqual({ name: "paseo" });
  });

  it("qualifies a worktree under the project with its path below the root", () => {
    expect(
      resolveDirectoryLabel("/home/me/paseo/.dev/worktrees/abc/zebra", [projects[0]!]),
    ).toEqual({ name: "paseo", detail: ".dev/worktrees/abc/zebra" });
  });

  it("tells two worktrees of the same project apart", () => {
    const zebra = resolveDirectoryLabel("/home/me/paseo/.dev/worktrees/abc/zebra", [projects[0]!]);
    const otter = resolveDirectoryLabel("/home/me/paseo/.dev/worktrees/def/otter", [projects[0]!]);
    expect(zebra).not.toEqual(otter);
    expect([zebra.detail, otter.detail]).toEqual([
      ".dev/worktrees/abc/zebra",
      ".dev/worktrees/def/otter",
    ]);
  });

  it("picks the most specific project root containing the directory", () => {
    expect(resolveDirectoryLabel("/home/me/paseo/packages/app/src", projects)).toEqual({
      name: "paseo app",
      detail: "src",
    });
  });

  it("ignores trailing slashes on both sides", () => {
    expect(
      resolveDirectoryLabel("/home/me/paseo/", [{ rootPath: "/home/me/paseo/", name: "p" }]),
    ).toEqual({ name: "p" });
  });

  it("does not match a project root that is only a string prefix", () => {
    expect(resolveDirectoryLabel("/home/me/paseo-fork", projects)).toEqual({
      name: "/home/me/paseo-fork",
    });
  });

  it("falls back to the path when no project owns the directory", () => {
    expect(resolveDirectoryLabel("/tmp/scratch", projects)).toEqual({ name: "/tmp/scratch" });
  });
});

describe("formatDirectoryLabel", () => {
  it("shows the project name alone at its root", () => {
    expect(formatDirectoryLabel({ name: "paseo" })).toBe("paseo");
  });

  it("appends the path under the root so worktrees of one project read apart", () => {
    expect(formatDirectoryLabel({ name: "paseo", detail: ".dev/worktrees/zebra" })).toBe(
      "paseo · .dev/worktrees/zebra",
    );
  });
});

describe("resolveImportTarget", () => {
  it("trusts a scoped listing, whose rows the daemon already matched realpath-aware", () => {
    expect(
      resolveImportTarget({
        entryCwd: "/private/repo/paseo",
        workspaceCwd: "/repo/paseo",
        workspaceId: "ws-1",
        isScopedListing: true,
      }),
    ).toEqual({ workspaceId: "ws-1", crossWorkspace: false });
  });

  it.each([
    ["/repo/paseo/", "/repo/paseo"],
    ["C:\\Work\\repo", "C:\\Work\\Repo"],
    ["c:/Work/Repo", "C:\\Work\\Repo\\"],
    ["C:\\", "c:/"],
    ["\\\\?\\C:\\Work\\Repo", "C:/work/repo"],
    ["\\\\server\\share\\Repo", "//SERVER/share/repo/"],
  ])("keeps the workspace after Show all for %s and %s", (entryCwd, workspaceCwd) => {
    expect(
      resolveImportTarget({
        entryCwd,
        workspaceCwd,
        workspaceId: "ws-1",
        isScopedListing: false,
      }),
    ).toEqual({ workspaceId: "ws-1", crossWorkspace: false });
  });

  it.each([
    ["/repo/other", "/repo/paseo"],
    ["/work/Repo", "/work/repo"],
    ["D:/work/repo", "C:\\Work\\Repo"],
    ["C:\\Work\\Repo\\.dev\\worktrees\\Zebra", "C:\\Work\\Repo"],
    ["C:/work/repo-other", "C:\\Work\\Repo"],
    ["\\\\server\\other\\Repo", "\\\\server\\share\\Repo"],
  ])(
    "drops the workspace after Show all for distinct paths %s and %s",
    (entryCwd, workspaceCwd) => {
      expect(
        resolveImportTarget({
          entryCwd,
          workspaceCwd,
          workspaceId: "ws-1",
          isScopedListing: false,
        }),
      ).toEqual({ crossWorkspace: true });
    },
  );

  it("asks for a new workspace when the sheet was opened to create one", () => {
    expect(
      resolveImportTarget({ entryCwd: "/repo/paseo", isScopedListing: false, newWorkspace: true }),
    ).toEqual({ newWorkspace: true, crossWorkspace: true });
  });

  it("treats a sheet with no workspace as cross-workspace", () => {
    expect(resolveImportTarget({ entryCwd: "/repo/paseo", isScopedListing: false })).toEqual({
      crossWorkspace: true,
    });
  });
});

describe("getSessionTitle", () => {
  it("prefers the trimmed title", () => {
    expect(getSessionTitle(entry({ title: "  Importable  " }))).toBe("Importable");
  });

  it("falls back to the trimmed first prompt preview when title is empty", () => {
    expect(getSessionTitle(entry({ title: "   ", firstPromptPreview: "  Hello  " }))).toBe("Hello");
  });

  it("falls back to Untitled session when both title and first prompt are blank", () => {
    expect(getSessionTitle(entry({ title: null, firstPromptPreview: "   " }))).toBe(
      "Untitled session",
    );
  });
});

describe("getPromptPreview", () => {
  it("prefers the trimmed last prompt preview", () => {
    expect(
      getPromptPreview(
        entry({ lastPromptPreview: "  later  ", firstPromptPreview: "  earlier  " }),
      ),
    ).toBe("later");
  });

  it("falls back to the first prompt preview when last is blank", () => {
    expect(
      getPromptPreview(entry({ lastPromptPreview: "   ", firstPromptPreview: "  earlier  " })),
    ).toBe("earlier");
  });

  it("falls back to a placeholder when both prompts are blank", () => {
    expect(getPromptPreview(entry({ lastPromptPreview: null, firstPromptPreview: null }))).toBe(
      "No prompt preview",
    );
  });
});

describe("computeEmptyState", () => {
  const baseInputs = {
    isLoadingSessions: false,
    allQueriesErrored: false,
    isQueryingProviders: true,
    allQueriesSettled: true,
    selectedProvider: ALL_FILTER_VALUE,
    hasQuery: false,
    aggregatedCount: 0,
    visibleCount: 0,
    totalAlreadyImportedCount: 0,
    providerLabelById: new Map<string, string>(),
  };

  it("hides the empty state while sessions are still loading", () => {
    const result = computeEmptyState({ ...baseInputs, isLoadingSessions: true });
    expect(result.showEmptyState).toBe(false);
  });

  it("hides the empty state when every query errored", () => {
    const result = computeEmptyState({ ...baseInputs, allQueriesErrored: true });
    expect(result.showEmptyState).toBe(false);
  });

  it("hides the empty state until every provider query has settled", () => {
    const result = computeEmptyState({ ...baseInputs, allQueriesSettled: false });
    expect(result.showEmptyState).toBe(false);
  });

  it("hides the empty state when there are visible entries", () => {
    const result = computeEmptyState({
      ...baseInputs,
      aggregatedCount: 2,
      visibleCount: 2,
    });
    expect(result.showEmptyState).toBe(false);
  });

  it("shows the default no-sessions message when nothing is loaded and nothing is filtered", () => {
    const result = computeEmptyState(baseInputs);
    expect(result).toEqual({
      showEmptyState: true,
      emptyStateTitle: "No recent sessions to import.",
    });
  });

  it("says nothing matched when a query narrowed the list to nothing", () => {
    const result = computeEmptyState({
      ...baseInputs,
      hasQuery: true,
      totalAlreadyImportedCount: 4,
    });
    expect(result.emptyStateTitle).toBe("No sessions match your search.");
  });

  it("shows the already-imported message when imported entries were filtered out", () => {
    const result = computeEmptyState({
      ...baseInputs,
      totalAlreadyImportedCount: 4,
    });
    expect(result.emptyStateTitle).toBe("All recent sessions are already imported.");
  });

  it("shows a provider-scoped message when a filter hides aggregated entries", () => {
    const result = computeEmptyState({
      ...baseInputs,
      selectedProvider: "claude",
      aggregatedCount: 3,
      providerLabelById: new Map([["claude", "Claude Code"]]),
    });
    expect(result.emptyStateTitle).toBe("No Claude Code sessions found.");
  });

  it("falls back to the provider id when the filtered provider lacks a label", () => {
    const result = computeEmptyState({
      ...baseInputs,
      selectedProvider: "z-ai",
      aggregatedCount: 1,
    });
    expect(result.emptyStateTitle).toBe("No z-ai sessions found.");
  });
});

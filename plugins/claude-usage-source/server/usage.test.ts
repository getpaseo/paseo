import { isDeepStrictEqual } from "node:util";
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchUsage, discover } from "./usage.js";
import { inputSchema, type UsageInput } from "../shared/input.js";
import { hashAccountKey, type UsageReport } from "@getpaseo/plugin/server/usage";

function credentialInput(directory: string): UsageInput {
  return { route: { store: "claude", path: join(directory, ".credentials.json") } };
}

function writeClaudeCredentials(
  dir: string,
  accessToken: string,
  refreshToken = "rt_test",
  subscriptionType = "pro",
  rateLimitTier = "default_1x",
): void {
  writeFileSync(
    join(dir, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: { accessToken, refreshToken, subscriptionType, rateLimitTier },
    }),
  );
}

function makeClaudeResponse(
  overrides: Partial<{
    five_hour: { utilization: number | string; resets_at: string };
    seven_day: { utilization: number | string; resets_at: string };
    seven_day_opus: { utilization: number | string; resets_at: string };
  }> = {},
) {
  return {
    five_hour: { utilization: 11, resets_at: "2026-06-01T21:00:00Z" },
    seven_day: { utilization: 1, resets_at: "2026-06-04T00:00:00Z" },
    seven_day_opus: { utilization: 0.5, resets_at: "2026-06-04T00:00:00Z" },
    ...overrides,
  };
}

function mockFetch(handlers: Map<string, () => Response>): typeof fetch {
  return vi.fn(async (url: RequestInfo | URL) => {
    const key = url.toString();
    const handler = handlers.get(key);
    if (!handler) throw new Error(`Unmocked fetch: ${key}`);
    return handler();
  }) as unknown as typeof fetch;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("claude usage source", () => {
  let claudeHome: string;
  let homeDir: string;
  let fetchApi: typeof fetch;
  let originalEnv: Record<string, string | undefined>;
  beforeEach(() => {
    claudeHome = mkdtempSync(join(tmpdir(), "usage-claude-"));
    homeDir = mkdtempSync(join(tmpdir(), "usage-home-"));
    originalEnv = { ...process.env };
    process.env["HOME"] = homeDir;
    process.env["USERPROFILE"] = homeDir;
    process.env["CLAUDE_CONFIG_DIR"] = claudeHome;
    for (const key of [
      "APPDATA",
      "COPILOT_TOKEN",
      "GITHUB_TOKEN",
      "GITHUB_PAT",
      "CURSOR_ACCESS_TOKEN",
      "CURSOR_TOKEN",
      "ZAI_API_KEY",
      "GLM_API_KEY",
      "GROK_API_KEY",
      "GROK_TOKEN",
      "KIMI_TOKEN",
      "KIMI_API_KEY",
      "KIMI_CODE_HOME",
      "MINIMAX_API_KEY",
      "MINIMAX_BASE_URL",
    ])
      delete process.env[key];
    fetchApi = mockFetch(new Map());
  });
  afterEach(() => {
    rmSync(claudeHome, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    for (const key in originalEnv) process.env[key] = originalEnv[key];
  });
  function service(
    _options: {
      platform?: typeof process.platform;
      keychain?: () => Promise<unknown | null>;
      cursorHomeDir?: string;
      kimiHomeDir?: string;
    } = {},
  ) {
    return {
      listUsage: async () => {
        const report = await fetchUsage(credentialInput(claudeHome), (url, init) =>
          fetchApi(url, init),
        );
        return {
          providers: [
            {
              providerId: "claude",
              ...report,
              error: report.error ?? null,
              planLabel: report.planLabel ?? null,
            },
          ],
        };
      },
    };
  }
  function findProvider(
    result: { providers: Array<{ providerId: string } & UsageReport> },
    id: string,
  ) {
    const report = result.providers.find((item) => item.providerId === id);
    if (!report) throw new Error(`Missing usage source ${id}`);
    return report;
  }
  it("fetches Claude usage, coerces API numbers, and attaches HTTP timeout signals", async () => {
    writeClaudeCredentials(claudeHome, "at_valid");
    fetchApi = mockFetch(
      new Map([
        [
          "https://api.anthropic.com/api/oauth/usage",
          () =>
            jsonResponse(
              makeClaudeResponse({
                five_hour: { utilization: "11", resets_at: "2026-06-01T21:00:00Z" },
              }),
            ),
        ],
      ]),
    );

    const result = await service().listUsage();
    const claude = findProvider(result, "claude");

    expect(claude).toMatchObject({
      status: "available",
      planLabel: "Pro 1x",
      windows: expect.arrayContaining([
        expect.objectContaining({ id: "five_hour", usedPct: 11 }),
        expect.objectContaining({ id: "weekly", usedPct: 1 }),
        expect.objectContaining({ id: "weekly_model_opus", usedPct: 0.5 }),
      ]),
    });
    expect(fetchApi).toHaveBeenCalledWith(
      "https://api.anthropic.com/api/oauth/usage",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });
  it("reports USD extra usage alongside rolling windows without adding a summary window", async () => {
    writeClaudeCredentials(claudeHome, "at_valid");
    fetchApi = mockFetch(
      new Map([
        [
          "https://api.anthropic.com/api/oauth/usage",
          () =>
            jsonResponse({
              ...makeClaudeResponse(),
              extra_usage: {
                is_enabled: true,
                monthly_limit: 5000,
                used_credits: 1250,
                currency: "USD",
              },
            }),
        ],
      ]),
    );

    const claude = findProvider(await service().listUsage(), "claude");

    expect(claude.balances).toEqual([
      expect.objectContaining({
        id: "extra_usage_monthly",
        used: 12.5,
        remaining: 37.5,
        limit: 50,
        unit: "usd",
      }),
    ]);
    expect(claude.details).toContainEqual(
      expect.objectContaining({ id: "extra_usage", value: "Enabled" }),
    );
    expect(claude.windows.map((window) => window.id)).not.toContain("extra_usage_monthly");
  });

  it("reports USD extra usage as a Monthly spend summary window when rolling windows are absent", async () => {
    writeClaudeCredentials(claudeHome, "at_valid");
    fetchApi = mockFetch(
      new Map([
        [
          "https://api.anthropic.com/api/oauth/usage",
          () =>
            jsonResponse({
              extra_usage: {
                is_enabled: true,
                monthly_limit: 5000,
                used_credits: 1250,
                currency: "USD",
              },
            }),
        ],
      ]),
    );

    const claude = findProvider(await service().listUsage(), "claude");

    expect(claude.balances).toEqual([
      expect.objectContaining({
        id: "extra_usage_monthly",
        used: 12.5,
        remaining: 37.5,
        limit: 50,
        unit: "usd",
      }),
    ]);
    expect(claude.details).toContainEqual(
      expect.objectContaining({ id: "extra_usage", value: "Enabled" }),
    );
    expect(claude.windows).toEqual([
      expect.objectContaining({
        id: "extra_usage_monthly",
        label: "Monthly spend",
        shortLabel: "mo",
        summary: true,
        usedPct: 25,
        remainingPct: 75,
        resetsAt: null,
        tone: "ok",
      }),
    ]);
  });

  it("summarizes Enterprise extra usage with a clean plan badge and without empty-window warnings", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      writeClaudeCredentials(
        claudeHome,
        "at_valid",
        "rt_test",
        "enterprise",
        "default_claude_zero",
      );
      fetchApi = mockFetch(
        new Map([
          [
            "https://api.anthropic.com/api/oauth/usage",
            () =>
              jsonResponse({
                five_hour: null,
                seven_day: null,
                extra_usage: {
                  is_enabled: true,
                  monthly_limit: 500_000,
                  used_credits: 150_000,
                  currency: "USD",
                },
              }),
          ],
        ]),
      );

      const claude = findProvider(await service().listUsage(), "claude");

      expect(claude).toMatchObject({
        status: "available",
        planLabel: "Enterprise",
        windows: [
          expect.objectContaining({
            id: "extra_usage_monthly",
            label: "Monthly spend",
            shortLabel: "mo",
            summary: true,
            usedPct: 30,
            remainingPct: 70,
            resetsAt: null,
            tone: "ok",
          }),
        ],
        balances: [
          expect.objectContaining({
            id: "extra_usage_monthly",
            used: 1500,
            remaining: 3500,
            limit: 5000,
            unit: "usd",
          }),
        ],
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("emits the extra usage summary window for non-USD enterprise accounts without a USD balance", async () => {
    writeClaudeCredentials(claudeHome, "at_valid", "rt_test", "enterprise", "default_claude_zero");
    fetchApi = mockFetch(
      new Map([
        [
          "https://api.anthropic.com/api/oauth/usage",
          () =>
            jsonResponse({
              extra_usage: {
                is_enabled: true,
                monthly_limit: 5000,
                used_credits: 5500,
                currency: "EUR",
              },
            }),
        ],
      ]),
    );

    const claude = findProvider(await service().listUsage(), "claude");

    expect(claude.windows).toEqual([
      expect.objectContaining({
        id: "extra_usage_monthly",
        label: "Monthly spend",
        shortLabel: "mo",
        summary: true,
        usedPct: expect.closeTo(110, 5),
        remainingPct: 0,
        tone: "danger",
      }),
    ]);
    expect(claude.balances).toEqual([]);
  });

  it("suppresses empty-window warnings when a spend-only account has a USD balance without used_credits", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      writeClaudeCredentials(
        claudeHome,
        "at_valid",
        "rt_test",
        "enterprise",
        "default_claude_zero",
      );
      fetchApi = mockFetch(
        new Map([
          [
            "https://api.anthropic.com/api/oauth/usage",
            () =>
              jsonResponse({
                five_hour: null,
                seven_day: null,
                extra_usage: {
                  is_enabled: true,
                  monthly_limit: 5000,
                  used_credits: null,
                  currency: "USD",
                },
              }),
          ],
        ]),
      );

      const claude = findProvider(await service().listUsage(), "claude");

      expect(claude.windows).toEqual([]);
      expect(claude.balances).toEqual([
        expect.objectContaining({
          id: "extra_usage_monthly",
          limit: 50,
          unit: "usd",
        }),
      ]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    { is_enabled: false, monthly_limit: 5000, used_credits: 1250, currency: "USD" },
    { is_enabled: true, monthly_limit: 0, used_credits: 1250, currency: "USD" },
    { is_enabled: true, monthly_limit: 5000, used_credits: null, currency: "USD" },
    { is_enabled: true, monthly_limit: null, used_credits: 1250, currency: "USD" },
  ])("omits the extra usage summary window for %j", async (extra_usage) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      writeClaudeCredentials(claudeHome, "at_valid");
      fetchApi = mockFetch(
        new Map([
          ["https://api.anthropic.com/api/oauth/usage", () => jsonResponse({ extra_usage })],
        ]),
      );

      const claude = findProvider(await service().listUsage(), "claude");

      expect(claude.windows).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it.each(["EUR", null, undefined])(
    "does not report extra usage balances for currency %j",
    async (currency) => {
      writeClaudeCredentials(claudeHome, "at_valid");
      fetchApi = mockFetch(
        new Map([
          [
            "https://api.anthropic.com/api/oauth/usage",
            () =>
              jsonResponse({
                ...makeClaudeResponse(),
                extra_usage: { monthly_limit: 5000, used_credits: 1250, currency },
              }),
          ],
        ]),
      );

      const claude = findProvider(await service().listUsage(), "claude");

      expect(claude.balances).toEqual([]);
    },
  );

  it("accepts a null Claude resets_at when a window has no scheduled reset", async () => {
    writeClaudeCredentials(claudeHome, "at_valid");
    fetchApi = mockFetch(
      new Map([
        [
          "https://api.anthropic.com/api/oauth/usage",
          () =>
            jsonResponse({
              five_hour: { utilization: 0, resets_at: null },
              seven_day: { utilization: 1, resets_at: "2026-06-04T00:00:00Z" },
            }),
        ],
      ]),
    );

    const result = await service().listUsage();
    const claude = findProvider(result, "claude");

    expect(claude).toMatchObject({
      status: "available",
      windows: expect.arrayContaining([
        expect.objectContaining({ id: "five_hour", usedPct: 0, resetsAt: null }),
        expect.objectContaining({ id: "weekly", usedPct: 1 }),
      ]),
    });
  });

  it.each(["empty home", "unrelated files"])(
    "discovers no Claude logins in %s",
    async (scenario) => {
      if (scenario === "unrelated files") writeFileSync(join(homeDir, "unrelated.json"), "{}");
      expect(
        await discover({ kind: "global" }, { home: homeDir, env: {}, platform: "linux" }),
      ).toEqual([]);
    },
  );

  it("returns unavailable on 401 without refreshing or rewriting credentials", async () => {
    writeClaudeCredentials(claudeHome, "at_expired", "rt_valid");
    const credPath = join(claudeHome, ".credentials.json");
    const before = readFileSync(credPath, "utf8");
    let usageCalls = 0;
    fetchApi = vi.fn(async (url: RequestInfo | URL) => {
      const endpoint = url.toString();
      if (endpoint === "https://api.anthropic.com/api/oauth/usage") {
        usageCalls += 1;
        return new Response(null, { status: 401 });
      }
      // The read-only fetcher must never hit the OAuth token endpoint.
      throw new Error(`Unmocked: ${endpoint}`);
    }) as never;

    const result = await service().listUsage();

    expect(findProvider(result, "claude").status).toBe("unavailable");
    expect(usageCalls).toBe(1);
    // The credentials file must be left untouched for the Claude CLI to own.
    expect(readFileSync(credPath, "utf8")).toBe(before);
  });
});

describe("usage bars escalate as they fill", () => {
  let claudeHome: string;

  beforeEach(() => {
    claudeHome = mkdtempSync(join(tmpdir(), "paseo-tone-claude-"));
  });

  afterEach(() => {
    rmSync(claudeHome, { recursive: true, force: true });
  });

  function claudeAt(utilization: number) {
    writeClaudeCredentials(claudeHome, "at_valid");
    process.env["CLAUDE_CONFIG_DIR"] = claudeHome;
    return fetchUsage(
      credentialInput(claudeHome),
      mockFetch(
        new Map([
          [
            "https://api.anthropic.com/api/oauth/usage",
            () => jsonResponse({ seven_day: { utilization, resets_at: "2026-06-04T00:00:00Z" } }),
          ],
        ]),
      ),
    );
  }

  it.each([
    [10, "ok"],
    [75, "warning"],
    [99, "danger"],
  ])("a Claude window at %s%% is %s", async (utilization, tone) => {
    const usage = await claudeAt(utilization);
    expect(usage.windows).toEqual([expect.objectContaining({ id: "weekly", tone })]);
  });
});

describe("Claude usage source scoped weekly limits", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  let claudeHome: string;

  beforeEach(() => {
    claudeHome = mkdtempSync(join(tmpdir(), "paseo-claude-limits-"));
  });

  afterEach(() => {
    rmSync(claudeHome, { recursive: true, force: true });
  });

  function fableLimit(overrides: Record<string, unknown> = {}) {
    return {
      kind: "weekly_scoped",
      group: "weekly",
      percent: 0,
      severity: "normal",
      resets_at: "2026-06-04T00:00:00Z",
      is_active: false,
      scope: { model: { id: null, display_name: "Fable" }, surface: null },
      ...overrides,
    };
  }

  function claudeProvider(body: unknown) {
    writeClaudeCredentials(claudeHome, "at_valid");
    process.env["CLAUDE_CONFIG_DIR"] = claudeHome;
    const fetchApi = mockFetch(
      new Map([["https://api.anthropic.com/api/oauth/usage", () => jsonResponse(body)]]),
    );
    return { provider: { fetchUsage: () => fetchUsage(credentialInput(claudeHome), fetchApi) } };
  }

  it("renders a scoped weekly limit as its own window", async () => {
    const { provider } = claudeProvider({
      five_hour: { utilization: 6, resets_at: "2026-06-01T21:00:00Z" },
      seven_day: { utilization: 23, resets_at: "2026-06-04T00:00:00Z" },
      limits: [fableLimit()],
    });

    const usage = await provider.fetchUsage();

    expect(usage.windows).toContainEqual(
      expect.objectContaining({ id: "weekly_model_fable", label: "Weekly · Fable" }),
    );
  });

  it("summarizes the session and weekly windows by default, not scoped ones", async () => {
    const { provider } = claudeProvider({
      five_hour: { utilization: 6, resets_at: "2026-06-01T21:00:00Z" },
      seven_day: { utilization: 23, resets_at: "2026-06-04T00:00:00Z" },
      limits: [fableLimit()],
    });

    const usage = await provider.fetchUsage();

    expect(usage.windows.map((window) => [window.id, window.summary ?? false])).toEqual([
      ["five_hour", true],
      ["weekly", true],
      ["weekly_model_fable", false],
    ]);
  });

  it("gives every window a short label for tight spaces", async () => {
    const { provider } = claudeProvider({
      five_hour: { utilization: 6, resets_at: "2026-06-01T21:00:00Z" },
      seven_day: { utilization: 23, resets_at: "2026-06-04T00:00:00Z" },
      limits: [fableLimit()],
    });

    const usage = await provider.fetchUsage();

    expect(usage.windows.map((window) => [window.id, window.shortLabel])).toEqual([
      ["five_hour", "5h"],
      ["weekly", "wk"],
      ["weekly_model_fable", "wk Fable"],
    ]);
  });

  it("renders a scoped window that is at zero and inactive", async () => {
    const { provider } = claudeProvider({
      seven_day: { utilization: 23, resets_at: "2026-06-04T00:00:00Z" },
      limits: [fableLimit({ percent: 0, is_active: false })],
    });

    const usage = await provider.fetchUsage();

    expect(usage.windows).toContainEqual(
      expect.objectContaining({ id: "weekly_model_fable", usedPct: 0, remainingPct: 100 }),
    );
  });

  it("ignores session and all-models entries so they do not duplicate the top-level windows", async () => {
    const { provider } = claudeProvider({
      five_hour: { utilization: 6, resets_at: "2026-06-01T21:00:00Z" },
      seven_day: { utilization: 23, resets_at: "2026-06-04T00:00:00Z" },
      limits: [
        { kind: "session", percent: 6, resets_at: "2026-06-01T21:00:00Z", scope: null },
        { kind: "weekly_all", percent: 23, resets_at: "2026-06-04T00:00:00Z", scope: null },
        fableLimit(),
      ],
    });

    const usage = await provider.fetchUsage();

    expect(usage.windows.map((window) => window.id)).toEqual([
      "five_hour",
      "weekly",
      "weekly_model_fable",
    ]);
  });

  // Regression for #13735: the card vanished from the sidebar summary when the response
  // carried the session and weekly windows only in limits[].
  it("reads the session and weekly windows from limits[] when the top-level keys are null", async () => {
    const { provider } = claudeProvider({
      five_hour: null,
      seven_day: null,
      limits: [
        { kind: "session", percent: 6, resets_at: "2026-06-01T21:00:00Z", scope: null },
        { kind: "weekly_all", percent: 23, resets_at: "2026-06-04T00:00:00Z", scope: null },
        fableLimit(),
      ],
    });

    const usage = await provider.fetchUsage();

    expect(
      usage.windows.map((window) => [window.id, window.usedPct, window.summary ?? false]),
    ).toEqual([
      ["five_hour", 6, true],
      ["weekly", 23, true],
      ["weekly_model_fable", 0, false],
    ]);
  });

  it("prefers present top-level keys over limits[] and falls back only for null ones", async () => {
    const { provider } = claudeProvider({
      five_hour: null,
      seven_day: { utilization: 23, resets_at: "2026-06-04T00:00:00Z" },
      limits: [
        { kind: "session", percent: 0, resets_at: null, scope: null },
        { kind: "session", percent: 88, resets_at: "2026-06-01T22:00:00Z", scope: null },
        { kind: "weekly_all", percent: 99, resets_at: "2026-06-05T00:00:00Z", scope: null },
      ],
    });

    const usage = await provider.fetchUsage();

    expect(usage.windows).toEqual([
      expect.objectContaining({
        id: "five_hour",
        label: "Session",
        shortLabel: "5h",
        usedPct: 0,
        resetsAt: null,
        durationSeconds: 5 * 3600,
        summary: true,
      }),
      expect.objectContaining({
        id: "weekly",
        label: "Weekly",
        shortLabel: "wk",
        usedPct: 23,
        resetsAt: "2026-06-04T00:00:00Z",
        durationSeconds: 7 * 86400,
        summary: true,
      }),
    ]);
  });

  it("combines limits[] unscoped windows with model-scoped windows without duplicating legacy keys", async () => {
    const { provider } = claudeProvider({
      five_hour: null,
      seven_day: null,
      seven_day_opus: { utilization: 10, resets_at: "2026-06-04T00:00:00Z" },
      limits: [
        { kind: "session", percent: 12, resets_at: "2026-06-01T21:00:00Z", scope: null },
        { kind: "weekly_all", percent: 34, resets_at: "2026-06-04T00:00:00Z", scope: null },
        fableLimit({
          percent: 15,
          scope: { model: { id: "sonnet", display_name: "Sonnet" }, surface: null },
        }),
        fableLimit({
          percent: 40,
          scope: { model: { id: "opus", display_name: "Opus" }, surface: null },
        }),
      ],
    });

    const usage = await provider.fetchUsage();

    expect(
      usage.windows.map((window) => [
        window.id,
        window.label,
        window.usedPct,
        window.summary ?? false,
      ]),
    ).toEqual([
      ["five_hour", "Session", 12, true],
      ["weekly", "Weekly", 34, true],
      ["weekly_model_opus", "Weekly · Opus", 40, false],
      ["weekly_model_sonnet", "Weekly · Sonnet", 15, false],
    ]);
  });

  it("skips malformed and null-percent unscoped limits[] entries without suppressing extra usage", async () => {
    const { provider } = claudeProvider({
      five_hour: null,
      seven_day: null,
      limits: [
        { percent: "not-a-kind" },
        { kind: "session", percent: null, resets_at: null, scope: null },
        { kind: "weekly_all", percent: null, resets_at: null, scope: null },
      ],
      extra_usage: {
        is_enabled: true,
        monthly_limit: 500_000,
        used_credits: 150_000,
        currency: "USD",
      },
    });

    const usage = await provider.fetchUsage();

    expect(usage.windows).toEqual([
      expect.objectContaining({
        id: "extra_usage_monthly",
        usedPct: 30,
        summary: true,
      }),
    ]);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("parses valid unscoped limits[] entries that follow malformed or null-percent entries", async () => {
    const { provider } = claudeProvider({
      five_hour: null,
      seven_day: null,
      limits: [
        { percent: "not-a-kind" },
        { kind: "session", percent: null, resets_at: null, scope: null },
        { kind: "session", percent: 18, resets_at: "2026-06-01T21:00:00Z", scope: null },
        { kind: "weekly_all", percent: 42, resets_at: "2026-06-04T00:00:00Z", scope: null },
      ],
    });

    const usage = await provider.fetchUsage();

    expect(usage.windows.map((window) => [window.id, window.usedPct])).toEqual([
      ["five_hour", 18],
      ["weekly", 42],
    ]);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("labels a surface-scoped limit from its surface name", async () => {
    const { provider } = claudeProvider({
      seven_day: { utilization: 23, resets_at: "2026-06-04T00:00:00Z" },
      limits: [
        fableLimit({ scope: { model: null, surface: { id: "code", display_name: "Code" } } }),
      ],
    });

    const usage = await provider.fetchUsage();

    expect(usage.windows).toContainEqual(
      expect.objectContaining({ id: "weekly_surface_code", label: "Weekly · Code" }),
    );
  });

  it("skips a scoped limit with no resolvable label rather than rendering an unlabelled bar", async () => {
    const { provider } = claudeProvider({
      seven_day: { utilization: 23, resets_at: "2026-06-04T00:00:00Z" },
      limits: [fableLimit({ scope: { model: { id: null, display_name: null }, surface: null } })],
    });

    const usage = await provider.fetchUsage();

    expect(usage.windows.map((window) => window.id)).toEqual(["weekly"]);
    expect(console.warn).toHaveBeenCalled();
  });

  // Regression: an additive section must never take down data that already parsed.
  it("keeps the top-level windows when a limits entry is malformed", async () => {
    const { provider } = claudeProvider({
      five_hour: { utilization: 6, resets_at: "2026-06-01T21:00:00Z" },
      seven_day: { utilization: 23, resets_at: "2026-06-04T00:00:00Z" },
      limits: [{ percent: "not-a-kind" }, fableLimit()],
    });

    const usage = await provider.fetchUsage();

    expect(usage.status).toBe("available");
    expect(usage.windows.map((window) => window.id)).toEqual([
      "five_hour",
      "weekly",
      "weekly_model_fable",
    ]);
    expect(console.warn).toHaveBeenCalled();
  });

  it("warns when a successful response describes no windows at all", async () => {
    const { provider } = claudeProvider({ limits: [] });

    const usage = await provider.fetchUsage();

    expect(usage.windows).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(
      "Claude usage response parsed but produced no windows",
    );
  });
});
/**
 * The reconciliation matrix.
 *
 * Four review rounds on PR #2303 each found a different hole in how the two
 * representations of one scoped limit get combined, because each fix was tested against
 * the case that was reported rather than the space of cases. This walks the space:
 * every combination of which representation carries the limit, whether the `limits[]`
 * entry supplies values, and whether the two descriptions denote the same limit at all.
 */

describe("Claude usage source scoped limit reconciliation", () => {
  let claudeHome: string;

  beforeEach(() => {
    claudeHome = mkdtempSync(join(tmpdir(), "paseo-claude-matrix-"));
  });

  afterEach(() => {
    rmSync(claudeHome, { recursive: true, force: true });
  });

  const RESETS = "2026-06-04T00:00:00Z";

  function scoped(scope: unknown, percent: number | null = 30, resetsAt: string | null = RESETS) {
    return { kind: "weekly_scoped", percent, resets_at: resetsAt, scope };
  }

  const model = (name: string | null, id: string | null = null) => ({
    model: { id, display_name: name },
    surface: null,
  });
  const surface = (name: string | null, id: string | null = null) => ({
    model: null,
    surface: { id, display_name: name },
  });

  async function windowsFor(body: Record<string, unknown>) {
    writeClaudeCredentials(claudeHome, "at_valid");
    process.env["CLAUDE_CONFIG_DIR"] = claudeHome;
    const usage = await fetchUsage(
      credentialInput(claudeHome),
      mockFetch(new Map([["https://api.anthropic.com/api/oauth/usage", () => jsonResponse(body)]])),
    );
    return usage.windows;
  }

  it("which representation carries the limit: legacy only", async () => {
    const windows = await windowsFor({
      seven_day_omelette: { utilization: 12, resets_at: RESETS },
    });
    expect(windows).toEqual([
      expect.objectContaining({
        id: "weekly_model_omelette",
        label: "Weekly · Omelette",
        usedPct: 12,
      }),
    ]);
  });

  it("which representation carries the limit: limits[] only", async () => {
    const windows = await windowsFor({ limits: [scoped(model("Fable"), 2)] });
    expect(windows).toEqual([
      expect.objectContaining({
        id: "weekly_model_fable",
        label: "Weekly · Fable",
        usedPct: 2,
      }),
    ]);
  });

  it("which representation carries the limit: both, same limit — one bar, scoped identity", async () => {
    const windows = await windowsFor({
      seven_day_omelette: { utilization: 12, resets_at: RESETS },
      limits: [scoped(model("Omelette"), 30)],
    });
    expect(windows).toEqual([
      expect.objectContaining({ id: "weekly_model_omelette", usedPct: 30 }),
    ]);
  });

  it("which representation carries the limit: both, different limits — two bars", async () => {
    const windows = await windowsFor({
      seven_day_opus: { utilization: 8, resets_at: RESETS },
      limits: [scoped(model("Fable"), 2)],
    });
    expect(windows.map((w) => w.id)).toEqual(["weekly_model_opus", "weekly_model_fable"]);
  });

  it("which representation carries the limit: neither", async () => {
    const windows = await windowsFor({ seven_day: { utilization: 23, resets_at: RESETS } });
    expect(windows.map((w) => w.id)).toEqual(["weekly"]);
  });

  const legacy = { seven_day_omelette: { utilization: 12, resets_at: RESETS } };

  it("value fallback when the scoped entry is sparse: scoped values win when present", async () => {
    const windows = await windowsFor({
      ...legacy,
      limits: [scoped(model("Omelette"), 30, "2026-06-09T00:00:00Z")],
    });
    expect(windows[0]).toMatchObject({ usedPct: 30, resetsAt: "2026-06-09T00:00:00Z" });
  });

  it("value fallback when the scoped entry is sparse: percentage falls back per field", async () => {
    const windows = await windowsFor({
      ...legacy,
      limits: [scoped(model("Omelette"), null, "2026-06-09T00:00:00Z")],
    });
    expect(windows[0]).toMatchObject({ usedPct: 12, resetsAt: "2026-06-09T00:00:00Z" });
  });

  it("value fallback when the scoped entry is sparse: reset time falls back per field", async () => {
    const windows = await windowsFor({
      ...legacy,
      limits: [scoped(model("Omelette"), 30, null)],
    });
    expect(windows[0]).toMatchObject({ usedPct: 30, resetsAt: RESETS });
  });

  it("value fallback when the scoped entry is sparse: both fall back when the scoped entry only names the limit", async () => {
    const windows = await windowsFor({
      ...legacy,
      limits: [scoped(model("Omelette"), null, null)],
    });
    expect(windows[0]).toMatchObject({ usedPct: 12, resetsAt: RESETS });
  });

  it("value fallback when the scoped entry is sparse: stays empty when neither side has a value", async () => {
    const windows = await windowsFor({ limits: [scoped(model("Fable"), null, null)] });
    expect(windows[0]).toMatchObject({ id: "weekly_model_fable", usedPct: null });
  });

  it("identity: a surface never matches a legacy model window of the same name", async () => {
    const windows = await windowsFor({
      seven_day_omelette: { utilization: 12, resets_at: RESETS },
      limits: [scoped(surface("Omelette"), 30)],
    });
    expect(windows.map((w) => w.id)).toEqual(["weekly_model_omelette", "weekly_surface_omelette"]);
    expect(windows[0]).toMatchObject({ usedPct: 12 });
    expect(windows[1]).toMatchObject({ usedPct: 30 });
  });

  it("identity: a model and a surface of the same name stay apart", async () => {
    const windows = await windowsFor({
      limits: [scoped(model("Code"), 4), scoped(surface("Code"), 9)],
    });
    expect(windows.map((w) => w.id)).toEqual(["weekly_model_code", "weekly_surface_code"]);
  });

  it("identity: ids decide when both sides have one", async () => {
    const windows = await windowsFor({
      limits: [
        scoped(model("Fable-Pro", "fable-pro"), 4),
        scoped(model("Fable_Pro", "fable_pro"), 9),
      ],
    });
    expect(windows.map((w) => w.id)).toEqual(["weekly_model_fable-pro", "weekly_model_fable_pro"]);
  });

  it("identity: names decide when ids are absent, so indistinguishable entries merge", async () => {
    const windows = await windowsFor({
      limits: [scoped(model("Fable Pro"), 4), scoped(model("Fable-Pro"), 9)],
    });
    expect(windows).toEqual([
      expect.objectContaining({ id: "weekly_model_fable_pro", usedPct: 9 }),
    ]);
  });

  it("identity: a renamed scope keeps its id when the API supplies one", async () => {
    const before = await windowsFor({ limits: [scoped(model("Fable", "fable"), 2)] });
    const after = await windowsFor({ limits: [scoped(model("Fable 5", "fable"), 2)] });
    expect(before[0]?.id).toBe("weekly_model_fable");
    expect(after[0]?.id).toBe("weekly_model_fable");
    expect(after[0]?.label).toBe("Weekly · Fable 5");
  });

  it("identity: a limit keeps one id whichever representation carries it", async () => {
    const viaLegacy = await windowsFor({
      seven_day_omelette: { utilization: 12, resets_at: RESETS },
    });
    const viaLimits = await windowsFor({ limits: [scoped(model("Omelette"), 12)] });
    expect(viaLegacy[0]?.id).toBe(viaLimits[0]?.id);
  });

  it("ordering and unscoped windows: puts session and weekly ahead of the scoped bars", async () => {
    const windows = await windowsFor({
      five_hour: { utilization: 6, resets_at: RESETS },
      seven_day: { utilization: 23, resets_at: RESETS },
      seven_day_opus: { utilization: 8, resets_at: RESETS },
      limits: [
        { kind: "session", percent: 6, resets_at: RESETS, scope: null },
        { kind: "weekly_all", percent: 23, resets_at: RESETS, scope: null },
        scoped(model("Fable"), 2),
      ],
    });
    expect(windows.map((w) => w.id)).toEqual([
      "five_hour",
      "weekly",
      "weekly_model_opus",
      "weekly_model_fable",
    ]);
  });
});

it("discovery uses the credential token profile instead of stale Claude config", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const directory = await mkdtemp(join(tmpdir(), "claude-identity-"));
  try {
    await writeFile(
      join(directory, ".claude.json"),
      JSON.stringify({
        oauthAccount: {
          accountUuid: "account-uuid",
          organizationUuid: "org-uuid",
          emailAddress: "test@example.com",
        },
      }),
    );
    writeClaudeCredentials(directory, "fixture-local-account");
    expect(
      await accountFor(
        credentialInput(directory),
        async () =>
          jsonResponse({
            account: { uuid: "token-account", email: "token@example.test" },
            organization: { uuid: "token-org" },
          }),
        Date.now,
        { home: directory, claudeHome: directory },
      ),
    ).toEqual({
      key: "token-account.token-org",
      label: "token@example.test",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("Claude credentials without account metadata use a cached OAuth profile identity", async () => {
  let calls = 0;
  const fetchProfile: typeof fetch = async () => {
    calls++;
    return new Response(
      JSON.stringify({
        account: { uuid: "account-uuid", email: "test@example.com" },
        organization: { uuid: "org-uuid" },
      }),
      { status: 200 },
    );
  };
  const lookup = tokenLookup("fixture-claude-token");
  expect(
    await accountFor(credentialInput(lookup.claudeHome), fetchProfile, Date.now, lookup),
  ).toEqual({
    key: "account-uuid.org-uuid",
    label: "test@example.com",
  });
  expect(
    await accountFor(credentialInput(lookup.claudeHome), fetchProfile, Date.now, lookup),
  ).toEqual({
    key: "account-uuid.org-uuid",
    label: "test@example.com",
  });
  expect(calls).toBe(1);
});

it("identifies the same credential route that fetch uses when oauthAccount is absent", async () => {
  const directory = mkdtempSync(join(tmpdir(), "claude-credential-identity-"));
  try {
    writeClaudeCredentials(directory, "fixture-credential-token");
    writeFileSync(join(directory, ".claude.json"), JSON.stringify({}));
    let usageRequested = false;
    await fetchUsage(
      credentialInput(directory),
      async () => {
        usageRequested = true;
        return new Response(null, { status: 401 });
      },
      { claudeHome: directory },
    );
    expect(usageRequested).toBe(true);
    let profileRequested = false;
    const account = await accountFor(
      credentialInput(directory),
      async () => {
        profileRequested = true;
        return jsonResponse({
          account: { uuid: "account-uuid", email: "owner@example.test" },
          organization: { uuid: "org-uuid" },
        });
      },
      Date.now,
      { claudeHome: directory, home: directory },
    );
    expect(profileRequested).toBe(true);
    expect(account).toEqual({ key: "account-uuid.org-uuid", label: "owner@example.test" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("expires cached token profiles after 24 hours", async () => {
  let now = 0;
  let calls = 0;
  const fetchProfile: typeof fetch = async () => {
    calls++;
    return jsonResponse({ account: { uuid: "account-uuid" }, organization: { uuid: "org-uuid" } });
  };
  const lookup = tokenLookup("ttl-fixture-token");
  const input = credentialInput(lookup.claudeHome);
  await accountFor(input, fetchProfile, () => now, lookup);
  now = 5 * 60_000;
  await accountFor(input, fetchProfile, () => now, lookup);
  now = 24 * 60 * 60_000 - 1;
  await accountFor(input, fetchProfile, () => now, lookup);
  expect(calls).toBe(1);
  now = 24 * 60 * 60_000;
  await accountFor(input, fetchProfile, () => now, lookup);
  expect(calls).toBe(2);
});

it("discovery and fetch share the explicit macOS keychain route", async () => {
  const directory = mkdtempSync(join(tmpdir(), "claude-keychain-identity-"));
  try {
    const lookup = {
      platform: "darwin" as const,
      env: { USER: "fixture", CLAUDE_CONFIG_DIR: directory },
      claudeHome: directory,
      home: directory,
      readKeychainCredentials: async () => ({
        claudeAiOauth: { accessToken: "keychain-fixture-token" },
      }),
    };
    let usageRequested = false;
    await fetchUsage(
      {
        route: {
          store: "keychain",
          account: "fixture",
          service: `Claude Code-credentials-${hashAccountKey(directory).slice(0, 8)}`,
        },
      },
      async () => {
        usageRequested = true;
        return new Response(null, { status: 401 });
      },
      lookup,
    );
    expect(usageRequested).toBe(true);
    const account = await accountFor(
      {
        route: {
          store: "keychain",
          account: "fixture",
          service: `Claude Code-credentials-${hashAccountKey(directory).slice(0, 8)}`,
        },
      },
      async () =>
        jsonResponse({
          account: { uuid: "keychain-account" },
          organization: { uuid: "keychain-org" },
        }),
      Date.now,
      lookup,
    );
    expect(account).toEqual({ key: "keychain-account.keychain-org" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// The daemon deletes this item when it removes a Claude instance, and its hook tests expect the
// same name: change both together.
it("reads the Keychain item named after the composed form of the config directory", async () => {
  const accounts = await discover(
    { kind: "global" },
    {
      platform: "darwin",
      env: { USER: "fixture", CLAUDE_CONFIG_DIR: "/Users/Jose\u0301/.paseo/providers/claude-work" },
      home: "/nonexistent-paseo-test-home",
      readKeychainCredentials: async () => ({ claudeAiOauth: { accessToken: "composed-path" } }),
    },
    async () => jsonResponse({ account: { uuid: "a" }, organization: { uuid: "o" } }),
  );

  expect(accounts.map((account) => account.input.route)).toEqual([
    { store: "keychain", service: "Claude Code-credentials-4f13ce40", account: "fixture" },
  ]);
});

it("discovery and fetch share the explicit Claude credential route", async () => {
  const directory = mkdtempSync(join(tmpdir(), "claude-home-identity-"));
  try {
    writeClaudeCredentials(directory, "home-fixture-token");
    const lookup = { claudeHome: directory, home: directory };
    let usageRequested = false;
    await fetchUsage(
      credentialInput(directory),
      async () => {
        usageRequested = true;
        return new Response(null, { status: 401 });
      },
      lookup,
    );
    expect(usageRequested).toBe(true);
    const identity = await accountFor(
      credentialInput(directory),
      async () =>
        jsonResponse({
          account: { uuid: "home-account" },
          organization: { uuid: "home-org" },
        }),
      Date.now,
      lookup,
    );
    expect(identity).toEqual({ key: "home-account.home-org" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("bounds cached profiles across many token rotations", async () => {
  let calls = 0;
  const fetchProfile: typeof fetch = async () => {
    calls++;
    return jsonResponse({ account: { uuid: "account" }, organization: { uuid: "org" } });
  };
  for (let index = 0; index < 129; index++) {
    const lookup = tokenLookup(`rotation-fixture-${index}`);
    await accountFor(credentialInput(lookup.claudeHome), fetchProfile, Date.now, lookup);
  }
  const lookup = tokenLookup("rotation-fixture-0");
  await accountFor(credentialInput(lookup.claudeHome), fetchProfile, Date.now, lookup);
  expect(calls).toBe(130);
});

it("discovery input requires a route and rejects raw credentials", () => {
  expect(inputSchema.safeParse({ accessToken: "unused" }).success).toBe(false);
  expect(inputSchema.safeParse({ configDir: "/unused" }).success).toBe(false);
  expect(() => inputSchema.parse({})).toThrow();
});

const tokenDirectories: string[] = [];
afterEach(() => {
  for (const directory of tokenDirectories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
function tokenLookup(accessToken: string) {
  const directory = mkdtempSync(join(tmpdir(), "claude-profile-token-"));
  tokenDirectories.push(directory);
  writeClaudeCredentials(directory, accessToken);
  return { claudeHome: directory, home: directory, env: {} };
}

it("discovers a Pi OAuth login independently of the CLI login", async () => {
  const { mkdir, mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const directory = await mkdtemp(join(tmpdir(), "usage-pi-discovery-"));
  try {
    await mkdir(join(directory, ".pi", "agent"), { recursive: true });
    await writeFile(
      join(directory, ".pi", "agent", "auth.json"),
      JSON.stringify({
        anthropic: { type: "oauth", access: "fixture-pi", accountId: "pi-account" },
      }),
    );
    const inputs = await discover(
      { kind: "global" },
      { home: directory, env: {}, platform: "linux" },
    );
    expect(inputs.map((account) => account.input)).toContainEqual({
      route: { store: "pi", path: join(directory, ".pi", "agent", "auth.json") },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("keeps an expired Keychain login without calling the network and prefers Keychain over the fallback file", async () => {
  const directory = mkdtempSync(join(tmpdir(), "claude-expired-"));
  try {
    writeClaudeCredentials(directory, "stale-file");
    const lookup = {
      home: directory,
      claudeHome: directory,
      env: { USER: "fixture" },
      platform: "darwin" as const,
      now: () => 10_800_000,
      readKeychainCredentials: async () => ({
        claudeAiOauth: { accessToken: "expired-keychain", expiresAt: 0 },
      }),
    };
    let calls = 0;
    const network: typeof fetch = async () => {
      calls++;
      throw new Error("must not call network");
    };
    const accounts = await discover({ kind: "global" }, lookup, network);
    expect(accounts).toEqual([
      {
        key: expect.stringMatching(/^[a-f0-9]{64}$/),
        harness: "Claude",
        provider: "claude",
        input: {
          route: { store: "keychain", service: "Claude Code-credentials", account: "fixture" },
        },
      },
    ]);
    expect(await fetchUsage(accounts[0]!.input as UsageInput, network, lookup)).toEqual({
      status: "unavailable",
      problem: { kind: "expired", expiresAt: "1970-01-01T00:00:00.000Z", refreshedBy: "claude" },
    });
    expect(calls).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

async function accountFor(
  input: UsageInput,
  fetchApi: typeof fetch,
  now: () => number,
  lookup: Parameters<typeof discover>[1] = {},
) {
  const accounts = await discover({ kind: "global" }, { env: {}, ...lookup, now }, fetchApi);
  const account = accounts.find((candidate) =>
    isDeepStrictEqual(inputSchema.parse(candidate.input).route, input.route),
  );
  if (!account) throw new Error("Expected discovered login");
  return { key: account.key, ...(account.label ? { label: account.label } : {}) };
}
it.each([401, 403])("fetch reports rejected usage HTTP %i", async (status) => {
  const lookup = tokenLookup(`usage-rejection-${status}`);
  expect(
    await fetchUsage(
      credentialInput(lookup.claudeHome),
      async () => new Response(null, { status }),
      lookup,
    ),
  ).toEqual({
    status: "unavailable",
    problem: { kind: "rejected", status, refreshedBy: "claude" },
  });
});

it.each([401, 403])("a rejected profile HTTP %i keeps a locator-keyed account", async (status) => {
  const lookup = tokenLookup(`profile-rejection-${status}`);
  const api: typeof fetch = async () => new Response(null, { status });
  const accounts = await discover({ kind: "global" }, lookup, api);
  expect(accounts).toEqual([
    {
      key: expect.stringMatching(/^[a-f0-9]{64}$/),
      harness: "Claude",
      provider: "claude",
      input: credentialInput(lookup.claudeHome),
    },
  ]);
  let fetches = 0;
  expect(
    await fetchUsage(
      credentialInput(lookup.claudeHome),
      async () => {
        fetches++;
        throw new Error("profile already rejected");
      },
      lookup,
    ),
  ).toEqual({
    status: "unavailable",
    problem: { kind: "rejected", status, refreshedBy: "claude" },
  });
  expect(fetches).toBe(0);
});

it.each([
  { failure: "HTTP 500", networkError: false, error: "Claude usage API returned 500" },
  { failure: "a network error", networkError: true, error: "Network unavailable" },
])(
  "keeps a locator-keyed login when the profile fails with $failure",
  async ({ networkError, error }) => {
    const lookup = tokenLookup(`profile-failure-${networkError}`);
    const input = credentialInput(lookup.claudeHome);
    const api: typeof fetch = async () => {
      if (networkError) throw new Error(error);
      return new Response(null, { status: 500 });
    };
    const accounts = await discover({ kind: "global" }, lookup, api);
    expect(accounts).toEqual([
      {
        key: hashAccountKey(JSON.stringify(input.route)),
        harness: "Claude",
        provider: "claude",
        input,
      },
    ]);
    await expect(fetchUsage(accounts[0]!.input as UsageInput, api, lookup)).rejects.toThrow(error);
  },
);

describe("a rate-limited Claude login", () => {
  const MINUTE = 60_000;
  const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
  const PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
  const PROFILE = {
    account: { uuid: "limited-account", email: "limited@example.test" },
    organization: { uuid: "org" },
  };

  function rateLimited(retryAfter?: string): Response {
    return jsonResponse(
      { error: { type: "rate_limit_error", message: "Rate limited. Please try again later." } },
      429,
      retryAfter === undefined ? {} : { "Retry-After": retryAfter },
    );
  }

  /** A login and a fake Claude API whose answers the test sets per endpoint. */
  function rateLimitedLogin(token: string, random: () => number = () => 0) {
    let now = Date.parse("2026-10-04T21:00:00Z");
    const lookup = { ...tokenLookup(token), now: () => now, random };
    const calls: string[] = [];
    const answers = {
      usage: () => jsonResponse(makeClaudeResponse()),
      profile: () => jsonResponse(PROFILE),
    };
    const api: typeof fetch = async (url) => {
      calls.push(String(url));
      return String(url) === USAGE_URL ? answers.usage() : answers.profile();
    };
    return {
      lookup,
      input: credentialInput(lookup.claudeHome),
      api,
      calls,
      answers,
      now: () => now,
      advance: (ms: number) => {
        now += ms;
      },
      rateLimitedReport: (waitMs: number): UsageReport => ({
        status: "error",
        error: "Rate limited by Claude.",
        retryAt: new Date(now + waitMs).toISOString(),
      }),
    };
  }

  it.each([
    { header: "0", case: "zero" },
    { header: undefined, case: "missing" },
    { header: "soon", case: "invalid" },
    { header: "-30", case: "negative" },
    { header: "Sun, 04 Oct 2026 20:00:00 GMT", case: "a past date" },
  ])("waits at least five minutes when Retry-After is $case", async ({ header }) => {
    const login = rateLimitedLogin(`retry-after-${String(header)}`);
    login.answers.usage = () => rateLimited(header);

    const expected = login.rateLimitedReport(5 * MINUTE);
    expect(await fetchUsage(login.input, login.api, login.lookup)).toEqual(expected);
    expect(login.calls).toEqual([USAGE_URL]);

    login.advance(5 * MINUTE - 1);
    expect(await fetchUsage(login.input, login.api, login.lookup)).toEqual(expected);
    expect(login.calls).toEqual([USAGE_URL]);

    login.advance(1);
    login.answers.usage = () => jsonResponse(makeClaudeResponse());
    expect((await fetchUsage(login.input, login.api, login.lookup)).status).toBe("available");
    expect(login.calls).toEqual([USAGE_URL, USAGE_URL]);
  });

  it("honors a Retry-After longer than the floor, up to one hour", async () => {
    const login = rateLimitedLogin("retry-after-long");
    login.answers.usage = () => rateLimited("3233");
    expect(await fetchUsage(login.input, login.api, login.lookup)).toEqual(
      login.rateLimitedReport(3_233_000),
    );
    login.advance(3_233_000 - 1);
    await fetchUsage(login.input, login.api, login.lookup);
    expect(login.calls).toEqual([USAGE_URL]);

    login.advance(1);
    login.answers.usage = () => rateLimited("86400");
    expect(await fetchUsage(login.input, login.api, login.lookup)).toEqual(
      login.rateLimitedReport(60 * MINUTE),
    );
  });

  it("waits longer after each 429 in a row, and decays strikes gradually on success", async () => {
    const login = rateLimitedLogin("retry-after-escalating");
    login.answers.usage = () => rateLimited("0");
    for (const minutes of [5, 15, 30, 60, 60]) {
      expect(await fetchUsage(login.input, login.api, login.lookup)).toEqual(
        login.rateLimitedReport(minutes * MINUTE),
      );
      login.advance(minutes * MINUTE);
    }
    expect(login.calls).toEqual(Array(5).fill(USAGE_URL));

    // One success decays strikes from 4 -> 3, so an immediate 429 stays at 60m (strike 4), not 5m.
    login.answers.usage = () => jsonResponse(makeClaudeResponse());
    expect((await fetchUsage(login.input, login.api, login.lookup)).status).toBe("available");
    login.answers.usage = () => rateLimited("0");
    expect(await fetchUsage(login.input, login.api, login.lookup)).toEqual(
      login.rateLimitedReport(60 * MINUTE),
    );
    login.advance(60 * MINUTE);

    // Four consecutive successes decay strikes all the way back to 0 (next 429 starts at 5m).
    login.answers.usage = () => jsonResponse(makeClaudeResponse());
    for (let i = 0; i < 4; i++) {
      expect((await fetchUsage(login.input, login.api, login.lookup)).status).toBe("available");
    }
    login.answers.usage = () => rateLimited("0");
    expect(await fetchUsage(login.input, login.api, login.lookup)).toEqual(
      login.rateLimitedReport(5 * MINUTE),
    );
  });

  it("adds deterministic positive jitter to 429 retry waits without exceeding the 60m cap", async () => {
    const login = rateLimitedLogin("retry-after-jitter", () => 0.5);
    login.answers.usage = () => rateLimited("0");
    // 5m base + 0.5 * min(5m * 0.2, 2m) = 5m + 30s
    expect(await fetchUsage(login.input, login.api, login.lookup)).toEqual(
      login.rateLimitedReport(5 * MINUTE + 30_000),
    );
    login.advance(5 * MINUTE + 30_000);
    // 15m base + 0.5 * min(15m * 0.2, 2m) = 15m + 60s
    expect(await fetchUsage(login.input, login.api, login.lookup)).toEqual(
      login.rateLimitedReport(15 * MINUTE + 60_000),
    );
    login.advance(15 * MINUTE + 60_000);
    // 30m base + 0.5 * 2m = 30m + 60s
    expect(await fetchUsage(login.input, login.api, login.lookup)).toEqual(
      login.rateLimitedReport(30 * MINUTE + 60_000),
    );
    login.advance(30 * MINUTE + 60_000);
    // 60m base stays capped at 60m
    expect(await fetchUsage(login.input, login.api, login.lookup)).toEqual(
      login.rateLimitedReport(60 * MINUTE),
    );
  });

  it("keeps waiting after Claude Code refreshes the token, without calling the profile or usage API", async () => {
    const login = rateLimitedLogin("retry-after-before-rotation");
    const [account] = await discover({ kind: "global" }, login.lookup, login.api);
    expect(account?.key).toBe("limited-account.org");
    login.answers.usage = () => rateLimited("0");
    expect((await fetchUsage(account!.input as UsageInput, login.api, login.lookup)).status).toBe(
      "error",
    );
    expect(login.calls).toEqual([PROFILE_URL, USAGE_URL]);

    writeClaudeCredentials(login.lookup.claudeHome, "retry-after-after-rotation");
    login.advance(MINUTE);
    expect(await fetchUsage(account!.input as UsageInput, login.api, login.lookup)).toEqual(
      login.rateLimitedReport(4 * MINUTE),
    );
    // Discovery keeps the account it knew instead of asking the profile API who the token is.
    expect(await discover({ kind: "global" }, login.lookup, login.api)).toEqual([account]);
    expect(login.calls).toEqual([PROFILE_URL, USAGE_URL]);
  });

  it("waits after the profile API answers 429, and stops calling either API until then", async () => {
    const login = rateLimitedLogin("retry-after-profile");
    login.answers.profile = () => rateLimited("0");
    const [account] = await discover({ kind: "global" }, login.lookup, login.api);
    expect(login.calls).toEqual([PROFILE_URL]);

    login.advance(MINUTE);
    expect(await fetchUsage(account!.input as UsageInput, login.api, login.lookup)).toEqual(
      login.rateLimitedReport(4 * MINUTE),
    );
    await discover({ kind: "global" }, login.lookup, login.api);
    expect(login.calls).toEqual([PROFILE_URL]);

    login.advance(4 * MINUTE);
    login.answers.profile = () => jsonResponse(PROFILE);
    const [known] = await discover({ kind: "global" }, login.lookup, login.api);
    expect(known?.key).toBe("limited-account.org");
    expect((await fetchUsage(known!.input as UsageInput, login.api, login.lookup)).status).toBe(
      "available",
    );
  });

  it("answers 429 from the profile check before usage with the same wait", async () => {
    const login = rateLimitedLogin("retry-after-verify");
    const [account] = await discover({ kind: "global" }, login.lookup, login.api);
    // The cached profile expires after 24h, so fetching verifies the login again.
    login.advance(24 * 60 * MINUTE);
    login.answers.profile = () => rateLimited("0");
    expect(await fetchUsage(account!.input as UsageInput, login.api, login.lookup)).toEqual(
      login.rateLimitedReport(5 * MINUTE),
    );
    expect(login.calls).toEqual([PROFILE_URL, PROFILE_URL]);
  });
});

it("re-reads a refreshed login at the original locator", async () => {
  const lookup = tokenLookup("expiring-token");
  writeFileSync(
    join(lookup.claudeHome, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "expiring-token", expiresAt: 0 } }),
  );
  const [account] = await discover({ kind: "global" }, lookup, async () => {
    throw new Error("expired token must not fetch");
  });
  expect(await fetchUsage(account!.input as UsageInput, fetch, lookup)).toEqual({
    status: "unavailable",
    problem: { kind: "expired", expiresAt: "1970-01-01T00:00:00.000Z", refreshedBy: "claude" },
  });
  writeClaudeCredentials(lookup.claudeHome, "rotated-token");
  const report = await fetchUsage(
    account!.input as UsageInput,
    async (_url, init) => {
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer rotated-token");
      return jsonResponse(makeClaudeResponse());
    },
    lookup,
  );
  expect(report.status).toBe("available");
});

it("session discovery reads only its Claude home and excludes foreign sessions", async () => {
  const home = mkdtempSync(join(tmpdir(), "claude-session-scope-"));
  try {
    writeClaudeCredentials(home, "scoped-unique-token");
    const scope = {
      kind: "session" as const,
      provider: "claude",
      env: { HOME: home, CLAUDE_CONFIG_DIR: home },
    };
    const calls: string[] = [];
    const api: typeof fetch = async (url) => {
      calls.push(String(url));
      return jsonResponse({
        account: { uuid: "session-account", email: "session@example.test" },
        organization: { uuid: "org" },
      });
    };
    const lookup = { platform: "linux" as const, home: "/unused-default-home", env: {} };
    const accounts = await discover(scope, lookup, api);
    expect(accounts).toEqual([
      {
        key: "session-account.org",
        label: "session@example.test",
        harness: "Claude",
        provider: "claude",
        input: { ...credentialInput(home), accountKey: "session-account.org" },
      },
    ]);
    await discover(scope, lookup, api);
    expect(calls).toEqual(["https://api.anthropic.com/api/oauth/profile"]);
    for (const env of [
      { CLAUDE_CODE_USE_BEDROCK: "1" },
      { CLAUDE_CODE_USE_VERTEX: "1" },
      { ANTHROPIC_BASE_URL: "https://other.test" },
    ]) {
      expect(await discover({ ...scope, env: { ...scope.env, ...env } }, lookup, api)).toEqual([]);
    }
    expect(await discover({ ...scope, provider: "codex" }, lookup, api)).toEqual([]);
    expect(
      await discover(
        { ...scope, env: { ...scope.env, CLAUDE_CONFIG_DIR: join(home, "missing") } },
        lookup,
        api,
      ),
    ).toEqual([]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("session Keychain input retains the selected config-directory locator through fetch", async () => {
  const reads: string[] = [];
  const scope = {
    kind: "session" as const,
    provider: "claude",
    env: { HOME: "/fixture", USER: "fixture-user", CLAUDE_CONFIG_DIR: "/fixture/work" },
  };
  const service = `Claude Code-credentials-${hashAccountKey(scope.env.CLAUDE_CONFIG_DIR).slice(0, 8)}`;
  const lookup = {
    platform: "darwin" as const,
    readKeychainCredentials: async (selected: string, account: string) => {
      reads.push(`${selected}:${account}`);
      return { claudeAiOauth: { accessToken: "scoped-keychain-fixture" } };
    },
  };
  const accounts = await discover(scope, lookup, async () =>
    jsonResponse({ account: { uuid: "keychain-scoped" }, organization: { uuid: "org" } }),
  );
  expect(accounts).toHaveLength(1);
  const input = inputSchema.parse(accounts[0]?.input);
  expect(input.route).toEqual({ store: "keychain", service, account: "fixture-user" });
  await fetchUsage(input, async () => jsonResponse(makeClaudeResponse()), {
    ...lookup,
    env: { CLAUDE_CONFIG_DIR: "/somewhere-else" },
  });
  expect(reads).toEqual(Array(3).fill(`${service}:fixture-user`));
});

it("CLAUDE_SECURESTORAGE_CONFIG_DIR overrides CLAUDE_CONFIG_DIR for macOS Keychain lookup", async () => {
  const secureDir = "/fixture/secure-storage";
  const expectedService = `Claude Code-credentials-${hashAccountKey(secureDir).slice(0, 8)}`;
  const seenServices: string[] = [];
  const lookup = {
    platform: "darwin" as const,
    readKeychainCredentials: async (service: string) => {
      seenServices.push(service);
      if (service === expectedService) {
        return { claudeAiOauth: { accessToken: "secure-storage-token" } };
      }
      if (service === "Claude Code-credentials") {
        return { claudeAiOauth: { accessToken: "plain-keychain-token" } };
      }
      return null;
    },
  };
  const profileApi: typeof fetch = async (_url, init) => {
    const auth = new Headers(init?.headers).get("Authorization");
    const uuid = auth === "Bearer secure-storage-token" ? "secure-acct" : "plain-acct";
    return jsonResponse({ account: { uuid }, organization: { uuid: "org" } });
  };

  // Non-empty CLAUDE_SECURESTORAGE_CONFIG_DIR takes precedence over CLAUDE_CONFIG_DIR.
  const overridden = await discover(
    {
      kind: "session",
      provider: "claude",
      env: {
        HOME: "/fixture",
        USER: "fixture-user",
        CLAUDE_CONFIG_DIR: "/fixture/other-config",
        CLAUDE_SECURESTORAGE_CONFIG_DIR: secureDir,
      },
    },
    lookup,
    profileApi,
  );
  expect(overridden).toHaveLength(1);
  expect(overridden[0]?.key).toBe("secure-acct.org");
  expect(inputSchema.parse(overridden[0]?.input).route).toEqual({
    store: "keychain",
    service: expectedService,
    account: "fixture-user",
  });

  // Empty CLAUDE_SECURESTORAGE_CONFIG_DIR forces the plain Keychain service name.
  const plain = await discover(
    {
      kind: "session",
      provider: "claude",
      env: {
        HOME: "/fixture",
        USER: "fixture-user",
        CLAUDE_CONFIG_DIR: "/fixture/other-config",
        CLAUDE_SECURESTORAGE_CONFIG_DIR: "",
      },
    },
    lookup,
    profileApi,
  );
  expect(plain).toHaveLength(1);
  expect(plain[0]?.key).toBe("plain-acct.org");
  expect(inputSchema.parse(plain[0]?.input).route).toEqual({
    store: "keychain",
    service: "Claude Code-credentials",
    account: "fixture-user",
  });
  expect(seenServices).toContain(expectedService);
  expect(seenServices).toContain("Claude Code-credentials");
});

it("suppresses local Claude credentials for env-token overrides and wrapper commands while keeping custom CLAUDE_CONFIG_DIR profiles", async () => {
  const home = mkdtempSync(join(tmpdir(), "claude-wrapper-guard-"));
  const defaultDir = join(home, ".claude");
  const customDir = join(home, "work-profile");
  try {
    mkdirSync(defaultDir, { recursive: true });
    mkdirSync(customDir, { recursive: true });
    writeClaudeCredentials(defaultDir, "default-disk-token");
    writeClaudeCredentials(customDir, "work-profile-token");
    const lookup = { platform: "linux" as const, home, env: { HOME: home } };
    const api: typeof fetch = async (_url, init) => {
      const auth = new Headers(init?.headers).get("Authorization");
      const id = auth?.includes("work-profile") ? "work-account" : "default-account";
      return jsonResponse({
        account: { uuid: id, email: `${id}@example.test` },
        organization: { uuid: "org" },
      });
    };

    // Baseline: default binary and custom CLAUDE_CONFIG_DIR profile both work.
    expect(
      await discover(
        {
          kind: "session",
          provider: "claude",
          env: { HOME: home, CLAUDE_CONFIG_DIR: customDir },
          launch: {
            command: "/opt/claude-nightly/claude",
            args: [],
            env: { HOME: home, CLAUDE_CONFIG_DIR: customDir },
          },
        },
        lookup,
        api,
      ),
    ).toEqual([
      expect.objectContaining({
        key: "work-account.org",
        label: "work-account@example.test",
      }),
    ]);

    // Session scope suppresses disk fallback for env tokens, foreign endpoints, and wrapper commands,
    // including when those overrides arrive via scope.launch.env while scope.env is sanitized.
    for (const override of [
      { env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-setup" } },
      { env: { ANTHROPIC_API_KEY: "sk-ant-api03-key" } },
      { env: { ANTHROPIC_AUTH_TOKEN: "bearer-proxy-token" } },
      { env: { ANTHROPIC_BASE_URL: "https://llm-proxy.example" } },
      { env: { CLAUDE_CODE_USE_BEDROCK: "1" } },
      { env: { CLAUDE_CODE_USE_VERTEX: "true" } },
      { env: { CLAUDE_CODE_USE_FOUNDRY: "yes" } },
      {
        launch: {
          command: "claude",
          args: [],
          env: {
            HOME: home,
            CLAUDE_CONFIG_DIR: customDir,
            ANTHROPIC_BASE_URL: "https://llm-proxy.example",
          },
        },
      },
      {
        launch: {
          command: "claude",
          args: [],
          env: {
            HOME: home,
            CLAUDE_CONFIG_DIR: customDir,
            CLAUDE_CODE_USE_BEDROCK: "1",
          },
        },
      },
      {
        launch: {
          command: "claude",
          args: [],
          env: {
            HOME: home,
            CLAUDE_CONFIG_DIR: customDir,
            ANTHROPIC_API_KEY: "sk-ant-api03-key",
          },
        },
      },
      {
        launch: {
          command: "/opt/homebrew/bin/teamcodex",
          args: ["run", "--"],
          env: { HOME: home },
        },
      },
      {
        launch: {
          command: "/usr/local/bin/claude-proxy-wrapper",
          args: [],
          env: { HOME: home, CLAUDE_CONFIG_DIR: customDir },
        },
      },
    ]) {
      const env = { HOME: home, ...override.env };
      expect(
        await discover(
          {
            kind: "session",
            provider: "claude",
            env,
            ...(override.launch ? { launch: override.launch } : {}),
          },
          lookup,
          api,
        ),
      ).toEqual([]);
    }

    // First-party Anthropic base URL (with optional trailing slash) keeps local usage auth.
    for (const baseUrl of ["https://api.anthropic.com", "https://api.anthropic.com/"]) {
      expect(
        await discover(
          {
            kind: "session",
            provider: "claude",
            env: { HOME: home, CLAUDE_CONFIG_DIR: customDir },
            launch: {
              command: "claude",
              args: [],
              env: { HOME: home, CLAUDE_CONFIG_DIR: customDir, ANTHROPIC_BASE_URL: baseUrl },
            },
          },
          lookup,
          api,
        ),
      ).toEqual([
        expect.objectContaining({
          key: "work-account.org",
          label: "work-account@example.test",
        }),
      ]);
    }

    // Global scope also suppresses local Claude disk fallback when configured provider uses a wrapper or env token.
    expect(
      await discover(
        {
          kind: "global",
          launch: {
            command: "/opt/homebrew/bin/teamcodex",
            args: ["run", "--"],
            env: { HOME: home },
          },
        },
        lookup,
        api,
      ),
    ).toEqual([]);
    expect(
      await discover(
        {
          kind: "global",
          launch: {
            command: "claude",
            args: [],
            env: { HOME: home, CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-setup" },
          },
        },
        lookup,
        api,
      ),
    ).toEqual([]);
    expect(
      await discover(
        { kind: "global" },
        { ...lookup, env: { HOME: home, CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-setup" } },
        api,
      ),
    ).toEqual([]);
    expect(
      await discover(
        { kind: "global" },
        { ...lookup, env: { HOME: home, ANTHROPIC_API_KEY: "sk-ant-api03-key" } },
        api,
      ),
    ).toEqual([]);

    // #11529: harmless flags on stock claude (e.g. --chrome, -p, -c) keep local usage auth.
    for (const launch of [
      { command: "claude", args: ["--chrome"], env: { HOME: home } },
      {
        command: "C:\\Users\\alice\\.local\\bin\\claude.exe",
        args: ["--chrome", "--verbose"],
        env: { HOME: home },
      },
      {
        command: "/opt/claude-nightly/claude",
        args: ["--model", "sonnet", "-p", "-c"],
        env: { HOME: home },
      },
    ]) {
      expect(
        await discover(
          { kind: "session", provider: "claude", env: { HOME: home }, launch },
          lookup,
          api,
        ),
      ).toEqual([expect.objectContaining({ key: "default-account.org" })]);
      expect(await discover({ kind: "global", launch }, lookup, api)).toEqual([
        expect.objectContaining({ key: "default-account.org" }),
      ]);
    }

    // Stock claude with account/settings-switching flags remains isolated.
    for (const args of [
      ["--settings", "/tmp/alt-settings.json"],
      ["--settings=/tmp/alt-settings.json"],
      ["--setting-sources", "project,local"],
      ["--setting-sources=local"],
      ["--bare"],
      ["--chrome", "--bare"],
    ]) {
      const launch = { command: "claude", args, env: { HOME: home } };
      expect(
        await discover(
          { kind: "session", provider: "claude", env: { HOME: home }, launch },
          lookup,
          api,
        ),
      ).toEqual([]);
      expect(await discover({ kind: "global", launch }, lookup, api)).toEqual([]);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("configured pi session scopes without a selected model discover tilde PI_CODING_AGENT_DIR accounts", async () => {
  const home = mkdtempSync(join(tmpdir(), "usage-claude-pi-tilde-"));
  try {
    mkdirSync(join(home, "pi-work"), { recursive: true });
    writeFileSync(
      join(home, "pi-work", "auth.json"),
      JSON.stringify({ anthropic: { type: "oauth", access: "pi-tilde-token" } }),
    );
    const api: typeof fetch = async () =>
      new Response(JSON.stringify({ account: { uuid: "pi-acct" }, organization: { uuid: "org" } }));
    const lookup = { home: "/unused-default-home", env: {}, platform: "linux" as const };
    const env = { HOME: home, PI_CODING_AGENT_DIR: "~/pi-work" };

    expect(await discover({ kind: "session", provider: "pi", env }, lookup, api)).toEqual([
      expect.objectContaining({
        key: "pi-acct.org",
        provider: "pi",
        input: expect.objectContaining({
          route: { store: "pi", path: join(home, "pi-work", "auth.json") },
        }),
      }),
    ]);
    expect(
      await discover(
        { kind: "session", provider: "pi", model: "openai/gpt-5.4", env },
        lookup,
        api,
      ),
    ).toEqual([]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

describe("claude planLabel resolution", () => {
  const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
  const PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";

  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "usage-claude-plan-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function setupAccount(opts: {
    token: string;
    credentialSubscription?: string;
    credentialTier?: string;
    profile: {
      account: { uuid: string; email?: string };
      organization: {
        uuid: string;
        organization_type?: string | null;
        rate_limit_tier?: string | null;
        plan_display_name?: string | null;
      };
    };
  }) {
    writeFileSync(
      join(dir, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: opts.token,
          refreshToken: "rt_plan",
          ...(opts.credentialSubscription !== undefined
            ? { subscriptionType: opts.credentialSubscription }
            : {}),
          ...(opts.credentialTier !== undefined ? { rateLimitTier: opts.credentialTier } : {}),
        },
      }),
    );
    let currentProfile = opts.profile;
    let now = Date.parse("2026-10-10T12:00:00Z");
    const api = mockFetch(
      new Map([
        [PROFILE_URL, () => jsonResponse(currentProfile)],
        [USAGE_URL, () => jsonResponse(makeClaudeResponse())],
      ]),
    );
    const lookup = {
      home: dir,
      claudeHome: dir,
      env: { HOME: dir },
      platform: "linux" as const,
      now: () => now,
    };
    return {
      api,
      lookup,
      setProfile: (next: typeof opts.profile) => {
        currentProfile = next;
      },
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it("prefers live /api/oauth/profile subscription over stale .credentials.json and refreshes after cache TTL", async () => {
    const env = setupAccount({
      token: "plan-refresh-token",
      credentialSubscription: "max",
      credentialTier: "default_claude_max_5x",
      profile: {
        account: { uuid: "acct-plan-1", email: "plan@example.test" },
        organization: {
          uuid: "org-plan-1",
          organization_type: "claude_max",
          rate_limit_tier: "default_claude_max_5x",
        },
      },
    });

    const [account] = await discover({ kind: "global" }, env.lookup, env.api);
    expect(account).toBeDefined();
    expect("plan" in account!).toBe(false);

    const first = await fetchUsage(account!.input as UsageInput, env.api, env.lookup);
    expect(first).toMatchObject({ status: "available", planLabel: "Max 5x" });

    env.setProfile({
      account: { uuid: "acct-plan-1", email: "plan@example.test" },
      organization: {
        uuid: "org-plan-1",
        organization_type: "claude_pro",
        rate_limit_tier: "default_claude_ai",
      },
    });
    env.advance(24 * 60 * 60_000);

    const refreshed = await fetchUsage(account!.input as UsageInput, env.api, env.lookup);
    expect(refreshed).toMatchObject({ status: "available", planLabel: "Pro" });
  });

  it("prefers the profile's plan_display_name over the label derived from organization_type and rate_limit_tier", async () => {
    const env = setupAccount({
      token: "plan-display-name-token",
      profile: {
        account: { uuid: "acct-plan-ultra" },
        organization: {
          uuid: "org-plan-ultra",
          organization_type: "claude_max",
          rate_limit_tier: "default_claude_max_20x",
          plan_display_name: "Ultra",
        },
      },
    });

    const [account] = await discover({ kind: "global" }, env.lookup, env.api);
    const report = await fetchUsage(account!.input as UsageInput, env.api, env.lookup);
    expect(report).toMatchObject({ status: "available", planLabel: "Ultra" });

    env.setProfile({
      account: { uuid: "acct-plan-ultra" },
      organization: {
        uuid: "org-plan-ultra",
        organization_type: "claude_max",
        rate_limit_tier: "default_claude_max_20x",
        plan_display_name: "  ",
      },
    });
    env.advance(24 * 60 * 60_000);

    const blank = await fetchUsage(account!.input as UsageInput, env.api, env.lookup);
    expect(blank).toMatchObject({ status: "available", planLabel: "Max 20x" });
  });

  it("does not mix stale credential rateLimitTier with live profile organization_type", async () => {
    const env = setupAccount({
      token: "plan-no-mix-token",
      credentialSubscription: "max",
      credentialTier: "default_claude_max_5x",
      profile: {
        account: { uuid: "acct-plan-2" },
        organization: {
          uuid: "org-plan-2",
          organization_type: "claude_pro",
          rate_limit_tier: null,
        },
      },
    });

    const [account] = await discover({ kind: "global" }, env.lookup, env.api);
    const report = await fetchUsage(account!.input as UsageInput, env.api, env.lookup);
    expect(report).toMatchObject({ status: "available", planLabel: "Pro" });
  });

  it("omits non-multiplier rateLimitTier suffixes such as default_claude_ai while keeping multipliers", async () => {
    writeClaudeCredentials(dir, "tier-pro-ai", "rt", "pro", "default_claude_ai");
    const api = mockFetch(new Map([[USAGE_URL, () => jsonResponse(makeClaudeResponse())]]));
    const proReport = await fetchUsage(credentialInput(dir), api);
    expect(proReport).toMatchObject({ status: "available", planLabel: "Pro" });

    writeClaudeCredentials(dir, "tier-max-20x", "rt", "max", "default_claude_max_20x");
    const maxReport = await fetchUsage(credentialInput(dir), api);
    expect(maxReport).toMatchObject({ status: "available", planLabel: "Max 20x" });
  });

  it("falls back to .credentials.json when /api/oauth/profile omits or sends non-claude organization_type", async () => {
    const env = setupAccount({
      token: "plan-fallback-token",
      credentialSubscription: "max",
      credentialTier: "default_claude_max_5x",
      profile: {
        account: { uuid: "acct-plan-3" },
        organization: { uuid: "org-plan-3", organization_type: "api", rate_limit_tier: null },
      },
    });

    const [account] = await discover({ kind: "global" }, env.lookup, env.api);
    const report = await fetchUsage(account!.input as UsageInput, env.api, env.lookup);
    expect(report).toMatchObject({ status: "available", planLabel: "Max 5x" });
  });

  it("populates planLabel from /api/oauth/profile for harness stores without local subscription fields", async () => {
    const piDir = join(dir, ".pi", "agent");
    mkdirSync(piDir, { recursive: true });
    writeFileSync(
      join(piDir, "auth.json"),
      JSON.stringify({ anthropic: { type: "oauth", access: "pi-plan-token" } }),
    );
    const api = mockFetch(
      new Map([
        [
          PROFILE_URL,
          () =>
            jsonResponse({
              account: { uuid: "acct-pi-1", email: "pi@example.test" },
              organization: {
                uuid: "org-pi-1",
                organization_type: "claude_max",
                rate_limit_tier: "default_claude_max_20x",
              },
            }),
        ],
        [USAGE_URL, () => jsonResponse(makeClaudeResponse())],
      ]),
    );
    const lookup = {
      home: dir,
      claudeHome: join(dir, "missing"),
      env: { HOME: dir },
      platform: "linux" as const,
    };

    const accounts = await discover({ kind: "global" }, lookup, api);
    expect(accounts).toHaveLength(1);
    const report = await fetchUsage(accounts[0]!.input as UsageInput, api, lookup);
    expect(report).toMatchObject({ status: "available", planLabel: "Max 20x" });
  });

  it("uses local accountUuid and organizationUuid in discover without calling /api/oauth/profile, and keeps profile warm for 24h across refreshes", async () => {
    let now = Date.parse("2026-12-07T08:00:00Z");
    const claudeDir = join(dir, "local-uuids");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "local-uuid-token-1",
          refreshToken: "rt",
          subscriptionType: "max",
          rateLimitTier: "default_claude_max_20x",
          accountUuid: "acct-local-1",
          organizationUuid: "org-local-1",
        },
      }),
    );

    const calls: string[] = [];
    const api: typeof fetch = async (url) => {
      calls.push(String(url));
      if (String(url) === PROFILE_URL) {
        return jsonResponse({
          account: { uuid: "acct-local-1", email: "local@example.test" },
          organization: {
            uuid: "org-local-1",
            organization_type: "claude_max",
            rate_limit_tier: "default_claude_max_20x",
          },
        });
      }
      return jsonResponse(makeClaudeResponse());
    };
    const lookup = { home: dir, claudeHome: claudeDir, env: {}, now: () => now };

    // discover() uses local UUIDs with zero HTTP calls.
    const [account] = await discover({ kind: "global" }, lookup, api);
    expect(account).toMatchObject({
      key: "acct-local-1.org-local-1",
      input: { accountKey: "acct-local-1.org-local-1" },
    });
    expect(calls).toEqual([]);

    // First fetchUsage warms profile cache (for email + live plan) + fetches usage.
    const first = await fetchUsage(account!.input as UsageInput, api, lookup);
    expect(first).toMatchObject({ status: "available", planLabel: "Max 20x" });
    expect(calls).toEqual([PROFILE_URL, USAGE_URL]);

    // Subsequent discover() attaches the learned email label with zero HTTP calls.
    calls.length = 0;
    const [rediscovered] = await discover({ kind: "global" }, lookup, api);
    expect(rediscovered).toMatchObject({
      key: "acct-local-1.org-local-1",
      label: "local@example.test",
    });
    expect(calls).toEqual([]);

    // Repeated fetches (automatic poll or explicit refresh) over 23h only hit /api/oauth/usage.
    now += 15 * 60_000;
    await fetchUsage(account!.input as UsageInput, api, lookup);
    now += 20 * 60 * 60_000;
    await fetchUsage(account!.input as UsageInput, api, lookup);
    expect(calls).toEqual([USAGE_URL, USAGE_URL]);

    // Switching account in .credentials.json is detected immediately without calling /api/oauth/profile.
    calls.length = 0;
    writeFileSync(
      join(claudeDir, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "local-uuid-token-2",
          refreshToken: "rt",
          subscriptionType: "pro",
          rateLimitTier: "default_claude_ai",
          accountUuid: "acct-local-2",
          organizationUuid: "org-local-2",
        },
      }),
    );
    await expect(fetchUsage(account!.input as UsageInput, api, lookup)).rejects.toThrow(
      /belongs to a different account/,
    );
    expect(calls).toEqual([]);
  });

  it("offline session discovery never calls /api/oauth/profile even without local UUIDs", async () => {
    const offlineDir = join(dir, "offline-session");
    mkdirSync(offlineDir, { recursive: true });
    writeClaudeCredentials(offlineDir, "offline-session-token");

    const calls: string[] = [];
    const api: typeof fetch = async (url) => {
      calls.push(String(url));
      return jsonResponse({
        account: { uuid: "acct-offline", email: "offline@example.test" },
        organization: { uuid: "org-offline" },
      });
    };
    const scope = {
      kind: "session" as const,
      provider: "claude",
      env: { HOME: offlineDir, CLAUDE_CONFIG_DIR: offlineDir },
      offline: true,
    };
    const lookup = { platform: "linux" as const, home: offlineDir, env: {} };

    // Cold offline discovery without local UUIDs or a cached token profile omits the account
    // instead of guessing or hitting /api/oauth/profile.
    const cold = await discover(scope, lookup, api);
    expect(cold).toEqual([]);
    expect(calls).toEqual([]);

    // After a normal discovery warms profileCache for this token, offline discovery returns the
    // proven account key with zero HTTP calls.
    const warm = await discover({ ...scope, offline: undefined }, lookup, api);
    expect(warm[0]?.key).toBe("acct-offline.org-offline");
    expect(calls).toEqual([PROFILE_URL]);

    calls.length = 0;
    const warmOffline = await discover(scope, lookup, api);
    expect(warmOffline[0]?.key).toBe("acct-offline.org-offline");
    expect(calls).toEqual([]);

    // Switching/rotating to an unverified token without local UUIDs must NOT reuse the previous
    // account identity from knownIdentities during offline discovery.
    calls.length = 0;
    writeClaudeCredentials(offlineDir, "offline-session-token-switched-account");
    const switched = await discover(scope, lookup, api);
    expect(switched).toEqual([]);
    expect(calls).toEqual([]);
  });
});

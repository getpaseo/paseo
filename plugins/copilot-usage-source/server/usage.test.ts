import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inputSchema } from "../shared/input.js";
import { discover, discoverSession, fetchUsage } from "./usage.js";
import type { UsageReport } from "@getpaseo/plugin/server/usage";

function mockFetch(handlers: Map<string, () => Response>): typeof fetch {
  return vi.fn(async (url: RequestInfo | URL) => {
    const key = url.toString();
    const handler = handlers.get(key);
    if (!handler) throw new Error(`Unmocked fetch: ${key}`);
    return handler();
  }) as unknown as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("copilot usage source", () => {
  let homeDir: string;
  let fetchApi: typeof fetch;
  let originalEnv: Record<string, string | undefined>;
  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "usage-home-"));
    originalEnv = { ...process.env };
    process.env["HOME"] = homeDir;
    process.env["USERPROFILE"] = homeDir;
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
    rmSync(homeDir, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    for (const key in originalEnv) process.env[key] = originalEnv[key];
  });
  it("reports bounded chat and completion windows without a disabled premium window", async () => {
    process.env["COPILOT_TOKEN"] = "fixture";
    const resetsAt = "2027-01-01T00:00:00.000Z";
    const report = await fetchFirst(async () =>
      jsonResponse({
        copilot_plan: "individual",
        access_type_sku: "free_limited_copilot",
        quota_reset_date_utc: resetsAt,
        quota_snapshots: {
          chat: {
            has_quota: true,
            unlimited: false,
            entitlement: 200,
            percent_remaining: 100,
            token_based_billing: true,
          },
          completions: {
            has_quota: true,
            unlimited: false,
            entitlement: 2000,
            percent_remaining: 100,
          },
          premium_interactions: {
            has_quota: false,
            unlimited: false,
            entitlement: 0,
            percent_remaining: 0,
          },
        },
      }),
    );
    expect(report).toMatchObject({
      status: "available",
      windows: [
        { id: "chat", label: "Chat credits", remainingPct: 100, resetsAt },
        {
          id: "completions",
          label: "Inline completions",
          remainingPct: 100,
          resetsAt,
        },
      ],
    });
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
        const report = await fetchFirst((url, init) => fetchApi(url, init));
        return {
          providers: [
            {
              providerId: "copilot",
              ...report,
              error: report.status === "error" ? report.error : null,
              planLabel: report.status === "available" ? (report.planLabel ?? null) : null,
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
  it("fetches Copilot usage from COPILOT_TOKEN", async () => {
    process.env["COPILOT_TOKEN"] = "copilot_test_token";
    fetchApi = mockFetch(
      new Map([
        [
          "https://api.github.com/copilot_internal/user",
          () =>
            jsonResponse({
              copilot_plan: "business",
              quota_reset_date: "2026-07-01T00:00:00Z",
            }),
        ],
      ]),
    );

    const copilot = findProvider(await service().listUsage(), "copilot");

    expect(copilot).toMatchObject({
      status: "available",
      planLabel: "business",
      details: [{ id: "reset", label: "Quota reset", value: "2026-07-01T00:00:00Z" }],
    });
  });
});

it("discovery returns a locator when fetch finds copilot credentials", async () => {
  const previous = process.env["COPILOT_TOKEN"];
  try {
    process.env["COPILOT_TOKEN"] = "fixture-token";
    let requested = false;
    await fetchFirst(async () => {
      requested = true;
      return new Response(null, { status: 401 });
    });
    expect(requested).toBe(true);
    expect(await discover({ platform: "linux" })).toEqual([
      { key: "default", input: { store: "env", locator: "COPILOT_TOKEN" } },
    ]);
  } finally {
    if (previous === undefined) delete process.env["COPILOT_TOKEN"];
    else process.env["COPILOT_TOKEN"] = previous;
  }
});

describe("account discovery", () => {
  it.each(["empty home", "unrelated files"])("returns no accounts for %s", async (scenario) => {
    const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
    const directory = await mkdtemp(join(tmpdir(), "usage-empty-"));
    const original = { ...process.env };
    try {
      for (const key of Object.keys(process.env)) delete process.env[key];
      process.env.HOME = directory;
      process.env.USERPROFILE = directory;
      if (scenario === "unrelated files") await writeFile(join(directory, "unrelated.json"), "{}");
      expect(await discover({ platform: "linux" })).toEqual([]);
    } finally {
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, original);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("discovers and fetches usage using the Copilot CLI macOS Keychain login", async () => {
    const readKeychain = vi.fn(async (service: string) =>
      service === "copilot-cli" ? "gho_keychain_fixture" : undefined,
    );
    const accounts = await discover({ platform: "darwin", readKeychain });
    expect(accounts).toEqual([
      { key: "default", input: { store: "keychain", locator: "copilot-cli" } },
    ]);
    expect(JSON.stringify(accounts)).not.toContain("gho_keychain_fixture");

    const report = await fetchUsage(
      inputSchema.parse(accounts[0]!.input),
      async (_url, init) => {
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "token gho_keychain_fixture",
        );
        return jsonResponse({ copilot_plan: "individual" });
      },
      { platform: "darwin", readKeychain },
    );

    expect(report).toMatchObject({ status: "available", planLabel: "individual" });
    expect(readKeychain).toHaveBeenCalledWith("copilot-cli");
  });

  it("discovers and fetches usage using the GitHub CLI login", async () => {
    const readGitHubCli = vi.fn(async (hostname: string) =>
      hostname === "github.com" ? "gho_github_cli_fixture" : undefined,
    );
    const accounts = await discover({ platform: "linux", readGitHubCli });
    expect(accounts).toEqual([
      { key: "default", input: { store: "gh", locator: "github.com" } },
    ]);
    expect(JSON.stringify(accounts)).not.toContain("gho_github_cli_fixture");

    const report = await fetchUsage(
      inputSchema.parse(accounts[0]!.input),
      async (_url, init) => {
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "token gho_github_cli_fixture",
        );
        return jsonResponse({ copilot_plan: "business" });
      },
      { platform: "linux", readGitHubCli },
    );

    expect(report).toMatchObject({ status: "available", planLabel: "business" });
    expect(readGitHubCli).toHaveBeenCalledWith("github.com");
  });

  it("does not read the Copilot CLI Keychain off macOS", async () => {
    const readKeychain = vi.fn(async () => "unused-fixture-token");
    const readGitHubCli = vi.fn(async () => undefined);

    expect(await discover({ platform: "linux", readKeychain, readGitHubCli })).toEqual([]);
    expect(readKeychain).not.toHaveBeenCalled();
  });
});

async function fetchFirst(fetchApi: typeof fetch) {
  const accounts = await discover({ platform: "linux" });
  const account = accounts[0];
  if (!account) throw new Error("No configured account");
  return fetchUsage(account.input as Parameters<typeof fetchUsage>[0], fetchApi);
}

it.each([401, 403])("reports an existing login rejected with HTTP %i", async (status) => {
  const previous = process.env["COPILOT_TOKEN"];
  try {
    process.env["COPILOT_TOKEN"] = "fixture-rejected-login";
    const report = await fetchUsage(
      { store: "env", locator: "COPILOT_TOKEN" },
      async () => new Response(null, { status }),
    );
    expect(report).toEqual({ status: "unavailable", problem: { kind: "rejected", status } });
  } finally {
    if (previous === undefined) delete process.env["COPILOT_TOKEN"];
    else process.env["COPILOT_TOKEN"] = previous;
  }
});

it("rejects header-breaking environment tokens before making a request", async () => {
  const previous = process.env["COPILOT_TOKEN"];
  try {
    process.env["COPILOT_TOKEN"] = "gho_bad\r\nX-Injected: 1";
    const fetchApi = vi.fn() as unknown as typeof fetch;
    await expect(
      fetchUsage({ store: "env", locator: "COPILOT_TOKEN" }, fetchApi),
    ).rejects.toThrow("Copilot login store no longer exists");
    expect(fetchApi).not.toHaveBeenCalled();
  } finally {
    if (previous === undefined) delete process.env["COPILOT_TOKEN"];
    else process.env["COPILOT_TOKEN"] = previous;
  }
});

it.each([
  { remaining: 1500, percentRemaining: 100, usedPct: 0 },
  { remaining: 1125, percentRemaining: 75, usedPct: 25 },
  { remaining: 0, percentRemaining: 0, usedPct: 100 },
])(
  "reports premium quota with $remaining requests remaining",
  async ({ remaining, percentRemaining, usedPct }) => {
    const report = await fetchPremiumQuota({
      entitlement: 1500,
      remaining,
      percent_remaining: percentRemaining,
      unlimited: false,
    });
    expect(report).toMatchObject({
      status: "available",
      planLabel: "individual",
      windows: [
        {
          id: "premium_interactions",
          label: "Premium requests",
          usedPct,
          remainingPct: percentRemaining,
          resetsAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      details: expect.arrayContaining([
        {
          id: "premium_remaining",
          label: "Premium requests remaining",
          value: `${remaining} / 1500`,
        },
      ]),
    });
  },
);

it("clamps negative remaining counts and percentages when premium quota is exceeded", async () => {
  const report = await fetchPremiumQuota({
    entitlement: 20000,
    remaining: -6,
    percent_remaining: -0.03,
    unlimited: false,
  });
  expect(report).toMatchObject({
    status: "available",
    planLabel: "individual",
    windows: [
      {
        id: "premium_interactions",
        label: "Premium requests",
        usedPct: 100,
        remainingPct: 0,
        resetsAt: "2026-12-01T00:00:00.000Z",
      },
    ],
    details: expect.arrayContaining([
      {
        id: "premium_remaining",
        label: "Premium requests remaining",
        value: "0 / 20000",
      },
    ]),
  });
});

it.each([
  undefined,
  null,
  { unlimited: true, percent_remaining: 100, remaining: 1500, entitlement: 1500 },
])(
  "does not invent a finite quota for absent or unlimited premium snapshots (%j)",
  async (premium) => {
    const report = await fetchPremiumQuota(premium);
    expect(report).toMatchObject({
      status: "available",
      windows: [],
      details: [{ id: "reset", label: "Quota reset", value: "2026-12-01" }],
    });
  },
);

it("reports a percentage without inventing missing counts and falls back to the legacy reset", async () => {
  const report = await fetchPremiumQuota({ percent_remaining: 60, unlimited: false }, null);
  expect(report).toMatchObject({
    status: "available",
    windows: [{ usedPct: 40, remainingPct: 60, resetsAt: "2026-12-01" }],
    details: [{ id: "reset", label: "Quota reset", value: "2026-12-01" }],
  });
});

async function fetchPremiumQuota(
  premium: unknown,
  utcReset: string | null = "2026-12-01T00:00:00.000Z",
) {
  const { writeFile } = await import("node:fs/promises");
  const directory = mkdtempSync(join(tmpdir(), "copilot-premium-"));
  const locator = join(directory, "hosts.yml");
  try {
    await writeFile(locator, "github.com:\n  oauth_token: fixture-copilot\n");
    return await fetchUsage({ store: "file", locator }, async () =>
      jsonResponse({
        copilot_plan: "individual",
        quota_reset_date: "2026-12-01",
        quota_reset_date_utc: utcReset,
        quota_snapshots: {
          premium_interactions: premium,
          chat: { unlimited: true, percent_remaining: 100 },
          completions: { unlimited: true, percent_remaining: 100 },
        },
      }),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("session discovery", () => {
  it("uses the GitHub CLI only for sessions running under the host home", async () => {
    const home = mkdtempSync(join(tmpdir(), "copilot-gh-session-"));
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    const readGitHubCli = vi.fn(async () => "gho_session_fixture");

    try {
      expect(
        await discoverSession(
          { kind: "session", provider: "copilot", env: { HOME: home } },
          { platform: "linux", readGitHubCli },
        ),
      ).toEqual([{ key: "default", input: { store: "gh", locator: "github.com" } }]);
      expect(
        await discoverSession(
          { kind: "session", provider: "copilot", env: { HOME: join(home, "other") } },
          { platform: "linux", readGitHubCli },
        ),
      ).toEqual([]);
      expect(readGitHubCli).toHaveBeenCalledTimes(1);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("uses the host Keychain only for sessions running under the host home", async () => {
    const home = mkdtempSync(join(tmpdir(), "copilot-keychain-session-"));
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const readKeychain = vi.fn(async () => "session-keychain-fixture");

    try {
      expect(
        await discoverSession(
          { kind: "session", provider: "copilot", env: { HOME: home } },
          { platform: "darwin", readKeychain },
        ),
      ).toEqual([
        { key: "default", input: { store: "keychain", locator: "copilot-cli" } },
      ]);
      expect(
        await discoverSession(
          { kind: "session", provider: "copilot", env: { HOME: join(home, "other") } },
          { platform: "darwin", readKeychain },
        ),
      ).toEqual([]);
      expect(readKeychain).toHaveBeenCalledTimes(1);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each(["github-copilot/gpt-4o", "github-copilot-enterprise/gpt-4o"])(
    "discovers Copilot accounts for OpenCode model %s",
    async (model) => {
      const dir = mkdtempSync(join(tmpdir(), "copilot-session-"));
      const previous = process.env["COPILOT_TOKEN"];
      try {
        process.env["COPILOT_TOKEN"] = "session-copilot-token";
        expect(
          await discoverSession({
            kind: "session",
            provider: "opencode",
            model,
            env: { HOME: dir, COPILOT_TOKEN: "session-copilot-token" },
          }),
        ).toEqual([{ key: "default", input: { store: "env", locator: "COPILOT_TOKEN" } }]);
        expect(
          await discoverSession({
            kind: "session",
            provider: "opencode",
            model: "openai/gpt-5.4",
            env: { HOME: dir, COPILOT_TOKEN: "session-copilot-token" },
          }),
        ).toEqual([]);
      } finally {
        if (previous === undefined) delete process.env["COPILOT_TOKEN"];
        else process.env["COPILOT_TOKEN"] = previous;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("gh hosts.yml scoping and parsing", () => {
  let homeDir: string;
  let originalEnv: Record<string, string | undefined>;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "copilot-hosts-home-"));
    originalEnv = { ...process.env };
    for (const key of ["COPILOT_TOKEN", "GITHUB_TOKEN", "GITHUB_PAT", "APPDATA"]) {
      delete process.env[key];
    }
    process.env["HOME"] = homeDir;
    process.env["USERPROFILE"] = homeDir;
  });

  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    for (const key in originalEnv) process.env[key] = originalEnv[key];
  });

  function writeHostsYml(content: string): string {
    const ghDir = join(homeDir, ".config", "gh");
    mkdirSync(ghDir, { recursive: true });
    const locator = join(ghDir, "hosts.yml");
    writeFileSync(locator, content, "utf8");
    return locator;
  }

  async function captureAuthorizationHeader(locator: string): Promise<string | null> {
    let authHeader: string | null = null;
    await fetchUsage({ store: "file", locator }, async (url, init) => {
      expect(url.toString()).toBe("https://api.github.com/copilot_internal/user");
      authHeader = new Headers(init?.headers).get("Authorization");
      return jsonResponse({ copilot_plan: "individual" });
    });
    return authHeader;
  }

  it("picks github.com token when a GHE host is listed before github.com", async () => {
    const locator = writeHostsYml(
      [
        "ghe.corp.internal:8443:",
        "  oauth_token: gho_enterprise_secret",
        "  user: corp-user",
        "  git_protocol: https",
        "github.com:",
        "  oauth_token: gho_public_github_token",
        "  user: octocat",
        "  git_protocol: https",
        "",
      ].join("\n"),
    );

    expect(await discover({ platform: "linux" })).toEqual([
      { key: "default", input: { store: "file", locator } },
    ]);
    expect(await captureAuthorizationHeader(locator)).toBe("token gho_public_github_token");
  });

  it("discovers no account and never sends GHE token for GHE-only hosts.yml", async () => {
    const locator = writeHostsYml(
      [
        "ghe.corp.internal:",
        "  oauth_token: gho_enterprise_only_secret",
        "  user: corp-user",
        "  git_protocol: https",
        "",
      ].join("\n"),
    );

    expect(await discover({ platform: "linux" })).toEqual([]);
    expect(
      await discoverSession(
        {
          kind: "session",
          provider: "copilot",
          env: { HOME: homeDir },
        },
        { platform: "linux" },
      ),
    ).toEqual([]);

    const fetchApi = vi.fn(async () => jsonResponse({ copilot_plan: "enterprise" }));
    await expect(
      fetchUsage({ store: "file", locator }, fetchApi as unknown as typeof fetch),
    ).rejects.toThrow("Copilot login store no longer exists");
    expect(fetchApi).not.toHaveBeenCalled();
  });

  it.each([
    ["lookalike suffix host", "my-github.com:\n  oauth_token: gho_not_github_com\n"],
    ["lookalike subdomain host", "enterprise.github.com:\n  oauth_token: gho_subdomain\n"],
    ["lookalike prefix host", "github.com.corp.internal:\n  oauth_token: gho_prefix\n"],
    [
      "github.com nested under another host",
      "ghe.corp.internal:\n  user: corp\n  github.com:\n    oauth_token: gho_nested\n",
    ],
  ])("ignores %s", async (_label, content) => {
    const locator = writeHostsYml(content);
    expect(await discover({ platform: "linux" })).toEqual([]);
    const fetchApi = vi.fn(async () => jsonResponse({}));
    await expect(
      fetchUsage({ store: "file", locator }, fetchApi as unknown as typeof fetch),
    ).rejects.toThrow("Copilot login store no longer exists");
    expect(fetchApi).not.toHaveBeenCalled();
  });

  it("picks the active user token from modern gh multi-account github.com format", async () => {
    const locator = writeHostsYml(
      [
        "ghe.corp.internal:",
        "  users:",
        "    corp:",
        "      oauth_token: gho_enterprise_user",
        "  user: corp",
        "github.com:",
        "  git_protocol: https",
        "  users:",
        "    alice:",
        "      oauth_token: gho_alice_inactive",
        "    bob:",
        "      oauth_token: gho_bob_active",
        "  user: bob",
        "",
      ].join("\n"),
    );

    expect(await discover({ platform: "linux" })).toEqual([
      { key: "default", input: { store: "file", locator } },
    ]);
    expect(await captureAuthorizationHeader(locator)).toBe("token gho_bob_active");
  });

  it("handles user declared before users in multi-account github.com format", async () => {
    const locator = writeHostsYml(
      [
        "github.com:",
        "  user: alice",
        "  users:",
        "    bob:",
        "      oauth_token: gho_bob_inactive",
        "    alice:",
        "      oauth_token: gho_alice_active",
        "",
      ].join("\n"),
    );

    expect(await discover({ platform: "linux" })).toEqual([
      { key: "default", input: { store: "file", locator } },
    ]);
    expect(await captureAuthorizationHeader(locator)).toBe("token gho_alice_active");
  });

  it("returns no account when active user has no oauth_token in multi-account hosts.yml", async () => {
    const locator = writeHostsYml(
      [
        "github.com:",
        "  users:",
        "    alice:",
        "      oauth_token: gho_alice_other_user",
        "    bob: {}",
        "  user: bob",
        "",
      ].join("\n"),
    );

    expect(await discover({ platform: "linux" })).toEqual([]);
    const fetchApi = vi.fn(async () => jsonResponse({}));
    await expect(
      fetchUsage({ store: "file", locator }, fetchApi as unknown as typeof fetch),
    ).rejects.toThrow("Copilot login store no longer exists");
    expect(fetchApi).not.toHaveBeenCalled();
  });

  it("returns no account when users block has no active user field", async () => {
    const locator = writeHostsYml(
      ["github.com:", "  users:", "    alice:", "      oauth_token: gho_alice_only", ""].join("\n"),
    );

    expect(await discover({ platform: "linux" })).toEqual([]);
    const fetchApi = vi.fn(async () => jsonResponse({}));
    await expect(
      fetchUsage({ store: "file", locator }, fetchApi as unknown as typeof fetch),
    ).rejects.toThrow("Copilot login store no longer exists");
    expect(fetchApi).not.toHaveBeenCalled();
  });

  it("reads standard single-account github.com format", async () => {
    const locator = writeHostsYml(
      [
        "---",
        "# GitHub CLI hosts",
        "github.com:",
        "  user: octocat",
        "  oauth_token: gho_single_account_token # inline comment",
        "  git_protocol: https",
        "",
      ].join("\r\n"),
    );

    expect(await discover({ platform: "linux" })).toEqual([
      { key: "default", input: { store: "file", locator } },
    ]);
    expect(await captureAuthorizationHeader(locator)).toBe("token gho_single_account_token");
  });

  it.each([
    [
      "double-quoted token and host",
      '"github.com":\n  oauth_token: "gho_double_quoted_123"\n',
      "token gho_double_quoted_123",
    ],
    [
      "single-quoted token and host",
      "'github.com':\n  oauth_token: 'gho_single_quoted_456'\n",
      "token gho_single_quoted_456",
    ],
    [
      "unquoted token with trailing comment",
      "github.com:\n  oauth_token: gho_unquoted_789 # comment\n",
      "token gho_unquoted_789",
    ],
  ])("parses %s", async (_label, content, expectedHeader) => {
    const locator = writeHostsYml(content);
    expect(await discover({ platform: "linux" })).toEqual([
      { key: "default", input: { store: "file", locator } },
    ]);
    expect(await captureAuthorizationHeader(locator)).toBe(expectedHeader);
  });

  it.each([
    ["empty token", "github.com:\n  oauth_token:\n"],
    ["empty quoted token", 'github.com:\n  oauth_token: ""\n'],
    ["null token", "github.com:\n  oauth_token: null\n"],
    ["tilde null token", "github.com:\n  oauth_token: ~\n"],
    ["unclosed double quote", 'github.com:\n  oauth_token: "gho_unclosed\n'],
    ["unclosed single quote", "github.com:\n  oauth_token: 'gho_unclosed\n"],
    ["trailing junk after quoted value", 'github.com:\n  oauth_token: "gho_abc" extra\n'],
    ["tab indentation", "github.com:\n\toauth_token: gho_tab\n"],
    ["misaligned indentation", "github.com:\n    oauth_token: gho_bad\n  user: octocat\n"],
    ["non-mapping line inside mapping", "github.com:\n  not a mapping\n  oauth_token: gho_bad\n"],
    ["unclosed flow mapping", "github.com: { oauth_token: gho_unclosed\n"],
    ["nested mapping under oauth_token", "github.com:\n  oauth_token:\n    nested: gho_bad\n"],
    [
      "duplicate github.com hosts",
      "github.com:\n  oauth_token: gho_first\ngithub.com:\n  oauth_token: gho_second\n",
    ],
    [
      "token containing header-breaking newline",
      'github.com:\n  oauth_token: "gho_bad\\r\\nX-Injected: 1"\n',
    ],
  ])("fails closed on %s", async (_label, content) => {
    const locator = writeHostsYml(content);
    expect(await discover({ platform: "linux" })).toEqual([]);
    const fetchApi = vi.fn(async () => jsonResponse({}));
    await expect(
      fetchUsage({ store: "file", locator }, fetchApi as unknown as typeof fetch),
    ).rejects.toThrow("Copilot login store no longer exists");
    expect(fetchApi).not.toHaveBeenCalled();
  });
});

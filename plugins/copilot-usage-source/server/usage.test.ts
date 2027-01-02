import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
      "AppData",
      "COPILOT_TOKEN",
      "GH_CONFIG_DIR",
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "GITHUB_PAT",
      "XDG_CONFIG_HOME",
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
    expect(await discover()).toEqual([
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
      expect(await discover()).toEqual([]);
    } finally {
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, original);
      await rm(directory, { recursive: true, force: true });
    }
  });
});

async function fetchFirst(fetchApi: typeof fetch) {
  const accounts = await discover();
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

it("shows a used-up premium quota when GitHub clears has_quota", async () => {
  const report = await fetchPremiumQuota({
    has_quota: false,
    entitlement: 1500,
    remaining: -3,
    percent_remaining: 0,
    unlimited: false,
  });
  expect(report).toMatchObject({
    status: "available",
    windows: [{ id: "premium_interactions", usedPct: 100, remainingPct: 0 }],
    details: expect.arrayContaining([
      { id: "premium_remaining", label: "Premium requests remaining", value: "0 / 1500" },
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
    for (const key of [
      "COPILOT_TOKEN",
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "GITHUB_PAT",
      "APPDATA",
      "AppData",
      "GH_CONFIG_DIR",
      "XDG_CONFIG_HOME",
    ]) {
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

    expect(await discover()).toEqual([{ key: "default", input: { store: "file", locator } }]);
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

    expect(await discover()).toEqual([]);
    expect(
      await discoverSession({
        kind: "session",
        provider: "copilot",
        env: { HOME: homeDir },
      }),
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
    expect(await discover()).toEqual([]);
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

    expect(await discover()).toEqual([{ key: "default", input: { store: "file", locator } }]);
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

    expect(await discover()).toEqual([{ key: "default", input: { store: "file", locator } }]);
    expect(await captureAuthorizationHeader(locator)).toBe("token gho_alice_active");
  });

  it("reads the active multi-account keyring login via gh auth token without borrowing an inactive user's token", async () => {
    const locator = writeHostsYml(
      "github.com:\n  users:\n    alice:\n      oauth_token: inactive\n    bob:\n  user: bob\n",
    );
    const ghCalls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
    const readGhToken = async (args: readonly string[], env: NodeJS.ProcessEnv) => {
      ghCalls.push({ args, env });
      return "gho_bob_keyring";
    };
    const input = { store: "file" as const, locator };
    const scope = { kind: "session" as const, provider: "copilot", env: { HOME: homeDir } };

    expect(await discover(readGhToken)).toEqual([{ key: "default", input }]);
    expect(await discoverSession(scope, readGhToken)).toEqual([{ key: "default", input }]);

    let authHeader: string | null = null;
    const report = await fetchUsage(
      input,
      async (url, init) => {
        expect(url.toString()).toBe("https://api.github.com/copilot_internal/user");
        authHeader = new Headers(init?.headers).get("Authorization");
        return jsonResponse({
          quota_reset_date_utc: "2027-01-01T00:00:00Z",
          quota_snapshots: { premium_interactions: { percent_remaining: 75 } },
        });
      },
      readGhToken,
    );
    expect(authHeader).toBe("token gho_bob_keyring");
    expect(report).toMatchObject({
      status: "available",
      windows: [{ id: "premium_interactions", remainingPct: 75, resetsAt: "2027-01-01T00:00:00Z" }],
    });
    expect(ghCalls).toHaveLength(3);
    for (const call of ghCalls) {
      expect(call.args).toEqual(["auth", "token", "--hostname", "github.com", "--user", "bob"]);
      expect(call.env.GH_CONFIG_DIR).toBe(join(homeDir, ".config", "gh"));
      expect(call.env.GH_PROMPT_DISABLED).toBe("1");
      expect(call.env.GH_NO_UPDATE_NOTIFIER).toBe("1");
      expect(call.env.GH_TOKEN).toBeUndefined();
      expect(call.env.GITHUB_TOKEN).toBeUndefined();
      expect(call.env.GH_HOST).toBeUndefined();
    }
  });

  it.each([401, 403])(
    "reports a keyring login rejected with HTTP %i as unavailable",
    async (status) => {
      const locator = writeHostsYml("github.com:\n  users:\n    bob: {}\n  user: bob\n");
      const readGhToken = async () => "gho_expired_keyring";
      const report = await fetchUsage(
        { store: "file", locator },
        async () => new Response(null, { status }),
        readGhToken,
      );
      expect(report).toEqual({ status: "unavailable", problem: { kind: "rejected", status } });
    },
  );

  it("discovers and fetches a single-account keyring login without oauth_token", async () => {
    const locator = writeHostsYml("github.com:\n  user: octocat\n  git_protocol: https\n");
    const ghCalls: Array<readonly string[]> = [];
    const readGhToken = async (args: readonly string[]) => {
      ghCalls.push(args);
      return "gho_single_keyring";
    };
    const input = { store: "file" as const, locator };
    expect(await discover(readGhToken)).toEqual([{ key: "default", input }]);

    let authHeader: string | null = null;
    await fetchUsage(
      input,
      async (_url, init) => {
        authHeader = new Headers(init?.headers).get("Authorization");
        return jsonResponse({ copilot_plan: "individual" });
      },
      readGhToken,
    );
    expect(authHeader).toBe("token gho_single_keyring");
    expect(ghCalls).toEqual([
      ["auth", "token", "--hostname", "github.com"],
      ["auth", "token", "--hostname", "github.com"],
    ]);
  });

  it("returns no account when gh is missing from PATH and fails cleanly on fetch", async () => {
    const locator = writeHostsYml(
      "github.com:\n  users:\n    alice:\n      oauth_token: inactive\n    bob: {}\n  user: bob\n",
    );
    const emptyBin = mkdtempSync(join(tmpdir(), "copilot-empty-bin-"));
    try {
      process.env.PATH = emptyBin;
      expect(await discover()).toEqual([]);
      const fetchApi = vi.fn(async () => jsonResponse({}));
      await expect(fetchUsage({ store: "file", locator }, fetchApi)).rejects.toThrow(
        /^Copilot login store no longer exists$/,
      );
      expect(fetchApi).not.toHaveBeenCalled();
    } finally {
      rmSync(emptyBin, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "executes gh auth token via execFile, scrubs token env vars, and hides subprocess stderr on failure",
    async () => {
      const locator = writeHostsYml(
        "github.com:\n  users:\n    alice:\n      oauth_token: inactive\n    bob:\n  user: bob\n",
      );
      const binDir = join(homeDir, "bin");
      mkdirSync(binDir, { recursive: true });
      const gh = join(binDir, "gh");
      writeFileSync(
        gh,
        `#!/bin/sh
[ "$*" = "auth token --hostname github.com --user bob" ] || exit 2
[ "$GH_CONFIG_DIR" = "${join(homeDir, ".config", "gh")}" ] || exit 3
[ -z "$GH_TOKEN" ] && [ -z "$GITHUB_TOKEN" ] || exit 4
[ "$GH_PROMPT_DISABLED" = "1" ] && [ "$GH_NO_UPDATE_NOTIFIER" = "1" ] || exit 5
echo "gho_from_real_execfile"
`,
      );
      chmodSync(gh, 0o755);
      process.env.PATH = binDir;
      process.env.GH_HOST = "ghe.corp.internal";

      const input = { store: "file" as const, locator };
      expect(await discover()).toEqual([{ key: "default", input }]);

      let authHeader: string | null = null;
      const report = await fetchUsage(input, async (_url, init) => {
        authHeader = new Headers(init?.headers).get("Authorization");
        return jsonResponse({
          quota_reset_date_utc: "2027-01-01T00:00:00Z",
          quota_snapshots: { premium_interactions: { percent_remaining: 75 } },
        });
      });
      expect(authHeader).toBe("token gho_from_real_execfile");
      expect(report).toMatchObject({
        status: "available",
        windows: [
          { id: "premium_interactions", remainingPct: 75, resetsAt: "2027-01-01T00:00:00Z" },
        ],
      });

      // Subprocess failure must return no account and never leak stderr diagnostics.
      writeFileSync(gh, "#!/bin/sh\necho secret-private-diagnostic >&2\nexit 1\n");
      expect(await discover()).toEqual([]);
      const fetchApi = vi.fn(async () => jsonResponse({}));
      await expect(fetchUsage(input, fetchApi)).rejects.toThrow(
        /^Copilot login store no longer exists$/,
      );
      expect(fetchApi).not.toHaveBeenCalled();

      // Multiline or whitespace token output fails closed.
      writeFileSync(gh, "#!/bin/sh\nprintf 'gho_bad\\nX-Injected: 1\\n'\n");
      expect(await discover()).toEqual([]);
    },
  );

  it("honors XDG_CONFIG_HOME for hosts.yml ahead of ~/.config/gh", async () => {
    writeHostsYml("github.com:\n  oauth_token: gho_default_home\n");
    const xdgDir = join(homeDir, "xdg");
    mkdirSync(join(xdgDir, "gh"), { recursive: true });
    const xdgLocator = join(xdgDir, "gh", "hosts.yml");
    writeFileSync(xdgLocator, "github.com:\n  oauth_token: gho_xdg_token\n", "utf8");

    process.env.XDG_CONFIG_HOME = xdgDir;
    expect(await discover()).toEqual([
      { key: "default", input: { store: "file", locator: xdgLocator } },
    ]);
    expect(await captureAuthorizationHeader(xdgLocator)).toBe("token gho_xdg_token");

    // When XDG_CONFIG_HOME has no hosts.yml, gh does not fall back to ~/.config/gh.
    const emptyXdg = join(homeDir, "empty-xdg");
    mkdirSync(emptyXdg, { recursive: true });
    process.env.XDG_CONFIG_HOME = emptyXdg;
    expect(await discover()).toEqual([]);
  });

  it("does not use the host keyring for a different session home", async () => {
    const other = join(homeDir, "other");
    mkdirSync(join(other, ".config", "gh"), { recursive: true });
    writeFileSync(
      join(other, ".config", "gh", "hosts.yml"),
      "github.com:\n  users:\n    bob: {}\n  user: bob\n",
    );
    const readGhToken = vi.fn(async () => "gho_host_keyring");
    expect(
      await discoverSession(
        { kind: "session", provider: "copilot", env: { HOME: other } },
        readGhToken,
      ),
    ).toEqual([]);
    expect(readGhToken).not.toHaveBeenCalled();
  });

  it("keeps session credentials and config directories separate from the host keyring while allowing plaintext GH_CONFIG_DIR", async () => {
    const config = "github.com:\n  users:\n    bob: {}\n  user: bob\n";
    writeHostsYml(config);
    const readGhToken = vi.fn(async () => "gho_bob_keyring");
    const scope = { kind: "session" as const, provider: "copilot" };
    expect(
      await discoverSession(
        { ...scope, env: { HOME: homeDir, GH_TOKEN: "session-only" } },
        readGhToken,
      ),
    ).toEqual([]);
    const dir = join(homeDir, "other-gh");
    mkdirSync(dir);
    const locator = join(dir, "hosts.yml");
    writeFileSync(locator, config);
    const env = { HOME: homeDir, GH_CONFIG_DIR: dir };
    expect(await discoverSession({ ...scope, env }, readGhToken)).toEqual([]);
    expect(readGhToken).not.toHaveBeenCalled();

    process.env.GH_CONFIG_DIR = dir;
    expect(await discoverSession({ ...scope, env }, readGhToken)).toEqual([
      { key: "default", input: { store: "file", locator } },
    ]);

    // A non-host GH_CONFIG_DIR with a plaintext oauth_token is self-contained and allowed.
    delete process.env.GH_CONFIG_DIR;
    const plainDir = join(homeDir, "session-plain-gh");
    mkdirSync(plainDir);
    const plainLocator = join(plainDir, "hosts.yml");
    writeFileSync(plainLocator, "github.com:\n  oauth_token: gho_session_plain\n");
    expect(
      await discoverSession(
        { ...scope, env: { HOME: homeDir, GH_CONFIG_DIR: plainDir } },
        readGhToken,
      ),
    ).toEqual([{ key: "default", input: { store: "file", locator: plainLocator } }]);
    expect(await captureAuthorizationHeader(plainLocator)).toBe("token gho_session_plain");
  });

  it("scrubs mixed-case GH_TOKEN and GITHUB_TOKEN from the gh child environment", async () => {
    const locator = writeHostsYml("github.com:\n  users:\n    bob: {}\n  user: bob\n");
    process.env["gh_token"] = "mixed-case-gh";
    process.env["GitHub_Token"] = "mixed-case-github";
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    await fetchUsage(
      { store: "file", locator },
      async () => jsonResponse({ copilot_plan: "individual" }),
      async (_args, env) => {
        capturedEnv = env;
        return "gho_bob_keyring";
      },
    );
    expect(capturedEnv).toBeDefined();
    for (const key of Object.keys(capturedEnv ?? {})) {
      expect(["GH_TOKEN", "GITHUB_TOKEN", "GH_HOST"]).not.toContain(key.toUpperCase());
    }
  });

  it("fails closed on invalid keyring usernames that could act as CLI flags", async () => {
    const locator = writeHostsYml("github.com:\n  users:\n    --flag: {}\n  user: --flag\n");
    const readGhToken = vi.fn(async () => "gho_should_not_run");
    expect(await discover(readGhToken)).toEqual([]);
    await expect(
      fetchUsage({ store: "file", locator }, async () => jsonResponse({}), readGhToken),
    ).rejects.toThrow("Copilot login store no longer exists");
    expect(readGhToken).not.toHaveBeenCalled();
  });

  it("prefers GH_TOKEN over GITHUB_TOKEN and keeps COPILOT_TOKEN first", async () => {
    process.env.GH_TOKEN = "gh-fixture";
    const input = { store: "env", locator: "GH_TOKEN" };
    expect(await discover()).toEqual([{ key: "default", input }]);
    expect(
      await discoverSession({
        kind: "session",
        provider: "copilot",
        env: { GH_TOKEN: "gh-fixture" },
      }),
    ).toEqual([{ key: "default", input }]);
    process.env.GITHUB_TOKEN = "github-fixture";
    expect(await discover()).toEqual([{ key: "default", input }]);
    process.env.COPILOT_TOKEN = "copilot-fixture";
    expect(await discover()).toEqual([
      { key: "default", input: { store: "env", locator: "COPILOT_TOKEN" } },
    ]);
  });

  it("never borrows a token when the active user is missing from the users block", async () => {
    const locator = writeHostsYml(
      "github.com:\n  users:\n    alice:\n      oauth_token: inactive\n  user: bob\n",
    );
    expect(await discover()).toEqual([]);
    const fetchApi = vi.fn(async () => jsonResponse({}));
    await expect(fetchUsage({ store: "file", locator }, fetchApi)).rejects.toThrow(
      "Copilot login store no longer exists",
    );
    expect(fetchApi).not.toHaveBeenCalled();
  });

  it("returns no account when users block has no active user field", async () => {
    const locator = writeHostsYml(
      ["github.com:", "  users:", "    alice:", "      oauth_token: gho_alice_only", ""].join("\n"),
    );

    expect(await discover()).toEqual([]);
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

    expect(await discover()).toEqual([{ key: "default", input: { store: "file", locator } }]);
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
    expect(await discover()).toEqual([{ key: "default", input: { store: "file", locator } }]);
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
    expect(await discover()).toEqual([]);
    const fetchApi = vi.fn(async () => jsonResponse({}));
    await expect(
      fetchUsage({ store: "file", locator }, fetchApi as unknown as typeof fetch),
    ).rejects.toThrow("Copilot login store no longer exists");
    expect(fetchApi).not.toHaveBeenCalled();
  });
});

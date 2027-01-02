import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discover, discoverSession, fetchUsage } from "./usage.js";
import type { UsageReport } from "@getpaseo/plugin/server/usage";

// The slot the Kimi CLI writes for a login to the global (.ai) deployment.
const GLOBAL_SLOT = "kimi-code-env-0e4f99c69cc27850";

function homeKey(home: string): string {
  return createHash("sha256").update(home).digest("hex").slice(0, 16);
}

function kimiCredentialPath(dir: string, slot = "kimi-code"): string {
  return join(dir, "credentials", `${slot}.json`);
}

function writeKimiCredentials(
  dir: string,
  accessToken: string,
  overrides: object = {},
  slot = "kimi-code",
): void {
  mkdirSync(join(dir, "credentials"), { recursive: true });
  writeFileSync(
    kimiCredentialPath(dir, slot),
    JSON.stringify({
      access_token: accessToken,
      refresh_token: "rt_kimi",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      expires_in: 900,
      scope: "kimi-code",
      token_type: "Bearer",
      ...overrides,
    }),
  );
}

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

describe("kimi usage source", () => {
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
      "KIMI_CODE_HOMES",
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
              providerId: "kimi",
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
  it("fetches Kimi usage from KIMI_TOKEN", async () => {
    process.env["KIMI_TOKEN"] = "kimi_test_token";
    fetchApi = mockFetch(
      new Map([
        [
          "https://api.kimi.com/coding/v1/usages",
          () =>
            jsonResponse({
              usage: {
                limit: "100",
                remaining: "74",
                resetTime: "2026-02-11T17:32:50Z",
              },
            }),
        ],
      ]),
    );

    const kimi = findProvider(await service().listUsage(), "kimi");

    expect(kimi).toMatchObject({
      status: "available",
      windows: [
        expect.objectContaining({
          id: "coding_usage",
          usedPct: 26,
          remainingPct: 74,
          resetsAt: "2026-02-11T17:32:50Z",
        }),
      ],
    });
  });

  it("fetches Kimi usage from the CLI credential home", async () => {
    writeKimiCredentials(join(homeDir, ".kimi-code"), "kimi_cli_token");
    let requestedUrl: string | null = null;
    let authorization: string | null = null;
    fetchApi = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requestedUrl = url.toString();
      authorization = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
      return jsonResponse({
        usage: {
          limit: "200",
          remaining: "150",
          resetTime: "2026-06-23T05:12:17Z",
        },
      });
    }) as unknown as typeof fetch;

    const kimi = findProvider(await service({ kimiHomeDir: homeDir }).listUsage(), "kimi");

    expect(requestedUrl).toBe("https://api.kimi.com/coding/v1/usages");
    expect(authorization).toBe("Bearer kimi_cli_token");
    expect(kimi).toMatchObject({
      status: "available",
      windows: [
        expect.objectContaining({
          id: "coding_usage",
          usedPct: 25,
          remainingPct: 75,
          resetsAt: "2026-06-23T05:12:17Z",
        }),
      ],
    });
  });

  it("keeps quota available and uses the home label when /me fails", async () => {
    const selectedHome = join(homeDir, "fake-home");
    process.env.KIMI_CODE_HOMES = selectedHome;
    writeKimiCredentials(selectedHome, "fake_profile_failure_token");
    const requests: string[] = [];
    fetchApi = vi.fn<typeof fetch>(async (url) => {
      const endpoint = url.toString();
      requests.push(endpoint);
      if (endpoint.endsWith("/me")) return new Response(null, { status: 503 });
      return jsonResponse({ usage: { limit: "100", remaining: "75" } });
    });

    const accounts = await discover(fetchApi);
    const account = accounts[0];
    if (!account) throw new Error("No configured Kimi account");
    const report = await fetchUsage(account.input as Parameters<typeof fetchUsage>[0], fetchApi);

    expect(account.label).toBe("fake-home");
    expect(report).toMatchObject({ status: "available", windows: [{ usedPct: 25 }] });
    expect(requests).toEqual([
      "https://api.kimi.com/coding/v1/me",
      "https://api.kimi.com/coding/v1/usages",
    ]);
  });

  it("fetches usage from the global deployment for a kimi.ai login", async () => {
    writeKimiCredentials(join(homeDir, ".kimi-code"), "kimi_global_token", {}, GLOBAL_SLOT);
    let requestedUrl: string | null = null;
    let authorization: string | null = null;
    fetchApi = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requestedUrl = url.toString();
      authorization = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
      return jsonResponse({ usage: { limit: "100", remaining: "60" } });
    }) as unknown as typeof fetch;

    const kimi = findProvider(await service().listUsage(), "kimi");

    expect(requestedUrl).toBe("https://api.kimi.ai/coding/v1/usages");
    expect(authorization).toBe("Bearer kimi_global_token");
    expect(kimi.status).toBe("available");
  });

  it("prefers the login the CLI still refreshes over a stale slot", async () => {
    const kimiHome = join(homeDir, ".kimi-code");
    writeKimiCredentials(kimiHome, "kimi_stale_token", { expires_at: 1_791_426_752 });
    writeKimiCredentials(kimiHome, "kimi_live_token", { expires_at: 1_793_292_337 }, GLOBAL_SLOT);

    expect(await discover(fetchApi)).toEqual([
      {
        key: homeKey(kimiHome),
        input: {
          store: "file",
          locator: kimiCredentialPath(kimiHome, GLOBAL_SLOT),
          baseUrl: "https://api.kimi.ai/coding/v1",
        },
      },
    ]);
  });

  it("fetches global usage when an expired default-deployment login remains", async () => {
    const kimiHome = join(homeDir, ".kimi-code");
    writeKimiCredentials(kimiHome, "expired_default", { expires_at: 1_700_000_000 });
    writeKimiCredentials(kimiHome, "live_global", { expires_at: 2_000_000_000 }, GLOBAL_SLOT);
    const [account] = await discover(fetchApi);
    if (!account) throw new Error("No configured Kimi account");
    const requests: string[] = [];

    const report = await fetchUsage(
      account.input as Parameters<typeof fetchUsage>[0],
      async (url, init) => {
        requests.push(url.toString());
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer live_global");
        return jsonResponse({ usage: { limit: "100", remaining: "60" } });
      },
    );

    expect(requests).toEqual(["https://api.kimi.ai/coding/v1/usages"]);
    expect(report).toMatchObject({ status: "available", windows: [{ usedPct: 40 }] });
  });

  it("keeps KIMI_CODE_HOME ahead of a newer legacy-home login", async () => {
    const selectedHome = join(homeDir, "selected-kimi");
    process.env.KIMI_CODE_HOME = selectedHome;
    writeKimiCredentials(
      selectedHome,
      "selected_global_token",
      { expires_at: 2_000_000_000 },
      GLOBAL_SLOT,
    );
    writeKimiCredentials(join(homeDir, ".kimi"), "legacy_token", { expires_at: 2_000_000_100 });

    const accounts = await discover(fetchApi);

    expect(accounts).toEqual([
      {
        key: homeKey(selectedHome),
        input: {
          store: "file",
          locator: kimiCredentialPath(selectedHome, GLOBAL_SLOT),
          baseUrl: "https://api.kimi.ai/coding/v1",
        },
      },
      {
        key: homeKey(join(homeDir, ".kimi")),
        label: "kimi",
        input: {
          store: "file",
          locator: kimiCredentialPath(join(homeDir, ".kimi")),
          baseUrl: "https://api.kimi.com/coding/v1",
        },
      },
    ]);
  });

  it("discovers one account per Kimi Code home", async () => {
    const defaultHome = join(homeDir, ".kimi-code");
    const secondHome = join(homeDir, ".kimi-code-b");
    writeKimiCredentials(defaultHome, "default_home_token");
    writeKimiCredentials(secondHome, "second_home_token");

    expect(await discover(fetchApi)).toEqual([
      {
        key: homeKey(defaultHome),
        input: {
          store: "file",
          locator: kimiCredentialPath(defaultHome),
          baseUrl: "https://api.kimi.com/coding/v1",
        },
      },
      {
        key: homeKey(secondHome),
        label: "Kimi B",
        input: {
          store: "file",
          locator: kimiCredentialPath(secondHome),
          baseUrl: "https://api.kimi.com/coding/v1",
        },
      },
    ]);
  });

  it("honours KIMI_CODE_HOMES over the default scan", async () => {
    const defaultHome = join(homeDir, ".kimi-code");
    writeKimiCredentials(defaultHome, "default_home_token");
    const altA = join(homeDir, "alt-a");
    const altB = join(homeDir, "alt-b");
    writeKimiCredentials(altA, "alt_a_token");
    writeKimiCredentials(altB, "alt_b_token");
    process.env.KIMI_CODE_HOMES = [altA, altB].join(delimiter);

    expect(await discover(fetchApi)).toEqual([
      {
        key: homeKey(altA),
        label: "alt-a",
        input: {
          store: "file",
          locator: kimiCredentialPath(altA),
          baseUrl: "https://api.kimi.com/coding/v1",
        },
      },
      {
        key: homeKey(altB),
        label: "alt-b",
        input: {
          store: "file",
          locator: kimiCredentialPath(altB),
          baseUrl: "https://api.kimi.com/coding/v1",
        },
      },
    ]);
  });

  it("keeps friendly sibling labels unique across explicit homes", async () => {
    const first = join(homeDir, "first", ".kimi-code-b");
    const second = join(homeDir, "second", ".kimi-code-b");
    writeKimiCredentials(first, "first_b_token");
    writeKimiCredentials(second, "second_b_token");
    process.env.KIMI_CODE_HOMES = [first, second].join(delimiter);

    const accounts = await discover(fetchApi);

    expect(accounts).toHaveLength(2);
    expect(accounts.map((account) => account.label)).toEqual(["Kimi B", "Kimi B (2)"]);
  });

  it("skips homes without a token and merges duplicate tokens", async () => {
    const defaultHome = join(homeDir, ".kimi-code");
    writeKimiCredentials(defaultHome, "shared_token");
    mkdirSync(join(homeDir, ".kimi-code-empty", "credentials"), { recursive: true });
    writeKimiCredentials(join(homeDir, ".kimi-code-copy"), "shared_token");
    fetchApi = vi.fn<typeof fetch>(async () => Response.json({ nickname: "Shared Fake" }));

    const accounts = await discover(fetchApi);

    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.key).toBe(homeKey(defaultHome));
    expect(fetchApi).toHaveBeenCalledTimes(1);
  });

  it("asks the user to run kimi when the CLI token has expired", async () => {
    writeKimiCredentials(join(homeDir, ".kimi-code"), "kimi_cli_token", {
      expires_at: 1_700_000_000,
    });

    const kimi = findProvider(await service().listUsage(), "kimi");

    expect(kimi).toEqual({
      providerId: "kimi",
      status: "unavailable",
      problem: { kind: "expired", expiresAt: "2023-11-14T22:13:20.000Z", refreshedBy: "kimi" },
      error: null,
      planLabel: null,
    });
  });

  it("reads Kimi credentials whose optional fields are null", async () => {
    writeKimiCredentials(join(homeDir, ".kimi-code"), "kimi_cli_token", {
      expires_at: null,
      expires_in: null,
      scope: null,
      token_type: null,
    });
    fetchApi = mockFetch(
      new Map([
        [
          "https://api.kimi.com/coding/v1/usages",
          () => jsonResponse({ usage: { limit: "100", remaining: "60" } }),
        ],
      ]),
    );

    const kimi = findProvider(await service({ kimiHomeDir: homeDir }).listUsage(), "kimi");

    expect(kimi.status).toBe("available");
  });

  it("returns unavailable on 401 without refreshing or rewriting the credential file", async () => {
    writeKimiCredentials(join(homeDir, ".kimi-code"), "at_kimi_expired");
    const credPath = kimiCredentialPath(join(homeDir, ".kimi-code"));
    const before = readFileSync(credPath, "utf8");
    let usageCalls = 0;
    fetchApi = vi.fn(async (url: RequestInfo | URL) => {
      const endpoint = url.toString();
      if (endpoint === "https://api.kimi.com/coding/v1/usages") {
        usageCalls += 1;
        return new Response(null, { status: 401 });
      }
      // The read-only fetcher must never hit the OAuth token endpoint.
      throw new Error(`Unmocked: ${endpoint}`);
    }) as never;

    const result = await service({ kimiHomeDir: homeDir }).listUsage();

    expect(findProvider(result, "kimi").status).toBe("unavailable");
    expect(usageCalls).toBe(1);
    // The credentials file must be left untouched for the Kimi CLI to own.
    expect(readFileSync(credPath, "utf8")).toBe(before);
  });

  it("does not refresh Kimi tokens read from the environment", async () => {
    process.env["KIMI_TOKEN"] = "kimi_test_token";
    const usageFetch = vi.fn(async () => new Response(null, { status: 401 }));
    fetchApi = usageFetch as never;

    const result = await service().listUsage();

    expect(findProvider(result, "kimi").status).toBe("unavailable");
    expect(usageFetch).toHaveBeenCalledTimes(1);
  });

  it("does not refresh Kimi tokens on a 403", async () => {
    writeKimiCredentials(join(homeDir, ".kimi-code"), "at_kimi_forbidden");
    const usageFetch = vi.fn(async () => new Response(null, { status: 403 }));
    fetchApi = usageFetch as never;

    const result = await service({ kimiHomeDir: homeDir }).listUsage();

    expect(findProvider(result, "kimi").status).toBe("unavailable");
    expect(usageFetch).toHaveBeenCalledTimes(2);
  });
});

describe("Kimi usage source usage windows", () => {
  afterEach(() => {
    delete process.env["KIMI_TOKEN"];
    vi.restoreAllMocks();
  });

  it("keeps the five-hour window first and reports the monthly total", async () => {
    process.env["KIMI_TOKEN"] = "kimi_test_token";
    const monthlyReset = "2027-01-06T00:00:00Z";
    const rollingReset = "2026-12-06T13:00:00Z";
    const fetchApi = vi.fn(async () =>
      jsonResponse({
        usages: {
          limit_5h: { used_ratio: 0.1738, reset_time: rollingReset },
          limit_month_total: { used_ratio: 0.0139, reset_time: monthlyReset },
          limit_month_code: { used_ratio: 0.0139, reset_time: monthlyReset },
        },
        limits: [
          {
            window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
            detail: { limit: "10000", used: "1738", remaining: "8262", resetTime: rollingReset },
          },
        ],
      }),
    );

    expect(await fetchFirst(fetchApi)).toMatchObject({
      status: "available",
      windows: [
        {
          id: "coding_limit_300_time_unit_minute",
          label: "5-hour limit",
          usedPct: expect.closeTo(17.38),
          remainingPct: expect.closeTo(82.62),
          resetsAt: rollingReset,
        },
        {
          id: "limit_month_total",
          label: "Monthly total",
          usedPct: expect.closeTo(1.39),
          remainingPct: expect.closeTo(98.61),
          resetsAt: monthlyReset,
        },
      ],
      balances: [],
    });
  });

  it("normalizes weekly and enforced rolling usage windows", async () => {
    process.env["KIMI_TOKEN"] = "kimi_test_token";
    const fetchApi = vi.fn(async () =>
      jsonResponse({
        limited: true,
        usage: {
          limit: "100",
          used: "61",
          remaining: "39",
          resetTime: "2026-08-05T00:01:45Z",
        },
        limits: [
          {
            window: {
              duration: 300,
              timeUnit: "TIME_UNIT_MINUTE",
            },
            detail: {
              limit: "100",
              used: "100",
              resetTime: "2026-07-31T17:01:45Z",
            },
          },
        ],
      }),
    );
    const usage = await fetchFirst(fetchApi);

    expect(usage).toMatchObject({
      status: "available",
      windows: [
        {
          id: "coding_usage",
          label: "Usage limit",
          usedPct: 61,
          remainingPct: 39,
          resetsAt: "2026-08-05T00:01:45Z",
          tone: "ok",
        },
        {
          id: "coding_limit_300_time_unit_minute",
          label: "5-hour limit",
          usedPct: 100,
          remainingPct: 0,
          resetsAt: "2026-07-31T17:01:45Z",
          tone: "danger",
        },
      ],
    });
  });

  it("keeps valid windows when another limits entry is malformed", async () => {
    process.env["KIMI_TOKEN"] = "kimi_test_token";
    const fetchApi = vi.fn(async () =>
      jsonResponse({
        usage: {
          limit: "100",
          remaining: "75",
          resetTime: "2026-08-05T00:01:45Z",
        },
        limits: [
          { window: { duration: "invalid" }, detail: {} },
          {
            window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
            detail: { limit: "100", remaining: "50" },
          },
        ],
      }),
    );
    const usage = await fetchFirst(fetchApi);

    expect(usage.windows).toHaveLength(2);
    expect(usage.windows[1]).toMatchObject({
      label: "5-hour limit",
      usedPct: 50,
      remainingPct: 50,
    });
  });

  it("accepts direct limit fields, alternate reset keys, and provider labels", async () => {
    process.env["KIMI_TOKEN"] = "kimi_test_token";
    const fetchApi = vi.fn(async () =>
      jsonResponse({
        usage: null,
        limits: [
          {
            name: "Burst quota",
            limit: "80",
            remaining: "20",
            reset_at: "2026-08-01T00:00:00Z",
          },
        ],
      }),
    );
    const usage = await fetchFirst(fetchApi);

    expect(usage.windows).toEqual([
      expect.objectContaining({
        id: "coding_limit_burst_quota",
        label: "Burst quota",
        usedPct: 75,
        remainingPct: 25,
        resetsAt: "2026-08-01T00:00:00Z",
      }),
    ]);
  });

  it("keeps window ids unique when Kimi returns duplicate limit descriptors", async () => {
    process.env["KIMI_TOKEN"] = "kimi_test_token";
    const duplicate = {
      window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
      detail: { limit: "100", used: "10" },
    };
    const fetchApi = vi.fn(async () => jsonResponse({ limits: [duplicate, duplicate] }));
    const usage = await fetchFirst(fetchApi);

    expect(usage.windows.map((window) => window.id)).toEqual([
      "coding_limit_300_time_unit_minute",
      "coding_limit_300_time_unit_minute_2",
    ]);
  });
});

it("discovery returns a locator when fetch finds kimi credentials", async () => {
  const previous = process.env["KIMI_TOKEN"];
  const homeDir = mkdtempSync(join(tmpdir(), "usage-locator-"));
  const previousHome = process.env["HOME"];
  const previousProfile = process.env["USERPROFILE"];
  try {
    process.env["HOME"] = homeDir;
    process.env["USERPROFILE"] = homeDir;
    delete process.env["KIMI_CODE_HOME"];
    delete process.env["KIMI_CODE_HOMES"];
    process.env["KIMI_TOKEN"] = "fixture-token";
    let requested = false;
    await fetchFirst(async () => {
      requested = true;
      return new Response(null, { status: 401 });
    });
    expect(requested).toBe(true);
    expect(await discover(async () => new Response(null, { status: 500 }))).toEqual([
      { key: "default", input: { store: "env", locator: "KIMI_TOKEN" } },
    ]);
  } finally {
    if (previous === undefined) delete process.env["KIMI_TOKEN"];
    else process.env["KIMI_TOKEN"] = previous;
    if (previousHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = previousHome;
    if (previousProfile === undefined) delete process.env["USERPROFILE"];
    else process.env["USERPROFILE"] = previousProfile;
    rmSync(homeDir, { recursive: true, force: true });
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
      expect(await discover(async () => new Response(null, { status: 500 }))).toEqual([]);
    } finally {
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, original);
      await rm(directory, { recursive: true, force: true });
    }
  });
});

async function fetchFirst(fetchApi: typeof fetch) {
  const accounts = await discover(fetchApi);
  const account = accounts[0];
  if (!account) throw new Error("No configured account");
  return fetchUsage(account.input as Parameters<typeof fetchUsage>[0], fetchApi);
}

it.each([401, 403])("reports an existing login rejected with HTTP %i", async (status) => {
  const previous = process.env["KIMI_TOKEN"];
  try {
    process.env["KIMI_TOKEN"] = "fixture-rejected-login";
    const report = await fetchUsage(
      { store: "env", locator: "KIMI_TOKEN" },
      async () => new Response(null, { status }),
    );
    expect(report).toEqual({ status: "unavailable", problem: { kind: "rejected", status } });
  } finally {
    if (previous === undefined) delete process.env["KIMI_TOKEN"];
    else process.env["KIMI_TOKEN"] = previous;
  }
});

it("does not invent a weekly duration for unnamed top-level usage", async () => {
  const directory = mkdtempSync(join(tmpdir(), "kimi-period-"));
  try {
    const locator = join(directory, "auth.json");
    writeFileSync(locator, JSON.stringify({ access_token: "fixture" }));
    const report = await fetchUsage({ store: "file", locator }, async () =>
      Response.json({ usage: { limit: "100", remaining: "74" } }),
    );
    expect(report).toMatchObject({
      status: "available",
      windows: [{ id: "coding_usage", label: "Usage limit" }],
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("does not infer a duration from an unfamiliar time-unit name containing HOUR", async () => {
  const directory = mkdtempSync(join(tmpdir(), "kimi-unit-"));
  try {
    const locator = join(directory, "auth.json");
    writeFileSync(locator, JSON.stringify({ access_token: "fixture" }));
    const report = await fetchUsage({ store: "file", locator }, async () =>
      Response.json({
        limits: [
          {
            window: { duration: 2, timeUnit: "TIME_UNIT_NOT_HOUR" },
            detail: { limit: "100", used: "11" },
          },
        ],
      }),
    );
    expect(report).toMatchObject({ status: "available", windows: [{ label: "Limit 1" }] });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("session discovery", () => {
  it.each(["kimi-for-coding/k2p5", "kimi/k2p5"])(
    "discovers Kimi accounts for OpenCode model %s",
    async (model) => {
      const dir = mkdtempSync(join(tmpdir(), "kimi-session-"));
      const previous = process.env["KIMI_TOKEN"];
      try {
        process.env["KIMI_TOKEN"] = "session-kimi-token";
        expect(
          await discoverSession({
            kind: "session",
            provider: "opencode",
            model,
            env: { HOME: dir, KIMI_TOKEN: "session-kimi-token" },
          }),
        ).toEqual([{ key: "default", input: { store: "env", locator: "KIMI_TOKEN" } }]);
        expect(
          await discoverSession({
            kind: "session",
            provider: "opencode",
            model: "openai/gpt-5.4",
            env: { HOME: dir, KIMI_TOKEN: "session-kimi-token" },
          }),
        ).toEqual([]);
      } finally {
        if (previous === undefined) delete process.env["KIMI_TOKEN"];
        else process.env["KIMI_TOKEN"] = previous;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

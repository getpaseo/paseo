import { UsageSourceRegistry } from "../../../packages/server/src/server/plugins/usage-sources/index.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { fetchUsage, discover } from "./usage.js";

import { inputSchema, type CodexUsageInput } from "../shared/input.js";

function authInput(directory: string): CodexUsageInput {
  return { route: { store: "codex", path: join(directory, "auth.json") } };
}

let fixtureHome: string;
beforeEach(async () => {
  fixtureHome = await mkdtemp(join(tmpdir(), "usage-codex-default-"));
  process.env["CODEX_HOME"] = fixtureHome;
  await writeAuth("fixture-supplied");
});

async function writeAuth(accessToken: string, accountId?: string) {
  await writeFile(
    join(fixtureHome, "auth.json"),
    JSON.stringify({ tokens: { access_token: accessToken, account_id: accountId } }),
  );
}

const originalHome = process.env["CODEX_HOME"];
afterEach(async () => {
  await rm(fixtureHome, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env["CODEX_HOME"];
  else process.env["CODEX_HOME"] = originalHome;
});

function response(headers: HeadersInit, accountId?: string): Promise<Response> {
  const request = new Headers(headers);
  expect(request.get("Authorization")).toMatch(/^Bearer fixture-/);
  expect(request.get("ChatGPT-Account-Id")).toBe(accountId ?? null);
  return Promise.resolve(
    new Response(
      JSON.stringify({
        plan_type: "plus",
        rate_limit: {
          primary_window: { used_percent: 30, limit_window_seconds: 18000, reset_at: 1700000000 },
        },
      }),
      { status: 200 },
    ),
  );
}

test("explicit route reads Codex auth and preserves the usage request", async () => {
  const home = await mkdtemp(join(tmpdir(), "usage-codex-"));
  try {
    process.env["CODEX_HOME"] = home;
    await writeFile(
      join(home, "auth.json"),
      JSON.stringify({
        tokens: { access_token: "fixture-default", account_id: "account-default" },
      }),
    );
    const report = await fetchUsage(authInput(home), (_url, init) =>
      response(init?.headers ?? {}, "account-default"),
    );
    expect(report).toMatchObject({
      status: "available",
      planLabel: "plus",
      windows: [{ id: "five_hour", usedPct: 30 }],
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("discovery input requires a route and rejects raw credentials", () => {
  for (const input of [
    { codexHome: "/unused" },
    { accessToken: "unused" },
    { accessToken: "unused", accountId: "unused" },
  ]) {
    expect(inputSchema.safeParse(input).success).toBe(false);
  }
  expect(() => inputSchema.parse({})).toThrow();
});

test("discovery returns a key when fetch finds Codex token credentials", async () => {
  await writeAuth("fixture-supplied", "account-supplied");
  await fetchUsage(authInput(fixtureHome), (_url, init) =>
    response(init?.headers ?? {}, "account-supplied"),
  );
  expect(await accountFor(authInput(fixtureHome))).toEqual({ key: "account-supplied" });
});

test("coerces credit balance and marks a 96 percent window dangerous", async () => {
  const report = await fetchUsage(
    authInput(fixtureHome),
    async () =>
      new Response(
        JSON.stringify({
          rate_limit: {
            primary_window: { used_percent: 12, limit_window_seconds: 18000 },
            secondary_window: { used_percent: 96, limit_window_seconds: 604800 },
          },
          credits: { balance: "0" },
        }),
        { status: 200 },
      ),
  );
  expect(report.windows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "five_hour", tone: "ok" }),
      expect.objectContaining({ id: "weekly", tone: "danger" }),
    ]),
  );
  expect(report.balances).toEqual([
    expect.objectContaining({ remaining: 0, unit: "credits", tone: "danger" }),
  ]);
});

test.each([null, "", "   ", undefined])(
  "omits credits balance when reported as %j instead of coercing to zero",
  async (balance) => {
    const report = await fetchUsage(authInput(fixtureHome), async () =>
      Response.json({
        plan_type: "business",
        spend_control: {
          individual_limit: { used_percent: 1, remaining_percent: 99, reset_at: 1795996800 },
        },
        credits: { balance },
      }),
    );

    expect(report).toMatchObject({
      status: "available",
      planLabel: "business",
      windows: [expect.objectContaining({ id: "individual_limit", usedPct: 1 })],
      balances: [],
    });
  },
);

test("does not coerce null window metrics to zero or Unix epoch", async () => {
  const report = await fetchUsage(authInput(fixtureHome), async () =>
    Response.json({
      rate_limit: {
        primary_window: { used_percent: null, reset_at: null, limit_window_seconds: 18000 },
      },
      credits: { balance: "12.5" },
    }),
  );

  expect(report.windows).toEqual([
    expect.objectContaining({ id: "five_hour", usedPct: null, resetsAt: null }),
  ]);
  expect(report.balances).toEqual([
    expect.objectContaining({ id: "credits", remaining: 12.5, unit: "credits", tone: "ok" }),
  ]);
});

test("reports enterprise individual spend limit percentage and reset", async () => {
  const report = await fetchUsage(authInput(fixtureHome), async () =>
    Response.json({
      plan_type: "enterprise",
      spend_control: {
        individual_limit: { used_percent: 5, remaining_percent: 95, reset_at: 1795996800 },
      },
    }),
  );

  expect(report).toMatchObject({
    planLabel: "enterprise",
    windows: [
      expect.objectContaining({
        id: "individual_limit",
        label: "Individual spend limit",
        summary: true,
        usedPct: 5,
        remainingPct: 95,
        resetsAt: new Date(1795996800 * 1000).toISOString(),
      }),
    ],
  });
});

test.each([
  [{ used_percent: 5 }, 5, 95],
  [{ remaining_percent: 95 }, 5, 95],
  [{ used_percent: 5, remaining_percent: 90 }, 5, 90],
  [{ used_percent: 110 }, 110, 0],
])(
  "completes individual spending percentages for %j",
  async (individual_limit, usedPct, remainingPct) => {
    const report = await fetchUsage(authInput(fixtureHome), async () =>
      Response.json({ spend_control: { individual_limit } }),
    );
    expect(report).toMatchObject({
      status: "available",
      windows: [expect.objectContaining({ id: "individual_limit", usedPct, remainingPct })],
    });
  },
);

const businessIndividualLimit = {
  unit: "credit",
  used: "2500",
  limit: "250000",
  remaining: "247500",
  used_percent: 1,
  remaining_percent: 99,
  reset_at: 1795996800,
};

async function usageWith(body: unknown) {
  return fetchUsage(authInput(fixtureHome), async () => Response.json(body));
}

test("reports the Business individual limit as a window and a spend credits balance", async () => {
  const report = await usageWith({
    plan_type: "business",
    spend_control: { individual_limit: businessIndividualLimit },
  });

  expect(report.status).toBe("available");
  if (report.status !== "available") return;
  expect(report.windows).toEqual([
    expect.objectContaining({
      id: "individual_limit",
      label: "Individual spend limit",
      usedPct: 1,
    }),
  ]);
  expect(report.balances).toEqual([
    {
      id: "individual_limit_credits",
      label: "Spend credits",
      shortLabel: "spend",
      used: 2500,
      remaining: 247500,
      limit: 250000,
      unit: "credits",
      tone: "ok",
    },
  ]);
  expect(report.balances?.[0]).not.toHaveProperty("resetsAt");
});

test("derives remaining spend credits from used and limit", async () => {
  const report = await usageWith({
    spend_control: { individual_limit: { unit: "credits", used: 260000, limit: 250000 } },
  });

  expect(report).toMatchObject({
    balances: [
      expect.objectContaining({ used: 260000, remaining: 0, limit: 250000, tone: "danger" }),
    ],
  });
});

test.each(["Credit", "CREDITS", " credits "])("recognizes the %j unit", async (unit) => {
  const report = await usageWith({
    spend_control: { individual_limit: { ...businessIndividualLimit, unit } },
  });
  expect(report).toMatchObject({ balances: [expect.objectContaining({ unit: "credits" })] });
});

test("reports a usd individual limit only when the unit says usd", async () => {
  const report = await usageWith({
    spend_control: { individual_limit: { ...businessIndividualLimit, unit: "usd" } },
  });
  expect(report).toMatchObject({
    balances: [
      expect.objectContaining({ id: "individual_limit_usd", label: "Spend limit", unit: "usd" }),
    ],
  });
});

test.each([undefined, null, "", "tokens", "points", "constructor", "__proto__", "toString"])(
  "omits the spend balance when the unit is %j",
  async (unit) => {
    const report = await usageWith({
      spend_control: { individual_limit: { ...businessIndividualLimit, unit } },
    });
    expect(report).toMatchObject({
      windows: [expect.objectContaining({ id: "individual_limit" })],
      balances: [],
    });
  },
);

test("omits the spend balance when used, limit, and remaining are all missing", async () => {
  const report = await usageWith({
    spend_control: {
      individual_limit: {
        unit: "credit",
        used: null,
        limit: "",
        remaining: null,
        used_percent: 1,
      },
    },
  });
  expect(report).toMatchObject({ balances: [] });
});

test("keeps the prepaid credits balance next to the spend credits balance", async () => {
  const report = await usageWith({
    spend_control: { individual_limit: businessIndividualLimit },
    credits: { balance: "12.5" },
  });
  expect(report).toMatchObject({
    balances: [
      expect.objectContaining({ id: "credits", remaining: 12.5 }),
      expect.objectContaining({ id: "individual_limit_credits", used: 2500 }),
    ],
  });
});

test("keeps the windows when the spend amounts or unit are unreadable", async () => {
  const report = await usageWith({
    spend_control: {
      individual_limit: {
        unit: 5,
        used: "abc",
        limit: "unlimited",
        remaining: {},
        used_percent: 1,
      },
    },
  });
  expect(report).toMatchObject({
    windows: [expect.objectContaining({ id: "individual_limit", usedPct: 1 })],
    balances: [],
  });
});

test.each([false, true, [], [5]])("does not read %j as an amount", async (value) => {
  const report = await usageWith({
    plan_type: "business",
    spend_control: {
      individual_limit: { unit: "credit", used: value, limit: value, remaining: value },
    },
    credits: { balance: value },
  });
  expect(report).toMatchObject({ status: "available", balances: [] });
});

test("keeps the spend credits balance when only the limit is unreadable", async () => {
  const report = await usageWith({
    spend_control: { individual_limit: { unit: "credit", used: "2500", limit: "unlimited" } },
  });
  expect(report).toMatchObject({
    balances: [expect.objectContaining({ id: "individual_limit_credits", used: 2500 })],
  });
});

test.each(["+5", ".5", "5."])("accepts the numeric string %j", async (value) => {
  const report = await usageWith({
    spend_control: { individual_limit: { used_percent: value } },
  });
  expect(report).toMatchObject({
    windows: [expect.objectContaining({ id: "individual_limit", usedPct: Number(value) })],
  });
});

test("omits individual spend limit without a percentage", async () => {
  const report = await fetchUsage(authInput(fixtureHome), async () =>
    Response.json({ spend_control: { individual_limit: { reset_at: 1795996800 } } }),
  );
  expect(report.windows).toEqual([]);
});

test("summarizes the session and weekly windows by default, not code review", async () => {
  const report = await fetchUsage(
    authInput(fixtureHome),
    async () =>
      new Response(
        JSON.stringify({
          rate_limit: {
            primary_window: { used_percent: 12, limit_window_seconds: 18000 },
            secondary_window: { used_percent: 40, limit_window_seconds: 604800 },
          },
          code_review_rate_limit: { primary_window: { used_percent: 5 } },
        }),
        { status: 200 },
      ),
  );
  expect(report.windows.map((window) => [window.id, window.summary ?? false])).toEqual([
    ["five_hour", true],
    ["weekly", true],
    ["code_review:unknown_primary", false],
  ]);
});

test("HTML usage body is an error", async () => {
  await expect(
    fetchUsage(authInput(fixtureHome), async () => new Response("<html>Login</html>")),
  ).rejects.toThrow("Codex usage API returned HTML");
});

test("401 leaves auth.json byte for byte unchanged and makes no refresh request", async () => {
  const home = await mkdtemp(join(tmpdir(), "usage-codex-"));
  try {
    process.env["CODEX_HOME"] = home;
    const authPath = join(home, "auth.json");
    const before = JSON.stringify({
      OPENAI_API_KEY: null,
      tokens: {
        id_token: "fixture-id",
        access_token: "fixture-stale",
        refresh_token: "fixture-refresh",
        account_id: "fixture-account",
      },
      last_refresh: "2026-07-04T20:35:00Z",
    });
    await writeFile(authPath, before);
    let calls = 0;
    const report = await fetchUsage(authInput(home), async (url) => {
      expect(String(url)).toBe("https://chatgpt.com/backend-api/wham/usage");
      calls++;
      return new Response(null, { status: 401 });
    });
    expect(report.status).toBe("unavailable");
    expect(calls).toBe(1);
    expect(await readFile(authPath, "utf8")).toBe(before);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("auth account claim survives token rotation", async () => {
  const token = (suffix: string) =>
    `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "work-id" }, suffix })).toString("base64url")}.signature`;
  await writeAuth(token("first"));
  expect(await accountFor(authInput(fixtureHome))).toEqual({ key: "work-id" });
  await writeAuth(token("second"));
  expect(await accountFor(authInput(fixtureHome))).toEqual({ key: "work-id" });
  await writeAuth("opaque-token");
  expect(await accountFor(authInput(fixtureHome))).toEqual({
    key: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
});

test("discovery reads an email label from auth id_token when access token has no profile", async () => {
  const home = await mkdtemp(join(tmpdir(), "usage-codex-label-"));
  try {
    process.env["CODEX_HOME"] = home;
    const idToken = `header.${Buffer.from(JSON.stringify({ email: "id-owner@example.test" })).toString("base64url")}.signature`;
    await writeFile(
      join(home, "auth.json"),
      JSON.stringify({
        tokens: { account_id: "account-id", access_token: "opaque-token", id_token: idToken },
      }),
    );
    expect(await accountFor(authInput(home))).toEqual({
      key: "account-id",
      label: "id-owner@example.test",
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("discovers a Pi OAuth login independently of the CLI login", async () => {
  const directory = await mkdtemp(join(tmpdir(), "usage-pi-discovery-"));
  try {
    await mkdir(join(directory, ".pi", "agent"), { recursive: true });
    await writeFile(
      join(directory, ".pi", "agent", "auth.json"),
      JSON.stringify({
        "openai-codex": { type: "oauth", access: "fixture-pi", accountId: "pi-account" },
      }),
    );
    const inputs = await discover(
      { kind: "global" },
      { home: directory, env: {}, platform: "linux" },
    );
    expect(inputs.map((account) => account.input)).toContainEqual({
      route: { store: "pi", path: join(directory, ".pi", "agent", "auth.json") },
      accountKey: "pi-account",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function accountFor(input: CodexUsageInput) {
  const accounts = await discover(
    { kind: "global" },
    {
      home: fixtureHome,
      env: {
        CODEX_HOME:
          input.route.store === "codex"
            ? (await import("node:path")).dirname(input.route.path)
            : fixtureHome,
      },
      platform: "linux",
    },
  );
  const account = accounts.find(
    (candidate) =>
      JSON.stringify(inputSchema.parse(candidate.input).route) === JSON.stringify(input.route),
  );
  if (!account) throw new Error("Expected discovered login");
  return { key: account.key, ...(account.label ? { label: account.label } : {}) };
}

test.each(["empty home", "unrelated files"])(
  "discovers no Codex accounts in %s",
  async (scenario) => {
    const home = await mkdtemp(join(tmpdir(), "codex-no-login-"));
    try {
      if (scenario === "unrelated files") await writeFile(join(home, "unrelated.json"), "{}");
      expect(await discover({ kind: "global" }, { home, env: {}, platform: "linux" })).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.each([401, 403])("reports a Codex login rejected with HTTP %i", async (status) => {
  expect(
    await fetchUsage(authInput(fixtureHome), async () => new Response(null, { status })),
  ).toEqual({ status: "unavailable", problem: { kind: "rejected", status, refreshedBy: "codex" } });
});

// Issue #4165: the primary slot contains the only weekly window.
test("names a seven-day-only primary window from its reported duration", async () => {
  const report = await fetchUsage(authInput(fixtureHome), async () =>
    Response.json({
      rate_limit: {
        primary_window: { used_percent: 1, limit_window_seconds: 604800 },
        secondary_window: null,
      },
    }),
  );
  expect(report).toMatchObject({
    status: "available",
    windows: [{ id: "weekly", label: "Weekly", shortLabel: "wk", usedPct: 1 }],
  });
});

test("reports every named additional limit with its own duration identity", async () => {
  const report = await fetchUsage(authInput(fixtureHome), async () =>
    Response.json({
      additional_rate_limits: [
        {
          limit_name: "GPT-5.3-Codex-Spark",
          metered_feature: "codex_bengalfox",
          rate_limit: {
            primary_window: { used_percent: 0, limit_window_seconds: 18000 },
            secondary_window: { used_percent: 0, limit_window_seconds: 604800 },
          },
        },
        {
          limit_name: "Another limit",
          metered_feature: "another",
          rate_limit: {
            primary_window: { used_percent: 4, limit_window_seconds: 7200 },
          },
        },
      ],
    }),
  );
  expect(report).toMatchObject({
    status: "available",
    windows: [
      {
        id: "limit:codex_bengalfox:five_hour",
        label: "GPT-5.3-Codex-Spark · 5-hour",
        shortLabel: "GPT-5.3-Codex-Spark 5h",
      },
      {
        id: "limit:codex_bengalfox:weekly",
        label: "GPT-5.3-Codex-Spark · Weekly",
        shortLabel: "GPT-5.3-Codex-Spark wk",
      },
      { id: "limit:another:7200s", label: "Another limit · 2-hour" },
    ],
  });
});

test("a weekly pin means weekly after the provider moves it between slots", async () => {
  const { resolvePinnedUsage } = await import("../../../packages/app/src/usage/pinned.js");
  const { DEFAULT_USAGE_PREFERENCES } =
    await import("../../../packages/app/src/usage/preferences.js");
  const preferences = {
    ...DEFAULT_USAGE_PREFERENCES,
    pins: [{ sourceId: "codex", windowId: "weekly" }],
  };
  for (const primaryWeekly of [false, true]) {
    const weekly = { used_percent: 11, limit_window_seconds: 604800 };
    const report = await fetchUsage(authInput(fixtureHome), async () =>
      Response.json({
        rate_limit: {
          primary_window: primaryWeekly ? weekly : { used_percent: 4, limit_window_seconds: 18000 },
          secondary_window: primaryWeekly ? null : weekly,
        },
      }),
    );
    const entry = {
      id: "codex:account",
      sourceId: "codex",
      sourceLabel: "Codex",
      account: { key: "account" },
      fetchedAt: "2026-10-02T00:00:00Z",
      report,
    };
    expect(resolvePinnedUsage([entry], preferences)).toMatchObject([
      { values: [{ key: "codex:account/weekly", valueText: "11%", shortLabel: "wk" }] },
    ]);
    // The old slot ID is ambiguous: do not silently retarget a saved Session pin.
    expect(
      resolvePinnedUsage([entry], {
        ...preferences,
        pins: [{ sourceId: "codex", windowId: "session" }],
      }),
    ).toEqual([]);
  }
});

test("unknown lengths and code review never get a duration from their slot", async () => {
  const report = await fetchUsage(authInput(fixtureHome), async () =>
    Response.json({
      rate_limit: {
        primary_window: { used_percent: 11 },
        secondary_window: { used_percent: 22, limit_window_seconds: null },
      },
      code_review_rate_limit: {
        primary_window: { used_percent: 3, limit_window_seconds: 604800 },
        secondary_window: { used_percent: 4, limit_window_seconds: 18000 },
      },
    }),
  );
  expect(report).toMatchObject({
    windows: [
      { id: "unknown_primary", label: "Primary limit", shortLabel: "" },
      { id: "unknown_secondary", label: "Secondary limit", shortLabel: "" },
      { id: "code_review:weekly", label: "Code review · Weekly", shortLabel: "Code review wk" },
      { id: "code_review:five_hour", label: "Code review · 5-hour", shortLabel: "Code review 5h" },
    ],
  });
});

test("session discovery isolates CODEX_HOME and excludes foreign routes", async () => {
  const home = await mkdtemp(join(tmpdir(), "codex-session-scope-"));
  try {
    await writeFile(
      join(home, "auth.json"),
      JSON.stringify({ tokens: { access_token: "session-token", account_id: "session-account" } }),
    );
    const scope = {
      kind: "session" as const,
      provider: "codex",
      env: { HOME: home, CODEX_HOME: home },
    };
    const accounts = await discover(scope, { home: "/unused-default-home", env: {} });
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.input).toEqual({ ...authInput(home), accountKey: "session-account" });
    expect(
      await discover({ ...scope, env: { ...scope.env, OPENAI_BASE_URL: "https://other.test" } }),
    ).toEqual([]);
    expect(await discover({ ...scope, provider: "claude" })).toEqual([]);
    expect(
      await discover({ ...scope, env: { HOME: home, CODEX_HOME: join(home, "missing") } }),
    ).toEqual([]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("#6155: real Codex and OpenCode stores share an account but keep agent failures separate", async () => {
  await writeAuth("fixture-codex", "same-account");
  const data = join(fixtureHome, "data");
  await mkdir(join(data, "opencode"), { recursive: true });
  await writeFile(
    join(data, "opencode", "auth.json"),
    JSON.stringify({
      openai: { type: "oauth", access: "fixture-opencode", accountId: "same-account", expires: 0 },
    }),
  );
  const env = { HOME: fixtureHome, CODEX_HOME: fixtureHome, XDG_DATA_HOME: data };
  const lookup = { home: fixtureHome, env, platform: "linux" as const, now: () => 1_000 };
  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
    hasAgent: (id) => id === "agent",
    usageSession: () => ({ provider: "codex", env, sessionKey: "launch" }),
  });
  registry.register({
    id: "codex",
    label: "Codex",
    discover: (scope) => discover(scope, lookup),
    fetch: (input) =>
      fetchUsage(inputSchema.parse(input), async () => new Response(null, { status: 401 }), lookup),
  });
  const [host] = await registry.listReports();
  expect(host?.loginErrors).toEqual([
    {
      harness: "Codex",
      report: {
        status: "unavailable",
        problem: { kind: "rejected", status: 401, refreshedBy: "codex" },
      },
    },
    {
      harness: "OpenCode",
      report: {
        status: "unavailable",
        problem: {
          kind: "expired",
          expiresAt: "1970-01-01T00:00:00.000Z",
          refreshedBy: "opencode",
        },
      },
    },
  ]);
  const [agent] = await registry.listReports({ agentId: "agent" });
  expect(agent?.report).toEqual({
    status: "unavailable",
    problem: { kind: "rejected", status: 401, refreshedBy: "codex" },
  });
  expect(agent?.loginErrors).toEqual([host!.loginErrors![0]]);
});

test("OpenCode v2 database login reports usage while the v1 file login expired and follows account switches", async () => {
  const directory = await mkdtemp(join(tmpdir(), "usage-opencode-v2-"));
  try {
    const data = join(directory, "data");
    const dbPath = join(data, "opencode", "opencode.db");
    await mkdir(join(data, "opencode"), { recursive: true });
    await writeFile(
      join(data, "opencode", "auth.json"),
      JSON.stringify({ openai: { type: "oauth", access: "fixture-expired", expires: 500 } }),
    );
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(
      "CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT, connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER)",
    );
    const insert = db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    insert.run(
      "cred_a",
      "openai",
      "OpenAI A",
      JSON.stringify({
        type: "oauth",
        access: "fixture-db-a",
        expires: 2000,
        metadata: { accountID: "account-a" },
      }),
      null,
      "chatgpt-headless",
      1,
      1,
      1,
    );
    insert.run(
      "cred_b",
      "openai",
      "OpenAI B",
      JSON.stringify({
        type: "oauth",
        access: "fixture-db-b",
        expires: 2000,
        metadata: { accountID: "account-b" },
      }),
      null,
      "chatgpt-headless",
      0,
      2,
      2,
    );
    db.close();

    const env = { HOME: directory, XDG_DATA_HOME: data };
    const lookup = { home: directory, env, platform: "linux" as const, now: () => 1_000 };
    const fetchApi: typeof fetch = async (_url, init) => {
      const token = new Headers(init?.headers).get("Authorization");
      const used = token === "Bearer fixture-db-b" ? 64 : 18;
      return Response.json({
        plan_type: "plus",
        rate_limit: { primary_window: { used_percent: used, limit_window_seconds: 18000 } },
      });
    };
    const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
      hasAgent: (id) => id === "opencode-agent",
      usageSession: () => ({
        provider: "opencode",
        model: "openai/gpt-5.4",
        env,
        sessionKey: "v2-session",
      }),
    });
    registry.register({
      id: "codex",
      label: "Codex",
      discover: (scope) => discover(scope, lookup),
      fetch: (input) => fetchUsage(inputSchema.parse(input), fetchApi, lookup),
    });

    const first = await registry.listReports({ agentId: "opencode-agent" });
    expect(first).toHaveLength(1);
    expect(first[0]?.id).toBe("codex:account-a");
    expect(first[0]?.report.status).toBe("available");
    expect(first[0]?.report.windows[0]?.usedPct).toBe(18);

    // Switch the active login in opencode.db while keeping row A present (inactive).
    const switcher = new DatabaseSync(dbPath);
    switcher.exec("UPDATE credential SET active = 0 WHERE id = 'cred_a'");
    switcher.exec("UPDATE credential SET active = 1 WHERE id = 'cred_b'");
    switcher.close();

    const switched = await registry.listReports({ agentId: "opencode-agent", forceRefresh: true });
    expect(switched).toHaveLength(1);
    expect(switched[0]?.id).toBe("codex:account-b");
    expect(switched[0]?.report.status).toBe("available");
    expect(switched[0]?.report.windows[0]?.usedPct).toBe(64);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("suppresses local Codex credentials for env-token overrides and wrapper commands while keeping custom CODEX_HOME profiles", async () => {
  const home = await mkdtemp(join(tmpdir(), "codex-wrapper-guard-"));
  const defaultDir = join(home, ".codex");
  const customDir = join(home, "work-codex");
  try {
    await mkdir(defaultDir, { recursive: true });
    await mkdir(customDir, { recursive: true });
    await writeFile(
      join(defaultDir, "auth.json"),
      JSON.stringify({ tokens: { access_token: "default-token", account_id: "default-acct" } }),
    );
    await writeFile(
      join(customDir, "auth.json"),
      JSON.stringify({ tokens: { access_token: "work-token", account_id: "work-acct" } }),
    );
    const lookup = { home, env: { HOME: home }, platform: "linux" as const };

    // Legitimate custom CODEX_HOME with custom binary path still works.
    expect(
      await discover(
        {
          kind: "session",
          provider: "codex",
          env: { HOME: home, CODEX_HOME: customDir },
          launch: {
            command: "/opt/codex-nightly/codex",
            args: [],
            env: { HOME: home, CODEX_HOME: customDir },
          },
        },
        lookup,
      ),
    ).toEqual([expect.objectContaining({ key: "work-acct" })]);

    // Exporting OPENAI_API_KEY alone does not override Codex ChatGPT login in auth.json.
    expect(
      await discover(
        {
          kind: "session",
          provider: "codex",
          env: { HOME: home, OPENAI_API_KEY: "sk-openai-key" },
          launch: {
            command: "codex",
            args: [],
            env: { HOME: home, OPENAI_API_KEY: "sk-openai-key" },
          },
        },
        lookup,
      ),
    ).toEqual([expect.objectContaining({ key: "default-acct" })]);
    expect(
      await discover(
        {
          kind: "global",
          launch: {
            command: "codex",
            args: [],
            env: { HOME: home, OPENAI_API_KEY: "sk-openai-key" },
          },
        },
        { ...lookup, env: { HOME: home, OPENAI_API_KEY: "sk-openai-key" } },
      ),
    ).toEqual([expect.objectContaining({ key: "default-acct" })]);

    // Session scope suppresses local disk fallback for Codex login env overrides and wrappers,
    // including when overrides arrive via scope.launch.env while scope.env is sanitized.
    for (const override of [
      { env: { CODEX_API_KEY: "sk-codex-key" } },
      { env: { CODEX_ACCESS_TOKEN: "at-codex-token" } },
      { env: { OPENAI_BASE_URL: "https://proxy.example.test/v1" } },
      {
        env: { OPENAI_BASE_URL: "https://proxy.example.test/v1", OPENAI_API_KEY: "sk-openai-key" },
      },
      {
        launch: {
          command: "codex",
          args: [],
          env: { HOME: home, CODEX_HOME: customDir, CODEX_API_KEY: "sk-codex-key" },
        },
      },
      {
        launch: {
          command: "codex",
          args: [],
          env: { HOME: home, CODEX_HOME: customDir, CODEX_ACCESS_TOKEN: "at-codex-token" },
        },
      },
      {
        launch: {
          command: "codex",
          args: [],
          env: {
            HOME: home,
            CODEX_HOME: customDir,
            OPENAI_BASE_URL: "https://proxy.example.test/v1",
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
          command: "/usr/local/bin/codex-proxy-wrapper",
          args: [],
          env: { HOME: home, CODEX_HOME: customDir },
        },
      },
    ]) {
      expect(
        await discover(
          {
            kind: "session",
            provider: "codex",
            env: { HOME: home, ...override.env },
            ...(override.launch ? { launch: override.launch } : {}),
          },
          lookup,
        ),
      ).toEqual([]);
    }

    // Global scope suppresses local Codex credentials for wrapper commands and Codex login env overrides.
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
      ),
    ).toEqual([]);
    for (const envOverride of [
      { CODEX_API_KEY: "sk-codex-key" },
      { CODEX_ACCESS_TOKEN: "at-codex-token" },
      { OPENAI_BASE_URL: "https://proxy.example.test/v1" },
    ]) {
      expect(
        await discover(
          {
            kind: "global",
            launch: {
              command: "codex",
              args: [],
              env: { HOME: home, ...envOverride },
            },
          },
          lookup,
        ),
      ).toEqual([]);
      expect(
        await discover({ kind: "global" }, { ...lookup, env: { HOME: home, ...envOverride } }),
      ).toEqual([]);
    }

    // #11529: harmless flags on stock codex (e.g. --search, --no-alt-screen, -C) keep local usage auth.
    for (const launch of [
      { command: "codex", args: ["--search"], env: { HOME: home } },
      {
        command: "C:\\Users\\alice\\.local\\bin\\codex.exe",
        args: ["--no-alt-screen", "-C", home],
        env: { HOME: home },
      },
      {
        command: "/opt/codex-nightly/codex",
        args: ["--enable", "fast_mode", "--model", "gpt-5.4"],
        env: { HOME: home },
      },
    ]) {
      expect(
        await discover({ kind: "session", provider: "codex", env: { HOME: home }, launch }, lookup),
      ).toEqual([expect.objectContaining({ key: "default-acct" })]);
      expect(await discover({ kind: "global", launch }, lookup)).toEqual([
        expect.objectContaining({ key: "default-acct" }),
      ]);
    }

    // Stock codex with account/config/provider-switching flags remains isolated.
    for (const args of [
      ["-c", "model_provider=azure"],
      ["-cmodel_provider=azure"],
      ["--config", "openai_base_url=https://proxy.example.test/v1"],
      ["--config=profile=work"],
      ["-p", "work"],
      ["-pwork"],
      ["--profile", "work"],
      ["--profile=work"],
      ["--oss"],
      ["--local-provider", "ollama"],
      ["--remote", "ws://127.0.0.1:9000"],
      ["--remote-auth-token-env", "REMOTE_TOKEN"],
      ["--startup-sign-out"],
    ]) {
      const launch = { command: "codex", args, env: { HOME: home } };
      expect(
        await discover({ kind: "session", provider: "codex", env: { HOME: home }, launch }, lookup),
      ).toEqual([]);
      expect(await discover({ kind: "global", launch }, lookup)).toEqual([]);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("configured pi session scopes without a selected model discover tilde PI_CODING_AGENT_DIR accounts", async () => {
  const home = await mkdtemp(join(tmpdir(), "usage-codex-pi-tilde-"));
  try {
    await mkdir(join(home, "pi-work"), { recursive: true });
    await writeFile(
      join(home, "pi-work", "auth.json"),
      JSON.stringify({
        "openai-codex": { type: "oauth", access: "pi-codex-token", accountId: "pi-codex-acct" },
      }),
    );
    const lookup = { home: "/unused-default-home", env: {}, platform: "linux" as const };
    const env = { HOME: home, PI_CODING_AGENT_DIR: "~/pi-work" };

    expect(await discover({ kind: "session", provider: "pi", env }, lookup)).toEqual([
      expect.objectContaining({
        key: "pi-codex-acct",
        provider: "pi",
        input: {
          route: { store: "pi", path: join(home, "pi-work", "auth.json") },
          accountKey: "pi-codex-acct",
        },
      }),
    ]);
    expect(
      await discover(
        { kind: "session", provider: "pi", model: "anthropic/claude-opus-4-6", env },
        lookup,
      ),
    ).toEqual([]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

function jwt(payload: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
}

function seatToken(input: {
  accountId: string;
  userId: string;
  email?: string;
  extra?: Record<string, unknown>;
}): string {
  return jwt({
    "https://api.openai.com/auth": {
      chatgpt_account_id: input.accountId,
      chatgpt_user_id: input.userId,
    },
    ...(input.email ? { "https://api.openai.com/profile": { email: input.email } } : {}),
    ...input.extra,
  });
}

async function writeCodexAuth(
  dir: string,
  tokens: { access_token: string; account_id?: string; id_token?: string },
) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "auth.json"), JSON.stringify({ tokens }));
}

function createCodexRegistryFixture(options: {
  home: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  hostProviders?: Array<{ id: string; provider: string; label: string }>;
  environments?: Array<{
    id: string;
    provider: string;
    label: string;
    env: Record<string, string>;
    managedDirPath?: string;
  }>;
  hasAgent?: (id: string) => boolean;
  usageSession?: (id: string) => {
    sessionKey: string;
    provider: string;
    env: Record<string, string>;
  } | null;
  fetchApi?: typeof fetch;
}) {
  const lookup = {
    home: options.home,
    env: options.env ?? { HOME: options.home },
    platform: "linux" as const,
    ...(options.now ? { now: options.now } : {}),
  };
  const fetchApi =
    options.fetchApi ?? (async () => Response.json({ plan_type: "business", rate_limit: {} }));
  const registry = new UsageSourceRegistry(Date.now, 300_000, undefined, {
    hasAgent: options.hasAgent ?? (() => false),
    usageSession: options.usageSession ?? (() => null),
    usageProviders: async () => ({
      hostProviders: options.hostProviders ?? [],
      environments: options.environments ?? [],
    }),
  });
  registry.register({
    id: "codex",
    label: "Codex",
    provider: "codex",
    providers: ["codex", "opencode", "pi"],
    locatorEnvKeys: ["CODEX_HOME", "OPENCODE_DB", "PI_CODING_AGENT_DIR"],
    discover: (scope) => discover(scope, lookup),
    fetch: (input) => fetchUsage(inputSchema.parse(input), fetchApi, lookup),
  });
  return registry;
}

test("#6977 / #15435: two Codex seats sharing a Business workspace stay separate usage cards with their own providers", async () => {
  const home = await mkdtemp(join(tmpdir(), "codex-business-seats-"));
  const defaultCodexHome = join(home, ".codex");
  const managedCodexHome = join(home, "managed-codex");
  try {
    const seatAToken = seatToken({
      accountId: "ws-business-shared",
      userId: "user-alice",
      email: "alice@company.test",
    });
    const seatBToken = seatToken({
      accountId: "ws-business-shared",
      userId: "user-bob",
      email: "bob@company.test",
    });
    await writeCodexAuth(defaultCodexHome, {
      access_token: seatAToken,
      account_id: "ws-business-shared",
    });
    await writeCodexAuth(managedCodexHome, {
      access_token: seatBToken,
      account_id: "ws-business-shared",
    });

    const registry = createCodexRegistryFixture({
      home,
      hostProviders: [{ id: "codex", provider: "codex", label: "Codex" }],
      environments: [
        {
          id: "codex-copy",
          provider: "codex",
          label: "Codex (Seat B)",
          env: { HOME: home, CODEX_HOME: managedCodexHome },
          managedDirPath: managedCodexHome,
        },
      ],
      fetchApi: async (_url, init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get("ChatGPT-Account-Id")).toBe("ws-business-shared");
        const isAlice = headers.get("Authorization") === `Bearer ${seatAToken}`;
        return Response.json({
          plan_type: isAlice ? "business_premium" : "business",
          rate_limit: {
            primary_window: {
              used_percent: isAlice ? 12 : 74,
              limit_window_seconds: 18000,
            },
          },
        });
      },
    });

    const reports = await registry.listReports();
    expect(reports).toHaveLength(2);

    const alice = reports.find((entry) => entry.id === "codex:user-alice.ws-business-shared");
    const bob = reports.find((entry) => entry.id === "codex:user-bob.ws-business-shared");

    expect(alice).toMatchObject({
      account: { label: "alice@company.test" },
      providerInstances: [{ id: "codex", label: "Codex" }],
      report: {
        status: "available",
        planLabel: "business_premium",
        windows: [expect.objectContaining({ id: "five_hour", usedPct: 12 })],
      },
    });
    expect(bob).toMatchObject({
      account: { label: "bob@company.test" },
      providerInstances: [{ id: "codex-copy", label: "Codex (Seat B)" }],
      report: {
        status: "available",
        planLabel: "business",
        windows: [expect.objectContaining({ id: "five_hour", usedPct: 74 })],
      },
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("targeted refresh after switching to another seat in the same Business workspace never reports the new seat under the old card", async () => {
  const home = await mkdtemp(join(tmpdir(), "codex-business-switch-refresh-"));
  const defaultCodexHome = join(home, ".codex");
  try {
    const seatAToken = seatToken({
      accountId: "ws-business-shared",
      userId: "user-alice",
      email: "alice@company.test",
    });
    const seatBToken = seatToken({
      accountId: "ws-business-shared",
      userId: "user-bob",
      email: "bob@company.test",
    });
    await writeCodexAuth(defaultCodexHome, {
      access_token: seatAToken,
      account_id: "ws-business-shared",
    });

    const fetchedTokens: string[] = [];
    const registry = createCodexRegistryFixture({
      home,
      hostProviders: [{ id: "codex", provider: "codex", label: "Codex" }],
      fetchApi: async (_url, init) => {
        const authHeader = new Headers(init?.headers).get("Authorization") ?? "";
        fetchedTokens.push(authHeader);
        const isAlice = authHeader === `Bearer ${seatAToken}`;
        return Response.json({
          plan_type: isAlice ? "business_premium" : "business",
          rate_limit: {
            primary_window: {
              used_percent: isAlice ? 15 : 88,
              limit_window_seconds: 18000,
            },
          },
        });
      },
    });

    const initial = await registry.listReports();
    expect(initial).toHaveLength(1);
    expect(initial[0]).toMatchObject({
      id: "codex:user-alice.ws-business-shared",
      account: { label: "alice@company.test" },
      report: {
        status: "available",
        windows: [expect.objectContaining({ id: "five_hour", usedPct: 15 })],
      },
    });

    // Sign into seat B in the same CODEX_HOME and Business workspace, then refresh seat A's card by ID.
    await writeCodexAuth(defaultCodexHome, {
      access_token: seatBToken,
      account_id: "ws-business-shared",
    });
    const [refreshed] = await registry.listReports({
      reportIds: ["codex:user-alice.ws-business-shared"],
      forceRefresh: true,
    });

    expect(fetchedTokens).toEqual([`Bearer ${seatAToken}`]);
    expect(refreshed).toMatchObject({
      id: "codex:user-alice.ws-business-shared",
      account: { label: "alice@company.test" },
      report: {
        status: "error",
        error: expect.stringContaining("different account"),
      },
      lastSuccessful: {
        report: {
          status: "available",
          windows: [expect.objectContaining({ id: "five_hour", usedPct: 15 })],
        },
      },
    });

    // Full rediscovery picks up seat B under its own card and quota.
    const rediscovered = await registry.listReports();
    expect(rediscovered).toHaveLength(1);
    expect(rediscovered[0]).toMatchObject({
      id: "codex:user-bob.ws-business-shared",
      account: { label: "bob@company.test" },
      report: {
        status: "available",
        planLabel: "business",
        windows: [expect.objectContaining({ id: "five_hour", usedPct: 88 })],
      },
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("live usage observations route to the matching Business seat without overwriting another seat in the same workspace", async () => {
  const home = await mkdtemp(join(tmpdir(), "codex-business-live-obs-"));
  const defaultCodexHome = join(home, ".codex");
  const managedCodexHome = join(home, "managed-codex");
  try {
    const seatAToken = seatToken({ accountId: "ws-business-shared", userId: "user-alice" });
    const seatBToken = seatToken({ accountId: "ws-business-shared", userId: "user-bob" });
    await writeCodexAuth(defaultCodexHome, {
      access_token: seatAToken,
      account_id: "ws-business-shared",
    });
    await writeCodexAuth(managedCodexHome, {
      access_token: seatBToken,
      account_id: "ws-business-shared",
    });

    const registry = createCodexRegistryFixture({
      home,
      hostProviders: [{ id: "codex", provider: "codex", label: "Codex" }],
      environments: [
        {
          id: "codex-copy",
          provider: "codex",
          label: "Codex (Seat B)",
          env: { HOME: home, CODEX_HOME: managedCodexHome },
        },
      ],
      hasAgent: (id) => id === "agent-bob",
      usageSession: (id) =>
        id === "agent-bob"
          ? {
              sessionKey: "bob-session",
              provider: "codex",
              env: { HOME: home, CODEX_HOME: managedCodexHome },
            }
          : null,
      fetchApi: async (_url, init) => {
        const isAlice = new Headers(init?.headers).get("Authorization") === `Bearer ${seatAToken}`;
        return Response.json({
          plan_type: "business",
          rate_limit: {
            primary_window: { used_percent: isAlice ? 10 : 20, limit_window_seconds: 18000 },
          },
        });
      },
    });

    const pushed: Array<{ id: string; usedPct: number | null | undefined }> = [];
    registry.subscribe((entry) => {
      if (entry.report.status === "available") {
        pushed.push({ id: entry.id, usedPct: entry.report.windows[0]?.usedPct });
      }
    });

    await registry.listReports();
    await registry.observeUsage("agent-bob", {
      sourceId: "codex",
      windows: [{ id: "five_hour", label: "5-hour", usedPct: 85 }],
    });

    expect(pushed).toEqual([{ id: "codex:user-bob.ws-business-shared", usedPct: 85 }]);
    const after = await registry.listReports();
    expect(
      after.find((entry) => entry.id === "codex:user-alice.ws-business-shared")?.report,
    ).toMatchObject({ status: "available", windows: [expect.objectContaining({ usedPct: 10 })] });
    expect(
      after.find((entry) => entry.id === "codex:user-bob.ws-business-shared")?.report,
    ).toMatchObject({ status: "available", windows: [expect.objectContaining({ usedPct: 85 })] });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("same user across two workspaces gets separate cards, while same seat across Codex and OpenCode shares one card", async () => {
  const home = await mkdtemp(join(tmpdir(), "codex-seat-dedup-"));
  const defaultCodexHome = join(home, ".codex");
  const personalCodexHome = join(home, "personal-codex");
  const data = join(home, "data");
  try {
    await mkdir(join(data, "opencode"), { recursive: true });
    await writeCodexAuth(defaultCodexHome, {
      access_token: seatToken({
        accountId: "ws-business",
        userId: "user-alice",
        email: "alice@company.test",
        extra: { harness: "codex" },
      }),
      account_id: "ws-business",
    });
    await writeCodexAuth(personalCodexHome, {
      access_token: seatToken({
        accountId: "ws-personal",
        userId: "user-alice",
        email: "alice@company.test",
      }),
      account_id: "ws-personal",
    });
    await writeFile(
      join(data, "opencode", "auth.json"),
      JSON.stringify({
        openai: {
          type: "oauth",
          access: seatToken({
            accountId: "ws-business",
            userId: "user-alice",
            email: "alice@company.test",
            extra: { harness: "opencode" },
          }),
          accountId: "ws-business",
          expires: 0,
        },
      }),
    );

    const registry = createCodexRegistryFixture({
      home,
      env: { HOME: home, XDG_DATA_HOME: data },
      now: () => 1_000,
      hostProviders: [{ id: "codex", provider: "codex", label: "Codex" }],
      environments: [
        {
          id: "codex-personal",
          provider: "codex",
          label: "Codex (Personal)",
          env: { HOME: home, CODEX_HOME: personalCodexHome },
        },
      ],
      fetchApi: async () => new Response(null, { status: 401 }),
    });

    const reports = await registry.listReports();
    expect(reports.map((entry) => entry.id).sort()).toEqual([
      "codex:user-alice.ws-business",
      "codex:user-alice.ws-personal",
    ]);
    const business = reports.find((entry) => entry.id === "codex:user-alice.ws-business");
    expect(business?.loginErrors).toHaveLength(2);
    expect(business?.loginErrors?.map((item) => item.harness)).toEqual(["Codex", "OpenCode"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("falls back to id_token user_id and deterministically hashes unsafe or overlong claims across stores", async () => {
  const home = await mkdtemp(join(tmpdir(), "codex-user-claim-fallbacks-"));
  const seatADir = join(home, "seat-a");
  const seatBDir = join(home, "seat-b");
  const seatCDir = join(home, "seat-c");
  const seatDDir = join(home, "seat-d");
  const seatDMirrorDir = join(home, "seat-d-mirror");
  const data = join(home, "data");
  try {
    await mkdir(join(data, "opencode"), { recursive: true });
    await writeCodexAuth(seatADir, {
      access_token: "opaque-token",
      account_id: "ws-shared",
      id_token: jwt({ "https://api.openai.com/auth": { user_id: "user-from-id-token" } }),
    });
    await writeCodexAuth(seatBDir, {
      access_token: jwt({ sub: "auth0|seat-b-subject" }),
      account_id: "ws-shared",
    });
    // Same unsafe `sub` + workspace in OpenCode proves hashing keys on (userId, accountId), not route.
    await writeFile(
      join(data, "opencode", "auth.json"),
      JSON.stringify({
        openai: {
          type: "oauth",
          access: jwt({ sub: "auth0|seat-b-subject", harness: "opencode" }),
          accountId: "ws-shared",
        },
      }),
    );
    await writeCodexAuth(seatCDir, {
      access_token: jwt({ sub: "auth0|seat-c-subject" }),
      account_id: "ws-shared",
    });
    const longToken = jwt({
      "https://api.openai.com/auth": {
        chatgpt_user_id: "u".repeat(80),
        chatgpt_account_id: "a".repeat(80),
      },
    });
    await writeCodexAuth(seatDDir, { access_token: longToken });
    await writeCodexAuth(seatDMirrorDir, { access_token: longToken });

    const registry = createCodexRegistryFixture({
      home,
      env: { HOME: home, XDG_DATA_HOME: data },
      environments: [
        {
          id: "codex-a",
          provider: "codex",
          label: "Seat A",
          env: { HOME: home, CODEX_HOME: seatADir },
        },
        {
          id: "codex-b",
          provider: "codex",
          label: "Seat B",
          env: { HOME: home, CODEX_HOME: seatBDir },
        },
        {
          id: "codex-c",
          provider: "codex",
          label: "Seat C",
          env: { HOME: home, CODEX_HOME: seatCDir },
        },
        {
          id: "codex-d",
          provider: "codex",
          label: "Seat D",
          env: { HOME: home, CODEX_HOME: seatDDir },
        },
        {
          id: "codex-d-mirror",
          provider: "codex",
          label: "Seat D Mirror",
          env: { HOME: home, CODEX_HOME: seatDMirrorDir },
        },
      ],
      fetchApi: async () => new Response(null, { status: 401 }),
    });

    const reports = await registry.listReports();
    expect(reports).toHaveLength(4);
    expect(reports.map((entry) => entry.id)).toContain("codex:user-from-id-token.ws-shared");

    const hashedReports = reports.filter(
      (entry) => entry.id !== "codex:user-from-id-token.ws-shared",
    );
    expect(hashedReports).toHaveLength(3);
    expect(new Set(hashedReports.map((entry) => entry.id)).size).toBe(3);
    for (const entry of hashedReports) {
      expect(entry.id).toMatch(/^codex:[a-f0-9]{64}$/);
    }
    const seatB = hashedReports.find((entry) =>
      entry.providerInstances?.some((instance) => instance.id === "codex-b"),
    );
    expect(seatB?.loginErrors?.map((item) => item.harness)).toEqual(["OpenCode", "Seat B"]);
    const seatD = hashedReports.find((entry) =>
      entry.providerInstances?.some((instance) => instance.id === "codex-d"),
    );
    expect(seatD?.providerInstances?.map((instance) => instance.id)).toEqual([
      "codex-d",
      "codex-d-mirror",
    ]);
    expect(seatD?.loginErrors).toHaveLength(2);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

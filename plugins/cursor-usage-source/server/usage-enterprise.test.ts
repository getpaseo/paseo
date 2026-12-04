import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fetchUsage } from "./usage.js";

const USAGE_URL = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage";
const ME_URL = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetMe";

const plainEnterprise = { billingCycleStart: "1793900000000", billingCycleEnd: "1793900000000" };
const pooledEnterprise = {
  billingCycleStart: "1793491200000",
  billingCycleEnd: "1796083200000",
  planUsage: { autoPercentUsed: 0, apiPercentUsed: 0, totalPercentUsed: 0 },
  spendLimitUsage: {
    overallLimit: 40000,
    overallUsed: 10000,
    overallRemaining: 30000,
    pooledLimit: "10000000",
    pooledUsed: 1500000,
  },
};

function cursorApi(routes: {
  plain: unknown;
  me?: unknown | (() => Response);
  pooled?: () => Response;
}) {
  const requests: Array<{ url: string; body: unknown }> = [];
  const fetchApi = (async (url: string | URL | Request, init?: RequestInit) => {
    const body: unknown = JSON.parse(String(init?.body));
    requests.push({ url: String(url), body });
    if (String(url) === ME_URL)
      return typeof routes.me === "function" ? routes.me() : Response.json(routes.me);
    if (String(url) !== USAGE_URL) throw new Error(`Unmocked fetch: ${String(url)}`);
    return JSON.stringify(body) === "{}" ? Response.json(routes.plain) : routes.pooled!();
  }) as typeof fetch;
  return { fetchApi, requests };
}

const input = { store: "env", locator: "CURSOR_ACCESS_TOKEN" } as const;

beforeEach(() => vi.stubEnv("CURSOR_ACCESS_TOKEN", "fixture-token"));
afterEach(() => vi.unstubAllEnvs());

it("reports Enterprise personal spend, USD balance, and team pool, dropping idle 0% plan pools", async () => {
  const { fetchApi, requests } = cursorApi({
    plain: plainEnterprise,
    me: { isEnterpriseUser: true },
    pooled: () => Response.json(pooledEnterprise),
  });

  expect(await fetchUsage(input, fetchApi)).toEqual({
    status: "available",
    planLabel: "Enterprise",
    windows: [
      {
        id: "personal_spend",
        label: "Personal spend",
        shortLabel: "mo",
        usedPct: 25,
        remainingPct: 75,
        resetsAt: "2026-12-01T00:00:00.000Z",
        summary: true,
        tone: "ok",
      },
      {
        id: "team_pool",
        label: "Team pool",
        usedPct: 15,
        remainingPct: 85,
        resetsAt: "2026-12-01T00:00:00.000Z",
        tone: "ok",
      },
    ],
    balances: [
      {
        id: "personal_spend_usd",
        label: "Spend limit",
        used: 100,
        remaining: 300,
        limit: 400,
        unit: "usd",
        tone: "ok",
      },
    ],
    details: [],
  });
  expect(requests).toEqual([
    { url: USAGE_URL, body: {} },
    { url: ME_URL, body: {} },
    { url: USAGE_URL, body: { includePooledUsage: true } },
  ]);
});

it("handles string cent amounts, derives missing overallRemaining, and promotes team pool when personal cap is absent", async () => {
  const withStrings = cursorApi({
    plain: plainEnterprise,
    me: { isEnterpriseUser: true },
    pooled: () =>
      Response.json({
        ...pooledEnterprise,
        spendLimitUsage: { overallLimit: "200000", overallUsed: "57219" },
      }),
  });
  expect(await fetchUsage(input, withStrings.fetchApi)).toMatchObject({
    windows: [{ id: "personal_spend", summary: true, usedPct: expect.closeTo(28.6095) }],
    balances: [{ id: "personal_spend_usd", used: 572.19, remaining: 1427.81, limit: 2000 }],
  });

  const teamOnly = cursorApi({
    plain: plainEnterprise,
    me: { isEnterpriseUser: true },
    pooled: () =>
      Response.json({
        ...pooledEnterprise,
        spendLimitUsage: { pooledLimit: "10000000", pooledUsed: 1500000, overallLimit: "" },
      }),
  });
  expect(await fetchUsage(input, teamOnly.fetchApi)).toMatchObject({
    planLabel: "Enterprise",
    windows: [{ id: "team_pool", usedPct: 15, summary: true }],
    balances: [],
  });
});

it("keeps non-zero included pools beside Enterprise spend limits without replacing the summary", async () => {
  const { fetchApi } = cursorApi({
    plain: plainEnterprise,
    me: { isEnterpriseUser: true },
    pooled: () =>
      Response.json({
        ...pooledEnterprise,
        planUsage: { autoPercentUsed: 4, apiPercentUsed: 0, totalPercentUsed: 3 },
      }),
  });

  const report = await fetchUsage(input, fetchApi);
  expect(
    report.status === "available" && report.windows.map((w) => [w.id, Boolean(w.summary)]),
  ).toEqual([
    ["personal_spend", true],
    ["team_pool", false],
    ["plan_usage", false],
    ["cursor_usage", false],
    ["third_party_usage", false],
  ]);
});

it("skips pooled usage for non-Enterprise accounts and keeps one request when planUsage is present", async () => {
  const nonEnt = cursorApi({ plain: plainEnterprise, me: { isEnterpriseUser: false } });
  expect(await fetchUsage(input, nonEnt.fetchApi)).toEqual({
    status: "available",
    planLabel: undefined,
    windows: [],
    balances: [],
    details: [],
  });
  expect(nonEnt.requests.map((r) => r.url)).toEqual([USAGE_URL, ME_URL]);

  const standard = cursorApi({ plain: { ...plainEnterprise, planUsage: { totalPercentUsed: 0 } } });
  await fetchUsage(input, standard.fetchApi);
  expect(standard.requests).toEqual([{ url: USAGE_URL, body: {} }]);
});

it("propagates GetMe rejection and errors so transient failures do not clear Enterprise limits", async () => {
  const unauth = cursorApi({
    plain: plainEnterprise,
    me: () => new Response(null, { status: 401 }),
  });
  expect(await fetchUsage(input, unauth.fetchApi)).toEqual({
    status: "unavailable",
    problem: { kind: "rejected", status: 401 },
  });

  const transient = cursorApi({
    plain: plainEnterprise,
    me: () => new Response(null, { status: 502 }),
  });
  await expect(fetchUsage(input, transient.fetchApi)).rejects.toThrow(
    "Cursor account API returned 502",
  );

  const pooledErr = cursorApi({
    plain: plainEnterprise,
    me: { isEnterpriseUser: true },
    pooled: () => new Response(null, { status: 502 }),
  });
  await expect(fetchUsage(input, pooledErr.fetchApi)).rejects.toThrow(
    "Cursor usage API returned 502",
  );
});

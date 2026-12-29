import { expect, test } from "vitest";
import { discover, fetchUsage, inputSchema } from "./usage.js";

const scope = { kind: "global" } as const;
const env = {
  OPENROUTER_API_KEY: " api-key ",
  OPENROUTER_MANAGEMENT_KEY: " management-key ",
};

const spend = {
  usage: 32,
  usage_daily: 0.0123,
  usage_weekly: 1,
  usage_monthly: 8,
};

test("discovers only host credentials and returns credential-free inputs", async () => {
  expect(await discover(scope, env)).toEqual([
    { key: "key", label: "API key spend", input: { meter: "key" } },
    { key: "credits", label: "Account credits", input: { meter: "credits" } },
  ]);
  expect(await discover(scope, { OPENROUTER_API_KEY: " " })).toEqual([]);
  expect(await discover({ kind: "session", provider: "pi", env }, env)).toEqual([]);
  for (const provider of ["pi", "omp"]) {
    expect(
      await discover({ kind: "session", provider, model: "openrouter/test", env }, env),
    ).toEqual([
      { key: "key", label: "API key spend", input: { meter: "key" } },
      { key: "credits", label: "Account credits", input: { meter: "credits" } },
    ]);
  }
  expect(
    await discover(
      {
        kind: "session",
        provider: "opencode",
        model: "openrouter/anthropic/claude-sonnet-4.5",
        env,
      },
      env,
    ),
  ).toEqual([
    { key: "key", label: "API key spend", input: { meter: "key" } },
    { key: "credits", label: "Account credits", input: { meter: "credits" } },
  ]);
  expect(
    await discover({ kind: "session", provider: "opencode", model: "openai/gpt-5.4", env }, env),
  ).toEqual([]);
  expect(
    await discover(
      {
        kind: "session",
        provider: "opencode",
        model: "openrouter/anthropic/claude-sonnet-4.5",
        env: { OPENROUTER_API_KEY: "other-key" },
      },
      env,
    ),
  ).toEqual([]);
  expect(inputSchema.safeParse({ meter: "key", token: "secret" }).success).toBe(false);
});

test("reports spend for the three UTC periods as amounts the user can pin", async () => {
  const report = await fetchUsage(
    { meter: "key" },
    async (url, init) => {
      expect(url).toBe("https://openrouter.ai/api/v1/key");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer api-key");
      expect(init?.redirect).toBe("error");
      return Response.json({ data: spend });
    },
    env,
  );
  expect(report).toEqual({
    status: "available",
    windows: [],
    balances: [
      {
        id: "spend_daily",
        label: "Spent today (UTC)",
        shortLabel: "today",
        used: 0.0123,
        unit: "usd",
      },
      {
        id: "spend_weekly",
        label: "Spent this week (UTC)",
        shortLabel: "wk",
        used: 1,
        unit: "usd",
      },
      {
        id: "spend_monthly",
        label: "Spent this month (UTC)",
        shortLabel: "mo",
        used: 8,
        unit: "usd",
      },
    ],
  });
});

test("uses the management key exclusively for account credits", async () => {
  const report = await fetchUsage(
    { meter: "credits" },
    async (url, init) => {
      expect(url).toBe("https://openrouter.ai/api/v1/credits");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer management-key");
      return Response.json({ data: { total_credits: 15, total_usage: 4 } });
    },
    env,
  );
  expect(report).toEqual({
    status: "available",
    windows: [],
    balances: [
      { id: "credits", label: "Credits", shortLabel: "", remaining: 11, unit: "usd", tone: "ok" },
    ],
  });
});

test("reports rejected credentials without including the upstream body", async () => {
  const report = await fetchUsage(
    { meter: "credits" },
    async () => new Response("sensitive upstream error", { status: 403 }),
    env,
  );
  expect(report).toEqual({ status: "unavailable", problem: { kind: "rejected", status: 403 } });
});

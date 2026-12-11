import { afterEach, describe, expect, it, vi } from "vitest";
import { discover, fetchUsage } from "./usage.js";
import { inputSchema } from "../shared/input.js";
import {
  forgetTokens,
  tokenAccountKey,
  tokenFingerprint,
  windowsFromRateLimitHeaders,
} from "./token.js";

const TOKEN = "sk-ant-oat01-long-lived-test-token";
const NOW = Date.parse("2026-12-11T06:00:00Z");

function rateLimitHeaders(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    "anthropic-ratelimit-unified-5h-utilization": "0.4213",
    "anthropic-ratelimit-unified-5h-reset": String(Date.parse("2026-12-11T09:00:00Z") / 1000),
    "anthropic-ratelimit-unified-7d-utilization": "0.12",
    "anthropic-ratelimit-unified-7d-reset": String(Date.parse("2026-12-15T00:00:00Z") / 1000),
    ...overrides,
  };
}

async function discoverToken(env: Record<string, string> = {}) {
  const [account] = await discover(
    {
      kind: "session",
      provider: "claude",
      env: { HOME: "/nonexistent", CLAUDE_CODE_OAUTH_TOKEN: TOKEN, ...env },
    },
    {},
    vi.fn() as unknown as typeof fetch,
  );
  return account;
}

describe("claude usage for long-lived tokens", () => {
  afterEach(() => forgetTokens());

  it("discovers a setup token as its own login without any network call", async () => {
    const fetchApi = vi.fn();
    const accounts = await discover(
      {
        kind: "session",
        provider: "claude",
        env: { HOME: "/nonexistent", CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
        offline: true,
      },
      {},
      fetchApi as unknown as typeof fetch,
    );
    expect(fetchApi).not.toHaveBeenCalled();
    expect(accounts).toEqual([
      {
        key: tokenAccountKey(tokenFingerprint(TOKEN)),
        label: "Long-lived token",
        harness: "Claude",
        provider: "claude",
        input: { route: { store: "token", fingerprint: tokenFingerprint(TOKEN) } },
      },
    ]);
    // The stored locator never carries the token.
    expect(JSON.stringify(accounts)).not.toContain(TOKEN);
    expect(inputSchema.safeParse(accounts[0]!.input).success).toBe(true);
  });

  it("still suppresses the token when other env auth or a foreign endpoint is set", async () => {
    for (const env of [
      { ANTHROPIC_API_KEY: "sk-ant-api03-key" },
      { ANTHROPIC_AUTH_TOKEN: "proxy" },
      { ANTHROPIC_BASE_URL: "https://proxy.example.test" },
      { CLAUDE_CODE_USE_BEDROCK: "1" },
    ]) {
      expect(
        await discover(
          {
            kind: "session",
            provider: "claude",
            env: { HOME: "/nonexistent", CLAUDE_CODE_OAUTH_TOKEN: TOKEN, ...env },
          },
          {},
          vi.fn() as unknown as typeof fetch,
        ),
      ).toEqual([]);
    }
  });

  it("returns unknown 5h and weekly windows for observed usage to fill when probing is off", async () => {
    const account = await discoverToken();
    const fetchApi = vi.fn();
    const report = await fetchUsage(account!.input as never, fetchApi as unknown as typeof fetch, {
      env: {},
      now: () => NOW,
    });
    expect(fetchApi).not.toHaveBeenCalled();
    expect(report).toMatchObject({
      status: "available",
      windows: [
        { id: "five_hour", usedPct: null },
        { id: "weekly", usedPct: null },
      ],
    });
  });

  it("reads the unified rate limit headers of a one-token request when probing is on", async () => {
    const account = await discoverToken();
    const fetchApi = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
      expect(JSON.parse(String(init?.body))).toMatchObject({
        max_tokens: 1,
        model: "claude-haiku-4-5",
      });
      return new Response("{}", { status: 200, headers: rateLimitHeaders() });
    });
    const report = await fetchUsage(account!.input as never, fetchApi as unknown as typeof fetch, {
      env: { PASEO_CLAUDE_TOKEN_USAGE_PROBE: "1" },
      now: () => NOW,
    });
    expect(fetchApi).toHaveBeenCalledWith(
      "https://api.anthropic.com/v1/messages",
      expect.anything(),
    );
    expect(report).toMatchObject({
      status: "available",
      windows: [
        { id: "five_hour", usedPct: 42.13, resetsAt: "2026-12-11T09:00:00.000Z" },
        { id: "weekly", usedPct: 12, resetsAt: "2026-12-15T00:00:00.000Z" },
      ],
    });
  });

  it("reports a rejected token as unavailable", async () => {
    const account = await discoverToken();
    const report = await fetchUsage(
      account!.input as never,
      (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch,
      { env: { PASEO_CLAUDE_TOKEN_USAGE_PROBE: "1" }, now: () => NOW },
    );
    expect(report).toEqual({ status: "unavailable", problem: { kind: "rejected", status: 401 } });
  });

  it("shows the headers of a 429 and waits only when a 429 has none", async () => {
    const account = await discoverToken();
    const limited = await fetchUsage(
      account!.input as never,
      (async () =>
        new Response("{}", {
          status: 429,
          headers: rateLimitHeaders({ "anthropic-ratelimit-unified-5h-utilization": "1" }),
        })) as unknown as typeof fetch,
      { env: { PASEO_CLAUDE_TOKEN_USAGE_PROBE: "1" }, now: () => NOW },
    );
    expect(limited).toMatchObject({
      status: "available",
      windows: [{ id: "five_hour", usedPct: 100 }, {}],
    });

    const bare = await fetchUsage(
      account!.input as never,
      (async () =>
        new Response("{}", {
          status: 429,
          headers: { "retry-after": "0" },
        })) as unknown as typeof fetch,
      { env: { PASEO_CLAUDE_TOKEN_USAGE_PROBE: "1" }, now: () => NOW, random: () => 0 },
    );
    expect(bare).toEqual({
      status: "error",
      error: "Rate limited by Claude.",
      retryAt: new Date(NOW + 5 * 60_000).toISOString(),
    });
  });

  it("falls back to unknown windows after a restart forgets the token", async () => {
    const account = await discoverToken();
    forgetTokens();
    const fetchApi = vi.fn();
    const report = await fetchUsage(account!.input as never, fetchApi as unknown as typeof fetch, {
      env: { PASEO_CLAUDE_TOKEN_USAGE_PROBE: "1" },
      now: () => NOW,
    });
    expect(fetchApi).not.toHaveBeenCalled();
    expect(report).toMatchObject({
      status: "available",
      windows: [{ usedPct: null }, { usedPct: null }],
    });
  });

  it("ignores missing or malformed headers", () => {
    expect(windowsFromRateLimitHeaders(new Headers())).toEqual([]);
    expect(
      windowsFromRateLimitHeaders(
        new Headers({ "anthropic-ratelimit-unified-5h-utilization": "n/a" }),
      ),
    ).toEqual([]);
  });
});

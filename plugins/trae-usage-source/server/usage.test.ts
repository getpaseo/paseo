import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discover, fetchUsage } from "./usage.js";

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function mockFetch(handlers: Map<string, () => Response>): {
  fetchApi: typeof fetch;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const fetchApi = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const request: RecordedRequest = {
      url: url.toString(),
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    };
    requests.push(request);
    const handler = handlers.get(request.url);
    if (!handler) throw new Error(`Unmocked fetch: ${request.url}`);
    return handler();
  }) as unknown as typeof fetch;
  return { fetchApi, requests };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const ACCOUNT_HOST = "https://console.enterprise.trae.cn";
const CORE_DATA_URL = `${ACCOUNT_HOST}/trae/gtm/tob/api/v1/config/get_personal_core_data`;
const QUOTA_URL = `${ACCOUNT_HOST}/trae/gtm/tob/api/v1/config/get_personal_quota`;
const MODEL_USAGE_URL = `${ACCOUNT_HOST}/trae/gtm/tob/api/v1/config/get_user_model_usage`;

describe("trae usage source", () => {
  let homeDir: string;
  let originalTraeHome: string | undefined;
  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "trae-home-"));
    originalTraeHome = process.env.TRAECLI_HOME;
    delete process.env.TRAECLI_HOME;
  });
  afterEach(() => {
    if (originalTraeHome === undefined) delete process.env.TRAECLI_HOME;
    else process.env.TRAECLI_HOME = originalTraeHome;
    rmSync(homeDir, { recursive: true, force: true });
  });

  function writeAuth(value: unknown) {
    writeFileSync(join(homeDir, "auth.json"), JSON.stringify(value));
  }

  function fullAuth(): { trae: Record<string, unknown> } {
    return {
      trae: {
        access_token: "fixture-access-token",
        user_id: 269915904,
        user_name: "hachi",
        expires_at: "2026-12-22T01:56:15.619Z",
        tenant: { tenant_name: "北京小米移动软件有限公司" },
        endpoints: { account_api_host: "https://console.enterprise.trae.cn" },
      },
    };
  }

  function expectedAccount() {
    return {
      key: "trae-269915904",
      label: "hachi (北京小米移动软件有限公司)",
      harness: "Trae",
      provider: "traecli",
      input: { store: "file", locator: homeDir },
    };
  }

  it("global scope finds the account in TRAECLI_HOME", async () => {
    writeAuth(fullAuth());
    process.env.TRAECLI_HOME = homeDir;

    expect(await discover({ kind: "global" })).toEqual([expectedAccount()]);
  });

  it("session scope for traecli finds the account in env.TRAECLI_HOME", async () => {
    writeAuth(fullAuth());

    expect(
      await discover({ kind: "session", provider: "traecli", env: { TRAECLI_HOME: homeDir } }),
    ).toEqual([expectedAccount()]);
  });

  it("session scope for other providers returns no accounts", async () => {
    writeAuth(fullAuth());

    expect(
      await discover({ kind: "session", provider: "claude", env: { TRAECLI_HOME: homeDir } }),
    ).toEqual([]);
  });

  it("returns no accounts when the home has no auth.json", async () => {
    process.env.TRAECLI_HOME = homeDir;

    expect(await discover({ kind: "global" })).toEqual([]);
  });

  it("labels with the user name alone when the tenant is missing", async () => {
    const auth = fullAuth();
    delete auth.trae.tenant;
    writeAuth(auth);
    process.env.TRAECLI_HOME = homeDir;

    expect(await discover({ kind: "global" })).toEqual([{ ...expectedAccount(), label: "hachi" }]);
  });

  it("labels with the user id when the user name is missing", async () => {
    const auth = fullAuth();
    delete auth.trae.user_name;
    writeAuth(auth);
    process.env.TRAECLI_HOME = homeDir;

    expect(await discover({ kind: "global" })).toEqual([
      { ...expectedAccount(), label: "269915904" },
    ]);
  });

  it("labels with the user id when the user name is empty", async () => {
    const auth = fullAuth();
    auth.trae.user_name = "";
    writeAuth(auth);
    process.env.TRAECLI_HOME = homeDir;

    expect(await discover({ kind: "global" })).toEqual([
      { ...expectedAccount(), label: "269915904" },
    ]);
  });

  it("sanitizes the account key to the allowed character set", async () => {
    const auth = fullAuth();
    auth.trae.user_id = "bad id!";
    writeAuth(auth);
    process.env.TRAECLI_HOME = homeDir;

    const accounts = await discover({ kind: "global" });
    expect(accounts[0]?.key).toBe("trae-bad_id_");
  });

  it("fetches usage windows, balances, and details", async () => {
    writeAuth(fullAuth());
    const { fetchApi, requests } = mockFetch(
      new Map([
        [
          CORE_DATA_URL,
          () =>
            jsonResponse({
              code: 0,
              message: "success",
              Data: {
                ChatUsed: 0,
                ChatTotal: 500,
                ResetTime: 1797350400000,
                ChatStartTime: 1794758400000,
                ChatEndTime: 1797350399000,
                TokenUsage: {
                  ChatUsageTokens: 3960100189,
                  ChatUsageQuota: 50000000,
                  CompletionUsageTokens: 1475280,
                  CompletionUsageQuota: 5000000000,
                },
              },
            }),
        ],
        [
          QUOTA_URL,
          () =>
            jsonResponse({
              code: 0,
              message: "success",
              user_model_quota: {
                seat_pool_token_quota: 120000,
                paygo_token_quota: 10000,
                custom_model_quota_list: [
                  {
                    config_name: "gemini-2-5-pro",
                    display_name: "Gemini 2.5 Pro",
                    token_quota: 50000,
                    provider: "google",
                  },
                ],
              },
            }),
        ],
        [
          MODEL_USAGE_URL,
          () =>
            jsonResponse({
              code: 0,
              message: "success",
              user_usage_list: [
                {
                  entitlement_id: "entitlement-a",
                  model_usage_detail_list: [
                    {
                      config_name: "claude-sonnet-4-5",
                      display_name: "Claude Sonnet 4.5",
                      input_token_usage: 60,
                      output_token_usage: 40,
                      total_token_usage: 100,
                      total_cost_currency: 0,
                    },
                    {
                      config_name: "deepseek-v3",
                      display_name: "DeepSeek V3",
                      input_token_usage: 0,
                      output_token_usage: 0,
                      total_token_usage: 0,
                      total_cost_currency: 0,
                    },
                  ],
                },
                {
                  entitlement_id: "entitlement-b",
                  model_usage_detail_list: [
                    {
                      config_name: "claude-sonnet-4-5",
                      display_name: "Claude Sonnet 4.5",
                      input_token_usage: 30,
                      output_token_usage: 20,
                      total_token_usage: 50,
                      total_cost_currency: 0,
                    },
                  ],
                },
              ],
            }),
        ],
      ]),
    );

    const report = await fetchUsage({ store: "file", locator: homeDir }, fetchApi);

    expect(report.status).toBe("available");
    if (report.status !== "available") throw new Error("expected an available report");
    expect(report.planLabel).toBe("北京小米移动软件有限公司");
    expect(report.windows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "chat",
          usedPct: 0,
          resetsAt: new Date(1797350400000).toISOString(),
        }),
        expect.objectContaining({
          id: "chat_tokens",
          usedPct: 100,
          resetsAt: new Date(1797350400000).toISOString(),
        }),
      ]),
    );
    expect(report.balances).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "completion_tokens",
          used: 1475280,
          limit: 5000000000,
          unit: "tokens",
        }),
        expect.objectContaining({ id: "seat_pool_tokens", limit: 120000, unit: "tokens" }),
        expect.objectContaining({ id: "paygo_tokens", limit: 10000, unit: "tokens" }),
      ]),
    );
    expect(report.details).toEqual([
      expect.objectContaining({
        id: "claude-sonnet-4-5",
        label: "Claude Sonnet 4.5",
        value: "150 tokens",
      }),
    ]);

    expect(requests.map((request) => request.url)).toEqual([
      CORE_DATA_URL,
      QUOTA_URL,
      MODEL_USAGE_URL,
    ]);
    for (const request of requests) {
      expect(request.method).toBe("POST");
      expect(request.headers).toMatchObject({
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Trae-User-Agent": "traecli/0.217.0",
        "x-cloudide-token": "fixture-access-token",
      });
    }
    expect(requests[0]?.body).toEqual({});
    expect(requests[1]?.body).toEqual({});
    expect(requests[2]?.body).toEqual({ start_time: 1794758400000, end_time: 1797350399000 });
    const usageBody = requests[2]?.body as Record<string, number>;
    expect(usageBody.start_time).toBeGreaterThan(1e12);
    expect(usageBody.end_time).toBeGreaterThan(1e12);
  });
});

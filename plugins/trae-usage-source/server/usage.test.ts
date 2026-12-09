import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageInput } from "../shared/input.js";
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

  function usageInput(overrides: Partial<UsageInput> = {}): UsageInput {
    return { store: "file", locator: homeDir, userId: "269915904", ...overrides };
  }

  function expectedAccount() {
    return {
      key: "trae-269915904",
      label: "hachi (北京小米移动软件有限公司)",
      harness: "Trae",
      provider: "traecli",
      input: { store: "file", locator: homeDir, userId: "269915904" },
    };
  }

  function coreBody(): { code: number; Data: Record<string, unknown> } {
    return {
      code: 0,
      Data: {
        ChatUsed: 100,
        ChatTotal: 500,
        ResetTime: 1797350400000,
        ChatStartTime: 1794758400000,
        ChatEndTime: 1797350399000,
        TokenUsage: {
          ChatUsageTokens: 1000,
          ChatUsageQuota: 2000,
          CompletionUsageTokens: 1475280,
          CompletionUsageQuota: 5000000000,
        },
      },
    };
  }

  function quotaBody() {
    return {
      code: 0,
      message: "success",
      user_model_quota: {
        seat_pool_token_quota: 120000,
        paygo_token_quota: 10000,
      },
    };
  }

  function modelUsageBody() {
    return {
      code: 0,
      message: "success",
      user_usage_list: [
        {
          entitlement_id: "entitlement-a",
          model_usage_detail_list: [
            {
              config_name: "claude-sonnet-4-5",
              display_name: "Claude Sonnet 4.5",
              total_token_usage: 100,
            },
          ],
        },
      ],
    };
  }

  const resetsAt = new Date(1797350400000).toISOString();
  const coreWindows = [
    {
      id: "chat",
      label: "Chat",
      usedPct: 20,
      remainingPct: 80,
      resetsAt,
      durationSeconds: 2591999,
      tone: "ok",
    },
    {
      id: "chat_tokens",
      label: "Chat tokens",
      usedPct: 50,
      remainingPct: 50,
      resetsAt,
      durationSeconds: 2591999,
      tone: "ok",
    },
  ];
  const completionBalance = {
    id: "completion_tokens",
    label: "Completion tokens",
    used: 1475280,
    limit: 5000000000,
    unit: "tokens",
    tone: "ok",
  };
  const modelDetails = [
    { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", value: "100 tokens" },
  ];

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

  it("session scope treats an empty TRAECLI_HOME as unset", async () => {
    writeAuth(fullAuth());
    process.env.TRAECLI_HOME = homeDir;

    expect(
      await discover({ kind: "session", provider: "traecli", env: { TRAECLI_HOME: "" } }),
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

    const report = await fetchUsage(usageInput(), fetchApi);

    expect(report.status).toBe("available");
    if (report.status !== "available") throw new Error("expected an available report");
    expect(report.planLabel).toBe("北京小米移动软件有限公司");
    expect(report.windows).toEqual([
      {
        id: "chat",
        label: "Chat",
        usedPct: 0,
        remainingPct: 100,
        resetsAt: new Date(1797350400000).toISOString(),
        durationSeconds: 2591999,
        tone: "ok",
      },
      {
        id: "chat_tokens",
        label: "Chat tokens",
        usedPct: 100,
        remainingPct: 0,
        resetsAt: new Date(1797350400000).toISOString(),
        durationSeconds: 2591999,
        tone: "danger",
      },
    ]);
    expect(report.balances).toEqual([
      {
        id: "completion_tokens",
        label: "Completion tokens",
        used: 1475280,
        limit: 5000000000,
        unit: "tokens",
        tone: "ok",
      },
      { id: "seat_pool_tokens", label: "Seat pool tokens", limit: 120000, unit: "tokens" },
      { id: "paygo_tokens", label: "Pay-as-you-go tokens", limit: 10000, unit: "tokens" },
    ]);
    expect(report.details).toEqual([
      { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", value: "150 tokens" },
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

  it("throws when the login store is gone", async () => {
    const { fetchApi, requests } = mockFetch(new Map());

    await expect(fetchUsage(usageInput(), fetchApi)).rejects.toThrow(
      "Trae login store is missing or unreadable",
    );
    expect(requests).toEqual([]);
  });

  it("throws when the login store now belongs to a different account", async () => {
    writeAuth(fullAuth());
    const { fetchApi, requests } = mockFetch(new Map());

    await expect(fetchUsage(usageInput({ userId: "999" }), fetchApi)).rejects.toThrow(
      "This Trae login now belongs to a different account. Refresh the usage list.",
    );
    expect(requests).toEqual([]);
  });

  it("returns an expired report before any network call when expires_at is in the past", async () => {
    const auth = fullAuth();
    auth.trae.expires_at = "2020-01-01T00:00:00.000Z";
    writeAuth(auth);
    const { fetchApi, requests } = mockFetch(new Map());

    const report = await fetchUsage(usageInput(), fetchApi);

    expect(report).toEqual({
      status: "unavailable",
      problem: {
        kind: "expired",
        expiresAt: "2020-01-01T00:00:00.000Z",
        refreshedBy: "traecli",
      },
    });
    expect(fetchApi).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it.each([30011, 4216])("maps core-data business code %i to an expired report", async (code) => {
    writeAuth(fullAuth());
    const { fetchApi, requests } = mockFetch(
      new Map([[CORE_DATA_URL, () => jsonResponse({ code, message: "please log in" })]]),
    );

    const report = await fetchUsage(usageInput(), fetchApi);

    expect(report).toEqual({
      status: "unavailable",
      problem: {
        kind: "expired",
        expiresAt: "2026-12-22T01:56:15.619Z",
        refreshedBy: "traecli",
      },
    });
    expect(requests).toHaveLength(1);
  });

  it("falls back to the current time for an expired report when the store has no expires_at", async () => {
    const auth = fullAuth();
    delete auth.trae.expires_at;
    writeAuth(auth);
    const { fetchApi } = mockFetch(
      new Map([[CORE_DATA_URL, () => jsonResponse({ code: 30011, message: "please log in" })]]),
    );

    const before = Date.now();
    const report = await fetchUsage(usageInput(), fetchApi);
    const after = Date.now();

    if (report.status !== "unavailable" || report.problem.kind !== "expired")
      throw new Error("expected an expired problem");
    expect(report.problem.refreshedBy).toBe("traecli");
    expect(Date.parse(report.problem.expiresAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(report.problem.expiresAt)).toBeLessThanOrEqual(after);
  });

  it.each([
    { code: 30017, message: "no access" },
    { code: 4200, message: "no paid entitlement" },
    { code: 4214, message: "account missing" },
    { code: 4215, message: "subscription expired" },
  ])(
    "maps core-data business code $code to no_quota carrying the vendor message",
    async ({ code, message }) => {
      writeAuth(fullAuth());
      const { fetchApi } = mockFetch(
        new Map([[CORE_DATA_URL, () => jsonResponse({ code, message })]]),
      );

      const report = await fetchUsage(usageInput(), fetchApi);

      expect(report).toEqual({
        status: "unavailable",
        problem: { kind: "no_quota", detail: message },
      });
    },
  );

  it("maps an unknown core-data business code to an error carrying the vendor message", async () => {
    writeAuth(fullAuth());
    const { fetchApi } = mockFetch(
      new Map([[CORE_DATA_URL, () => jsonResponse({ code: 4001, message: "boom" })]]),
    );

    const report = await fetchUsage(usageInput(), fetchApi);

    expect(report).toEqual({ status: "error", error: "Trae usage API error 4001: boom" });
  });

  it.each([401, 403])("maps HTTP %i to a rejected report", async (status) => {
    writeAuth(fullAuth());
    const { fetchApi } = mockFetch(
      new Map([[CORE_DATA_URL, () => jsonResponse({ message: "unauthorized" }, status)]]),
    );

    const report = await fetchUsage(usageInput(), fetchApi);

    expect(report).toEqual({
      status: "unavailable",
      problem: { kind: "rejected", status },
    });
  });

  it("maps other non-OK statuses to an error", async () => {
    writeAuth(fullAuth());
    const { fetchApi } = mockFetch(new Map([[CORE_DATA_URL, () => jsonResponse({}, 500)]]));

    const report = await fetchUsage(usageInput(), fetchApi);

    expect(report).toEqual({ status: "error", error: "Trae usage API returned 500" });
  });

  it("maps a network failure to an error", async () => {
    writeAuth(fullAuth());
    const { fetchApi } = mockFetch(
      new Map([
        [
          CORE_DATA_URL,
          () => {
            throw new Error("connection reset");
          },
        ],
      ]),
    );

    const report = await fetchUsage(usageInput(), fetchApi);

    expect(report).toEqual({
      status: "error",
      error: "Trae usage API request failed: connection reset",
    });
  });

  it("maps a non-JSON 200 body to an error", async () => {
    writeAuth(fullAuth());
    const { fetchApi } = mockFetch(
      new Map([[CORE_DATA_URL, () => new Response("<html>", { status: 200 })]]),
    );

    const report = await fetchUsage(usageInput(), fetchApi);

    expect(report).toEqual({ status: "error", error: "Trae usage API returned invalid JSON" });
  });

  it("keeps the sections that had data when the quota and usage lists are null", async () => {
    writeAuth(fullAuth());
    const { fetchApi } = mockFetch(
      new Map([
        [CORE_DATA_URL, () => jsonResponse(coreBody())],
        [QUOTA_URL, () => jsonResponse({ code: 0, message: "success", user_model_quota: null })],
        [
          MODEL_USAGE_URL,
          () => jsonResponse({ code: 0, message: "success", user_usage_list: null }),
        ],
      ]),
    );

    const report = await fetchUsage(usageInput(), fetchApi);

    expect(report).toEqual({
      status: "available",
      planLabel: "北京小米移动软件有限公司",
      windows: coreWindows,
      balances: [completionBalance],
    });
  });

  it("stays available when every payload is null", async () => {
    writeAuth(fullAuth());
    const { fetchApi } = mockFetch(
      new Map([
        [
          CORE_DATA_URL,
          () =>
            jsonResponse({
              code: 0,
              Data: {
                ChatUsed: null,
                ChatTotal: null,
                ResetTime: null,
                ChatStartTime: null,
                ChatEndTime: null,
                TokenUsage: null,
              },
            }),
        ],
        [QUOTA_URL, () => jsonResponse({ code: 0, user_model_quota: null })],
        [MODEL_USAGE_URL, () => jsonResponse({ code: 0, user_usage_list: null })],
      ]),
    );

    const report = await fetchUsage(usageInput(), fetchApi);

    expect(report).toEqual({
      status: "available",
      planLabel: "北京小米移动软件有限公司",
      windows: [],
    });
  });

  it("omits quota balances when the quota endpoint fails after core data succeeded", async () => {
    writeAuth(fullAuth());
    const { fetchApi, requests } = mockFetch(
      new Map([
        [CORE_DATA_URL, () => jsonResponse(coreBody())],
        [QUOTA_URL, () => new Response("Internal Server Error", { status: 500 })],
        [MODEL_USAGE_URL, () => jsonResponse(modelUsageBody())],
      ]),
    );

    const report = await fetchUsage(usageInput(), fetchApi);

    expect(report).toEqual({
      status: "available",
      planLabel: "北京小米移动软件有限公司",
      windows: coreWindows,
      balances: [completionBalance],
      details: modelDetails,
    });
    expect(requests).toHaveLength(3);
  });

  it("omits details when the usage endpoint fails after core data succeeded", async () => {
    writeAuth(fullAuth());
    const { fetchApi, requests } = mockFetch(
      new Map([
        [CORE_DATA_URL, () => jsonResponse(coreBody())],
        [QUOTA_URL, () => jsonResponse(quotaBody())],
        [
          MODEL_USAGE_URL,
          () => {
            throw new Error("usage backend down");
          },
        ],
      ]),
    );

    const report = await fetchUsage(usageInput(), fetchApi);

    expect(report).toEqual({
      status: "available",
      planLabel: "北京小米移动软件有限公司",
      windows: coreWindows,
      balances: [
        completionBalance,
        { id: "seat_pool_tokens", label: "Seat pool tokens", limit: 120000, unit: "tokens" },
        { id: "paygo_tokens", label: "Pay-as-you-go tokens", limit: 10000, unit: "tokens" },
      ],
    });
    expect(requests).toHaveLength(3);
  });

  it("maps a business error from a later endpoint through the code table", async () => {
    writeAuth(fullAuth());
    const { fetchApi } = mockFetch(
      new Map([
        [CORE_DATA_URL, () => jsonResponse(coreBody())],
        [QUOTA_URL, () => jsonResponse({ code: 4200, message: "no paid entitlement" })],
      ]),
    );

    const report = await fetchUsage(usageInput(), fetchApi);

    expect(report).toEqual({
      status: "unavailable",
      problem: { kind: "no_quota", detail: "no paid entitlement" },
    });
  });

  it("sorts model details by usage descending and caps at 20 rows", async () => {
    writeAuth(fullAuth());
    const totals = [
      40, 5, 90, 1, 70, 33, 12, 88, 55, 21, 64, 7, 99, 30, 44, 15, 80, 2, 61, 37, 25, 83, 10, 50,
    ];
    const rows = [
      ...totals.map((total, index) => ({
        config_name: `model-${String(index + 1).padStart(2, "0")}`,
        display_name: `Model ${index + 1}`,
        total_token_usage: total,
      })),
      { config_name: "model-zero", display_name: "Model Zero", total_token_usage: 0 },
    ];
    const { fetchApi } = mockFetch(
      new Map([
        [CORE_DATA_URL, () => jsonResponse(coreBody())],
        [QUOTA_URL, () => jsonResponse(quotaBody())],
        [
          MODEL_USAGE_URL,
          () =>
            jsonResponse({
              code: 0,
              user_usage_list: [{ entitlement_id: "entitlement-a", model_usage_detail_list: rows }],
            }),
        ],
      ]),
    );

    const report = await fetchUsage(usageInput(), fetchApi);

    if (report.status !== "available") throw new Error("expected an available report");
    expect(report.details).toHaveLength(20);
    expect(report.details?.[0]).toEqual({ id: "model-13", label: "Model 13", value: "99 tokens" });
    expect(report.details?.map((detail) => detail.value)).toEqual([
      "99 tokens",
      "90 tokens",
      "88 tokens",
      "83 tokens",
      "80 tokens",
      "70 tokens",
      "64 tokens",
      "61 tokens",
      "55 tokens",
      "50 tokens",
      "44 tokens",
      "40 tokens",
      "37 tokens",
      "33 tokens",
      "30 tokens",
      "25 tokens",
      "21 tokens",
      "15 tokens",
      "12 tokens",
      "10 tokens",
    ]);
  });

  it("groups detail totals above 999 with en-US separators", async () => {
    writeAuth(fullAuth());
    const { fetchApi } = mockFetch(
      new Map([
        [CORE_DATA_URL, () => jsonResponse(coreBody())],
        [QUOTA_URL, () => jsonResponse(quotaBody())],
        [
          MODEL_USAGE_URL,
          () =>
            jsonResponse({
              code: 0,
              user_usage_list: [
                {
                  entitlement_id: "entitlement-a",
                  model_usage_detail_list: [
                    {
                      config_name: "claude-sonnet-4-5",
                      display_name: "Claude Sonnet 4.5",
                      total_token_usage: 3960100189,
                    },
                  ],
                },
              ],
            }),
        ],
      ]),
    );

    const report = await fetchUsage(usageInput(), fetchApi);

    if (report.status !== "available") throw new Error("expected an available report");
    expect(report.details).toEqual([
      { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", value: "3,960,100,189 tokens" },
    ]);
  });
});

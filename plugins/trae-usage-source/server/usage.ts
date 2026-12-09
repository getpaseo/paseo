import {
  toneFromUsedPct,
  type UsageAccount,
  type UsageBalance,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageWindow,
  usedPctOf,
  windowFromUsedPct,
} from "@getpaseo/plugin/server/usage";
import type { UsageInput } from "../shared/input.js";
import { readTraeLogin, resolveTraeHome, type TraeLogin } from "./stores.js";

const TRAE_USER_AGENT = "traecli/0.217.0";
const CORE_DATA_PATH = "/trae/gtm/tob/api/v1/config/get_personal_core_data";
const QUOTA_PATH = "/trae/gtm/tob/api/v1/config/get_personal_quota";
const MODEL_USAGE_PATH = "/trae/gtm/tob/api/v1/config/get_user_model_usage";
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export async function discover(scope: UsageScope): Promise<UsageAccount[]> {
  const home = resolveHome(scope);
  if (home === null) return [];
  const login = await readTraeLogin(home);
  if (!login) return [];
  return [
    {
      key: `trae-${login.userId.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 123)}`,
      label: accountLabel(login),
      harness: "Trae",
      provider: "traecli",
      input: { store: "file", locator: home },
    },
  ];
}

function resolveHome(scope: UsageScope): string | null {
  if (scope.kind === "global") return resolveTraeHome();
  if (scope.provider !== "traecli") return null;
  return scope.env.TRAECLI_HOME ?? resolveTraeHome();
}

function accountLabel(login: TraeLogin): string {
  if (login.userName && login.tenantName) return `${login.userName} (${login.tenantName})`;
  return login.userName || login.userId;
}

export async function fetchUsage(
  input: UsageInput,
  fetchApi: typeof fetch = fetch,
): Promise<UsageReport> {
  const login = await readTraeLogin(input.locator);
  if (!login) return { status: "error", error: "Trae login store is missing or unreadable" };
  const { accountApiHost, accessToken } = login;

  async function post(path: string, body: unknown): Promise<unknown> {
    const response = await fetchApi(`${accountApiHost}${path}`, {
      method: "POST",
      signal: AbortSignal.timeout(15_000),
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Trae-User-Agent": TRAE_USER_AGENT,
        "x-cloudide-token": accessToken,
      },
      body: JSON.stringify(body),
    });
    return response.json();
  }

  const coreData = await post(CORE_DATA_PATH, {});
  const endTime = asNumber(payloadField(coreData, "ChatEndTime")) ?? Date.now();
  const startTime = asNumber(payloadField(coreData, "ChatStartTime")) ?? endTime - THIRTY_DAYS_MS;
  const quotaData = await post(QUOTA_PATH, {});
  const usageData = await post(MODEL_USAGE_PATH, { start_time: startTime, end_time: endTime });

  return {
    status: "available",
    planLabel: login.tenantName,
    windows: windowsFrom(coreData),
    balances: balancesFrom(coreData, quotaData),
    details: detailsFrom(usageData),
  };
}

function windowsFrom(coreData: unknown): UsageWindow[] {
  const resetsAtMs = asNumber(payloadField(coreData, "ResetTime"));
  const resetsAt = resetsAtMs === null ? null : new Date(resetsAtMs).toISOString();
  const tokenUsage = asRecord(payloadField(coreData, "TokenUsage"));
  return [
    usageWindow(
      "chat",
      "Chat",
      asNumber(payloadField(coreData, "ChatUsed")),
      asNumber(payloadField(coreData, "ChatTotal")),
      resetsAt,
    ),
    usageWindow(
      "chat_tokens",
      "Chat tokens",
      asNumber(tokenUsage["ChatUsageTokens"]),
      asNumber(tokenUsage["ChatUsageQuota"]),
      resetsAt,
    ),
  ].filter((window): window is UsageWindow => window !== null);
}

function usageWindow(
  id: string,
  label: string,
  used: number | null,
  limit: number | null,
  resetsAt: string | null,
): UsageWindow | null {
  if (used === null && limit === null) return null;
  const usedPct = clampPct(usedPctOf(used, limit));
  return windowFromUsedPct({
    id,
    label,
    utilizationPct: usedPct,
    resetsAt,
    tone: toneFromUsedPct(usedPct),
  });
}

function balancesFrom(coreData: unknown, quotaData: unknown): UsageBalance[] {
  const tokenUsage = asRecord(payloadField(coreData, "TokenUsage"));
  const quota = asRecord(payloadField(quotaData, "user_model_quota"));
  const balances: UsageBalance[] = [];

  const completionUsed = asNumber(tokenUsage["CompletionUsageTokens"]);
  const completionLimit = asNumber(tokenUsage["CompletionUsageQuota"]);
  if (completionUsed !== null || completionLimit !== null) {
    balances.push({
      id: "completion_tokens",
      label: "Completion tokens",
      used: completionUsed,
      limit: completionLimit,
      unit: "tokens",
      tone: toneFromUsedPct(clampPct(usedPctOf(completionUsed, completionLimit))),
    });
  }

  const seatPoolLimit = asNumber(quota["seat_pool_token_quota"]);
  if (seatPoolLimit !== null) {
    balances.push({
      id: "seat_pool_tokens",
      label: "Seat pool tokens",
      limit: seatPoolLimit,
      unit: "tokens",
    });
  }

  const paygoLimit = asNumber(quota["paygo_token_quota"]);
  if (paygoLimit !== null) {
    balances.push({
      id: "paygo_tokens",
      label: "Pay-as-you-go tokens",
      limit: paygoLimit,
      unit: "tokens",
    });
  }

  return balances;
}

function detailsFrom(usageData: unknown): UsageDetail[] {
  const totals = new Map<string, { label: string; total: number }>();
  for (const entry of asArray(payloadField(usageData, "user_usage_list"))) {
    for (const raw of asArray(asRecord(entry)["model_usage_detail_list"])) {
      const row = asRecord(raw);
      const configName = asString(row["config_name"]);
      const total = asNumber(row["total_token_usage"]);
      if (configName === null || total === null) continue;
      const existing = totals.get(configName);
      if (existing) {
        existing.total += total;
      } else {
        totals.set(configName, { label: asString(row["display_name"]) ?? configName, total });
      }
    }
  }
  return [...totals.entries()]
    .filter(([, usage]) => usage.total > 0)
    .sort(([, a], [, b]) => b.total - a.total)
    .slice(0, 20)
    .map(([id, usage]) => ({
      id,
      label: usage.label,
      value: `${usage.total.toLocaleString("en-US")} tokens`,
    }));
}

/**
 * Trae endpoints name their payload either at the top level or under `Data`; read both so a
 * payload shift between endpoints (or deployments) drops a section instead of throwing.
 */
function payloadField(body: unknown, name: string): unknown {
  const record = asRecord(body);
  return record[name] ?? asRecord(record["Data"])[name];
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function clampPct(pct: number | null): number | null {
  return pct === null ? null : Math.max(0, Math.min(100, pct));
}

import {
  toneFromUsedPct,
  type UsageAccount,
  type UsageBalance,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageWindow,
  unavailable,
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

/** Business codes meaning the Trae session is gone; the store owner has to log in again. */
const EXPIRED_CODES = new Set([30011, 4216]);
/** Business codes meaning the account has no usable entitlement for this data. */
const NO_QUOTA_CODES = new Set([30017, 4200, 4214, 4215]);

/**
 * Outcome of one Trae API call. `report` outcomes carry the spec's error mapping (business
 * codes and 401/403) and surface as the whole usage report from any endpoint. `failed`
 * outcomes are transport-level failures (network, non-OK HTTP, unparseable body): the core
 * data call turns them into an error report, later calls drop their section instead.
 */
type PostOutcome =
  | { kind: "ok"; body: unknown }
  | { kind: "report"; report: UsageReport }
  | { kind: "failed"; error: string };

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
      input: { store: "file", locator: home, userId: login.userId },
    },
  ];
}

function resolveHome(scope: UsageScope): string | null {
  if (scope.kind === "global") return resolveTraeHome();
  if (scope.provider !== "traecli") return null;
  return scope.env.TRAECLI_HOME || resolveTraeHome();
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
  if (!login) throw new Error("Trae login store is missing or unreadable");
  if (login.userId !== input.userId) {
    throw new Error("This Trae login now belongs to a different account. Refresh the usage list.");
  }
  const { accountApiHost, accessToken, expiresAt } = login;

  const storedExpiry = parsedExpiryMs(expiresAt);
  if (storedExpiry !== null && storedExpiry <= Date.now()) return expiredReport(expiresAt);

  async function post(path: string, body: unknown): Promise<PostOutcome> {
    let response: Response;
    try {
      response = await fetchApi(`${accountApiHost}${path}`, {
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
    } catch (error) {
      return { kind: "failed", error: `Trae usage API request failed: ${errorText(error)}` };
    }
    if (response.status === 401 || response.status === 403) {
      return {
        kind: "report",
        report: unavailable({ kind: "rejected", status: response.status }),
      };
    }
    if (!response.ok) {
      return { kind: "failed", error: `Trae usage API returned ${response.status}` };
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      return { kind: "failed", error: "Trae usage API returned invalid JSON" };
    }
    const code = asNumber(payloadField(parsed, "code"));
    if (code !== null && code !== 0) {
      return {
        kind: "report",
        report: businessCodeReport(code, asString(payloadField(parsed, "message")), expiresAt),
      };
    }
    return { kind: "ok", body: parsed };
  }

  const core = await post(CORE_DATA_PATH, {});
  if (core.kind === "report") return core.report;
  if (core.kind === "failed") return { status: "error", error: core.error };
  const coreData = core.body;
  const endTime = asNumber(payloadField(coreData, "ChatEndTime")) ?? Date.now();
  const startTime = asNumber(payloadField(coreData, "ChatStartTime")) ?? endTime - THIRTY_DAYS_MS;
  const quota = await post(QUOTA_PATH, {});
  if (quota.kind === "report") return quota.report;
  const usage = await post(MODEL_USAGE_PATH, { start_time: startTime, end_time: endTime });
  if (usage.kind === "report") return usage.report;

  const balances = balancesFrom(coreData, quota.kind === "ok" ? quota.body : undefined);
  const details = usage.kind === "ok" ? detailsFrom(usage.body) : [];
  return {
    status: "available",
    planLabel: login.tenantName,
    windows: windowsFrom(coreData),
    ...(balances.length > 0 ? { balances } : {}),
    ...(details.length > 0 ? { details } : {}),
  };
}

function businessCodeReport(
  code: number,
  message: string | null,
  storeExpiresAt: string | null,
): UsageReport {
  if (EXPIRED_CODES.has(code)) return expiredReport(storeExpiresAt);
  if (NO_QUOTA_CODES.has(code)) {
    return unavailable({ kind: "no_quota", detail: message ?? `Trae usage API error ${code}` });
  }
  return {
    status: "error",
    error:
      message === null
        ? `Trae usage API error ${code}`
        : `Trae usage API error ${code}: ${message}`,
  };
}

function expiredReport(storeExpiresAt: string | null): UsageReport {
  const expiresAtMs = parsedExpiryMs(storeExpiresAt);
  return unavailable({
    kind: "expired",
    expiresAt:
      expiresAtMs === null ? new Date().toISOString() : new Date(expiresAtMs).toISOString(),
    refreshedBy: "traecli",
  });
}

function parsedExpiryMs(expiresAt: string | null): number | null {
  if (expiresAt === null) return null;
  const ms = Date.parse(expiresAt);
  return Number.isFinite(ms) ? ms : null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function windowsFrom(coreData: unknown): UsageWindow[] {
  const resetsAtMs = asNumber(payloadField(coreData, "ResetTime"));
  const resetsAt = resetsAtMs === null ? null : new Date(resetsAtMs).toISOString();
  const startMs = asNumber(payloadField(coreData, "ChatStartTime"));
  const endMs = asNumber(payloadField(coreData, "ChatEndTime"));
  const durationSeconds = startMs !== null && endMs !== null ? (endMs - startMs) / 1000 : undefined;
  const tokenUsage = asRecord(payloadField(coreData, "TokenUsage"));
  return [
    usageWindow(
      "chat",
      "Chat",
      asNumber(payloadField(coreData, "ChatUsed")),
      asNumber(payloadField(coreData, "ChatTotal")),
      resetsAt,
      durationSeconds,
    ),
    usageWindow(
      "chat_tokens",
      "Chat tokens",
      asNumber(tokenUsage["ChatUsageTokens"]),
      asNumber(tokenUsage["ChatUsageQuota"]),
      resetsAt,
      durationSeconds,
    ),
  ].filter((window): window is UsageWindow => window !== null);
}

function usageWindow(
  id: string,
  label: string,
  used: number | null,
  limit: number | null,
  resetsAt: string | null,
  durationSeconds: number | undefined,
): UsageWindow | null {
  if (used === null && limit === null) return null;
  const usedPct = clampPct(usedPctOf(used, limit));
  return windowFromUsedPct({
    id,
    label,
    utilizationPct: usedPct,
    durationSeconds,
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

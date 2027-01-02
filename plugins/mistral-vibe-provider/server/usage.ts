import type { UsageInput } from "../shared/input.js";
import { z } from "zod";
import {
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageAccount,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import {
  ACCOUNT_SWITCHED_ERROR,
  discoverActiveLogin,
  reopenLogin,
  systemEnvironment,
  type ReopenedLogin,
  type UsageEnvironment,
} from "./credentials.js";

export { createSystemEnvironment, type UsageEnvironment } from "./credentials.js";

const DEFAULT_API_ORIGIN = "https://api.mistral.ai";
const BUDGET_PATH = "/v1/billing/budget";
const WORKSPACES_PATH = "/v1/users/me/workspaces";
const WORKSPACES_PAGE_SIZE = 100;
const WORKSPACES_MAX_PAGES = 10;
const HTTP_TIMEOUT_MS = 15_000;

// Printable ASCII without spaces: the only tokens/header values an HTTP header can carry safely.
const SENDABLE_HEADER_VALUE = /^[\x21-\x7e]+$/;

const BudgetSchema = z.object({
  usage_percentage: z.number().finite().nonnegative(),
  reset_at: z.string().datetime({ offset: true }).nullish(),
  payg_enabled: z.boolean().nullish(),
  // Parsed one entry at a time below, so a malformed window drops only itself.
  windows: z.unknown().optional(),
});
const BudgetWindowSchema = z.object({
  name: z.string(),
  usage_percentage: z.number().finite().nonnegative(),
  resets_at: z.string().datetime({ offset: true }).nullish(),
});

interface BudgetWindowSpec {
  id: string;
  label: string;
  shortLabel: string;
  durationSeconds: number;
}

// Shorter allowances Vibe reports in `windows` next to the monthly one, ordered shortest-first
// to match Paseo's usage window order across providers (day → week → month). The "month" entry
// repeats the budget's top-level fields, which already back the monthly window. A name not
// listed here does not establish a duration, so it is not shown.
const WINDOW_SPECS: ReadonlyMap<string, BudgetWindowSpec> = new Map([
  ["day", { id: "daily", label: "Daily", shortLabel: "1d", durationSeconds: 86_400 }],
  ["week", { id: "weekly", label: "Weekly", shortLabel: "wk", durationSeconds: 7 * 86_400 }],
]);
const BudgetResponseSchema = z.object({
  vibe_budget: z.unknown().optional(),
  api_budget: z.unknown().optional(),
});
const WorkspacesPageSchema = z.object({
  workspaces: z.array(
    z.object({
      id: z.string().min(1),
      organization_id: z.string().min(1),
    }),
  ),
});

const BUDGETS = [
  {
    field: "vibe_budget",
    id: "monthly",
    label: "Monthly",
    shortLabel: "mo",
    windowIdPrefix: "",
    windowLabelPrefix: "",
    windowShortLabelPrefix: "",
    extraId: "extra_usage",
    extraLabel: "Extra usage",
  },
  {
    field: "api_budget",
    id: "api_monthly",
    label: "API · Monthly",
    shortLabel: "API",
    windowIdPrefix: "api_",
    windowLabelPrefix: "API · ",
    windowShortLabelPrefix: "API ",
    extraId: "api_extra_usage",
    extraLabel: "API extra usage",
  },
] as const;

interface AuthenticatedGetOptions {
  url: string;
  bearerToken: string;
  invalidTokenMessage: string;
  extraHeaders?: Readonly<Record<string, string>>;
  unreachableMessage: string;
  env: UsageEnvironment;
}

/**
 * Single credentialed-request boundary for all Mistral API calls: validates every header value
 * before invoking `fetch`, blocks redirects, enforces the request deadline, and replaces raw
 * transport errors so Bearer headers can never leak into error messages.
 */
async function authenticatedGet({
  url,
  bearerToken,
  invalidTokenMessage,
  extraHeaders,
  unreachableMessage,
  env,
}: AuthenticatedGetOptions): Promise<Response> {
  if (!SENDABLE_HEADER_VALUE.test(bearerToken)) {
    throw new Error(invalidTokenMessage);
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${bearerToken}`,
    Accept: "application/json",
  };
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      if (!SENDABLE_HEADER_VALUE.test(value)) {
        throw new Error(`Mistral Vibe request header ${name} is invalid`);
      }
      headers[name] = value;
    }
  }
  return env
    .fetch(url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      headers,
    })
    .catch(() => {
      // Never forward the raw error: a fetch failure can echo the request headers.
      throw new Error(unreachableMessage);
    });
}

interface ResolvedTenant {
  organizationId: string;
  workspaceId?: string;
}

type TenantResolution =
  | { status: "ok"; tenant: ResolvedTenant }
  | { status: "rejected"; httpStatus: number }
  | { status: "missing" };

async function discoverTenant(
  audience: string,
  idToken: string,
  workspaceSelection: string | undefined,
  env: UsageEnvironment,
): Promise<TenantResolution> {
  const base = audience.replace(/\/+$/, "");
  for (let page = 0; page < WORKSPACES_MAX_PAGES; page += 1) {
    const offset = page * WORKSPACES_PAGE_SIZE;
    const res = await authenticatedGet({
      url: `${base}${WORKSPACES_PATH}?limit=${WORKSPACES_PAGE_SIZE}&offset=${offset}`,
      bearerToken: idToken,
      invalidTokenMessage: "Mistral Vibe OIDC token is invalid",
      unreachableMessage: "Could not reach the Mistral workspace API",
      env,
    });
    if (res.status === 401) return { status: "rejected", httpStatus: res.status };
    if (!res.ok) throw new Error(`Mistral workspace API returned ${res.status}`);
    const parsed = WorkspacesPageSchema.safeParse(
      await res.json().catch(() => {
        throw new Error("Mistral returned an unreadable workspace response");
      }),
    );
    if (!parsed.success) throw new Error("Mistral returned an invalid workspace response");
    for (const workspace of parsed.data.workspaces) {
      if (!workspaceSelection || workspace.id === workspaceSelection) {
        return {
          status: "ok",
          tenant: { organizationId: workspace.organization_id, workspaceId: workspace.id },
        };
      }
    }
    if (parsed.data.workspaces.length < WORKSPACES_PAGE_SIZE) break;
  }
  return { status: "missing" };
}

type ReopenedOidcLogin = Extract<ReopenedLogin, { kind: "oidc" }>;

async function resolveOidcTenant(
  login: ReopenedOidcLogin,
  env: UsageEnvironment,
): Promise<TenantResolution> {
  if (login.knownTenant) return { status: "ok", tenant: login.knownTenant };
  return discoverTenant(login.audience, login.idToken, login.workspaceId, env);
}

function budgetWindows(spec: (typeof BUDGETS)[number], raw: unknown): UsageWindow[] {
  if (!Array.isArray(raw)) return [];
  const byName = new Map<string, z.infer<typeof BudgetWindowSchema>>();
  for (const entry of raw) {
    const parsed = BudgetWindowSchema.safeParse(entry);
    if (!parsed.success) continue;
    if (!WINDOW_SPECS.has(parsed.data.name) || byName.has(parsed.data.name)) continue;
    byName.set(parsed.data.name, parsed.data);
  }
  const windows: UsageWindow[] = [];
  for (const [key, windowSpec] of WINDOW_SPECS) {
    const entry = byName.get(key);
    if (!entry) continue;
    windows.push(
      windowFromUsedPct({
        id: `${spec.windowIdPrefix}${windowSpec.id}`,
        label: `${spec.windowLabelPrefix}${windowSpec.label}`,
        shortLabel: `${spec.windowShortLabelPrefix}${windowSpec.shortLabel}`,
        summary: true,
        utilizationPct: entry.usage_percentage,
        durationSeconds: windowSpec.durationSeconds,
        resetsAt: entry.resets_at,
        tone: toneFromUsedPct(entry.usage_percentage),
      }),
    );
  }
  return windows;
}

async function fetchBudgetReport({
  origin,
  bearerToken,
  invalidTokenMessage,
  extraHeaders,
  forbiddenActor,
  env,
}: {
  origin: string;
  bearerToken: string;
  invalidTokenMessage: string;
  extraHeaders?: Readonly<Record<string, string>>;
  forbiddenActor: "key" | "account";
  env: UsageEnvironment;
}): Promise<UsageReport> {
  const res = await authenticatedGet({
    url: `${origin.replace(/\/+$/, "")}${BUDGET_PATH}`,
    bearerToken,
    invalidTokenMessage,
    extraHeaders,
    unreachableMessage: "Could not reach the Mistral billing API",
    env,
  });
  if (res.status === 401) {
    return unavailable({ kind: "rejected", status: res.status, refreshedBy: "vibe" });
  }
  if (res.status === 403) {
    const actor = forbiddenActor === "key" ? "The key" : "Your account";
    return unavailable({
      kind: "no_quota",
      detail: `Mistral denied billing access (403). ${actor} may lack see_org_inference_usage permission.`,
    });
  }
  if (res.status === 404) {
    return unavailable({
      kind: "no_quota",
      detail: "Mistral's billing allowance endpoint is unavailable for this account (404).",
    });
  }
  if (!res.ok) throw new Error(`Mistral billing API returned ${res.status}`);

  const response = BudgetResponseSchema.safeParse(
    await res.json().catch(() => {
      throw new Error("Mistral returned an unreadable billing response");
    }),
  );
  if (!response.success) throw new Error("Mistral returned an invalid billing response");
  const windows: UsageWindow[] = [];
  const details: UsageDetail[] = [];
  // Each budget's top-level fields describe its monthly allowance, and `windows` lists it
  // again beside any shorter ones. The monthly window keeps its original ID, read from the
  // top-level fields, so saved pins continue to identify the same quota.
  // https://github.com/mistralai/mistral-vibe/blob/main/vibe/app_server/_billing.py
  for (const spec of BUDGETS) {
    const raw = response.data[spec.field];
    if (raw == null) continue;
    const budget = BudgetSchema.safeParse(raw);
    if (!budget.success) {
      details.push({
        id: `${spec.id}_invalid`,
        label: spec.label,
        value: "Usage unavailable: invalid allowance data",
      });
      continue;
    }
    const allowance = budget.data;
    windows.push(
      ...budgetWindows(spec, allowance.windows),
      windowFromUsedPct({
        id: spec.id,
        label: spec.label,
        shortLabel: spec.shortLabel,
        summary: true,
        utilizationPct: allowance.usage_percentage,
        resetsAt: allowance.reset_at,
        tone: toneFromUsedPct(allowance.usage_percentage),
      }),
    );
    if (allowance.payg_enabled != null) {
      const value = allowance.payg_enabled ? "Enabled" : "Disabled";
      details.push({ id: spec.extraId, label: spec.extraLabel, value });
    }
  }
  if (windows.length === 0)
    return unavailable({
      kind: "no_quota",
      detail: "Mistral returned no valid Vibe or API allowance. Missing data is not zero usage.",
    });
  return { status: "available", windows, details };
}

async function fetchOidcUsage(
  login: ReopenedOidcLogin,
  env: UsageEnvironment,
): Promise<UsageReport> {
  if (login.expiresAtMs <= env.now()) {
    return unavailable({
      kind: "expired",
      expiresAt: new Date(login.expiresAtMs).toISOString(),
      refreshedBy: "vibe",
    });
  }

  const resolved = await resolveOidcTenant(login, env);
  if (resolved.status === "rejected") {
    return unavailable({ kind: "rejected", status: resolved.httpStatus, refreshedBy: "vibe" });
  }
  if (resolved.status === "missing") {
    return unavailable({
      kind: "no_quota",
      detail: "No accessible Mistral workspace found for this account.",
    });
  }
  if (login.expectedOrgId && resolved.tenant.organizationId !== login.expectedOrgId) {
    throw new Error(ACCOUNT_SWITCHED_ERROR);
  }

  const extraHeaders: Record<string, string> = {
    "x-external-organization-id": resolved.tenant.organizationId,
    ...(resolved.tenant.workspaceId
      ? { "x-external-workspace-id": resolved.tenant.workspaceId }
      : {}),
  };

  return fetchBudgetReport({
    origin: login.audience,
    bearerToken: login.idToken,
    invalidTokenMessage: "Mistral Vibe OIDC token is invalid",
    extraHeaders,
    forbiddenActor: "account",
    env,
  });
}

export async function fetchUsage(
  input: UsageInput,
  env: UsageEnvironment = systemEnvironment,
): Promise<UsageReport> {
  const reopened = await reopenLogin(input, env);
  if (!reopened) throw new Error("Mistral Vibe login store no longer exists");
  if (reopened.kind === "oidc") {
    return fetchOidcUsage(reopened, env);
  }

  return fetchBudgetReport({
    origin: DEFAULT_API_ORIGIN,
    bearerToken: reopened.apiKey,
    invalidTokenMessage: "Mistral Vibe login is not a valid API key (check for stray whitespace)",
    forbiddenActor: "key",
    env,
  });
}

export async function discover(
  scope: UsageScope = { kind: "global" },
  env: UsageEnvironment = systemEnvironment,
): Promise<UsageAccount[]> {
  const account = await discoverActiveLogin(scope, env);
  return account ? [account] : [];
}

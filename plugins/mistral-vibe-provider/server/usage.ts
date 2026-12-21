import type { OidcUsageInput, UsageInput } from "../shared/input.js";
import { join } from "node:path";
import { z } from "zod";
import {
  hashAccountKey,
  isWrapperLaunch,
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
  API_KEY_ENV,
  API_KEY_KEYRING_SERVICE,
  configuredTokenStore,
  isOidcEnabled,
  isValidHttpsOrigin,
  jwtEmail,
  matchingStoredTenant,
  oidcAccountKey,
  oidcIdTokenExpiresAtMs,
  oidcSubjectKey,
  readDotenvApiKey,
  readKeyringIfSupported,
  readOidcTokens,
  resolveEffectiveAuthMode,
  resolveOidcConfig,
  resolveVibeHome,
  systemEnvironment,
  type OidcTokens,
  type UsageEnvironment,
} from "./credentials.js";

export type { UsageEnvironment } from "./credentials.js";

const DEFAULT_API_ORIGIN = "https://api.mistral.ai";
const BUDGET_PATH = "/v1/billing/budget";
const WORKSPACES_PATH = "/v1/users/me/workspaces";
const WORKSPACES_PAGE_SIZE = 100;
const WORKSPACES_MAX_PAGES = 10;
const HTTP_TIMEOUT_MS = 15_000;

// Printable ASCII without spaces: the only tokens an HTTP header can carry, and Vibe refuses the rest.
const SENDABLE_TOKEN = /^[\x21-\x7e]+$/;

const BudgetSchema = z.object({
  usage_percentage: z.number().finite().nonnegative(),
  reset_at: z.string().datetime({ offset: true }).nullish(),
  payg_enabled: z.boolean().nullish(),
});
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
    extraId: "extra_usage",
    extraLabel: "Extra usage",
  },
  {
    field: "api_budget",
    id: "api_monthly",
    label: "API · Monthly",
    shortLabel: "API",
    extraId: "api_extra_usage",
    extraLabel: "API extra usage",
  },
] as const;

type ApiKeyInput = Exclude<UsageInput, { store: "oidc" }>;

async function readApiKey(input: ApiKeyInput, env: UsageEnvironment): Promise<string | undefined> {
  if (input.store === "env") return env.variables[API_KEY_ENV] || undefined;
  if (input.store === "keychain") {
    return readKeyringIfSupported(env, API_KEY_KEYRING_SERVICE, API_KEY_ENV);
  }
  return readDotenvApiKey(input.path);
}

interface TenantHeaders {
  "x-external-organization-id": string;
  "x-external-workspace-id"?: string;
}

function buildTenantHeaders(organizationId: string, workspaceId?: string): TenantHeaders {
  return {
    "x-external-organization-id": organizationId,
    ...(workspaceId ? { "x-external-workspace-id": workspaceId } : {}),
  };
}

type TenantResolution =
  | { status: "ok"; headers: TenantHeaders }
  | { status: "rejected"; httpStatus: number }
  | { status: "missing" };

async function discoverTenantHeaders(
  audience: string,
  idToken: string,
  workspaceSelection: string | undefined,
  env: UsageEnvironment,
): Promise<TenantResolution> {
  const base = audience.replace(/\/+$/, "");
  for (let page = 0; page < WORKSPACES_MAX_PAGES; page += 1) {
    const offset = page * WORKSPACES_PAGE_SIZE;
    const res = await env
      .fetch(`${base}${WORKSPACES_PATH}?limit=${WORKSPACES_PAGE_SIZE}&offset=${offset}`, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        headers: { Authorization: `Bearer ${idToken}`, Accept: "application/json" },
      })
      .catch(() => {
        throw new Error("Could not reach the Mistral workspace API");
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
          headers: buildTenantHeaders(workspace.organization_id, workspace.id),
        };
      }
    }
    if (parsed.data.workspaces.length < WORKSPACES_PAGE_SIZE) break;
  }
  return { status: "missing" };
}

async function resolveOidcTenantHeaders(
  input: OidcUsageInput,
  tokens: OidcTokens,
  env: UsageEnvironment,
): Promise<TenantResolution> {
  if (input.organizationId) {
    return {
      status: "ok",
      headers: buildTenantHeaders(input.organizationId, input.workspaceId),
    };
  }
  const storedTenant = matchingStoredTenant(tokens, input.workspaceId);
  if (storedTenant) {
    return {
      status: "ok",
      headers: buildTenantHeaders(
        storedTenant.organization_id,
        storedTenant.workspace_id || undefined,
      ),
    };
  }
  return discoverTenantHeaders(input.audience, tokens.id_token, input.workspaceId, env);
}

async function fetchBudgetReport(
  origin: string,
  headers: Record<string, string>,
  env: UsageEnvironment,
  forbiddenActor: "key" | "account",
): Promise<UsageReport> {
  const url = `${origin.replace(/\/+$/, "")}${BUDGET_PATH}`;
  const res = await env
    .fetch(url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      headers: { ...headers, Accept: "application/json" },
    })
    .catch(() => {
      // Never forward the raw error: a fetch failure can echo the request headers.
      throw new Error("Could not reach the Mistral billing API");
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
  // Vibe's billing contract describes monthly allowances. Preserve the original
  // Vibe window ID so saved pins continue to identify the same quota.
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

async function fetchOidcUsage(input: OidcUsageInput, env: UsageEnvironment): Promise<UsageReport> {
  if (!isValidHttpsOrigin(input.audience)) {
    throw new Error("Mistral Vibe OIDC configuration has an invalid audience URL");
  }
  const tokens = await readOidcTokens(input, env);
  if (!tokens) throw new Error("Mistral Vibe login store no longer exists");
  if (input.subjectKey && oidcSubjectKey(tokens) !== input.subjectKey) {
    throw new Error(
      "This Mistral Vibe login now belongs to a different account. Refresh the usage list.",
    );
  }
  const currentOrgId =
    input.organizationId ?? matchingStoredTenant(tokens, input.workspaceId)?.organization_id;
  if (input.expectedOrgId && currentOrgId && currentOrgId !== input.expectedOrgId) {
    throw new Error(
      "This Mistral Vibe login now belongs to a different account. Refresh the usage list.",
    );
  }

  const expiresAtMs = oidcIdTokenExpiresAtMs(tokens);
  if (expiresAtMs <= env.now()) {
    return unavailable({
      kind: "expired",
      expiresAt: new Date(expiresAtMs).toISOString(),
      refreshedBy: "vibe",
    });
  }
  if (!SENDABLE_TOKEN.test(tokens.id_token)) {
    throw new Error("Mistral Vibe OIDC token is invalid");
  }

  const tenant = await resolveOidcTenantHeaders(input, tokens, env);
  if (tenant.status === "rejected") {
    return unavailable({ kind: "rejected", status: tenant.httpStatus, refreshedBy: "vibe" });
  }
  if (tenant.status === "missing") {
    return unavailable({
      kind: "no_quota",
      detail: "No accessible Mistral workspace found for this account.",
    });
  }

  if (
    !SENDABLE_TOKEN.test(tenant.headers["x-external-organization-id"]) ||
    (tenant.headers["x-external-workspace-id"] &&
      !SENDABLE_TOKEN.test(tenant.headers["x-external-workspace-id"]))
  ) {
    throw new Error("Mistral Vibe OIDC tenant header is invalid");
  }

  return fetchBudgetReport(
    input.audience,
    { Authorization: `Bearer ${tokens.id_token}`, ...tenant.headers },
    env,
    "account",
  );
}

export async function fetchUsage(
  input: UsageInput,
  env: UsageEnvironment = systemEnvironment,
): Promise<UsageReport> {
  if (input.store === "oidc") return fetchOidcUsage(input, env);

  const apiKey = await readApiKey(input, env);
  if (!apiKey) throw new Error("Mistral Vibe login store no longer exists");
  // An invalid header value makes fetch throw an error that quotes the whole Bearer value.
  if (!SENDABLE_TOKEN.test(apiKey)) {
    throw new Error("Mistral Vibe login is not a valid API key (check for stray whitespace)");
  }

  return fetchBudgetReport(DEFAULT_API_ORIGIN, { Authorization: `Bearer ${apiKey}` }, env, "key");
}

/** What distinguishes one API-key login from another of the same store; keeps account keys stable. */
function accountLocator(input: ApiKeyInput): string {
  if (input.store === "env") return API_KEY_ENV;
  if (input.store === "keychain") return API_KEY_KEYRING_SERVICE;
  return input.path;
}

function apiKeyAccount(input: ApiKeyInput): UsageAccount {
  return {
    key: hashAccountKey(`mistral-vibe:${input.store}:${accountLocator(input)}`),
    harness: "Vibe",
    provider: "mistral-vibe",
    input,
  };
}

async function discoverOidcAccount(
  vibeHome: string,
  variables: Readonly<Record<string, string | undefined>>,
  env: UsageEnvironment,
): Promise<UsageAccount | undefined> {
  const tokenStore = configuredTokenStore(variables);
  if (tokenStore === "memory" || tokenStore === "invalid") return undefined;
  const config = resolveOidcConfig(variables);
  if (!config) return undefined;
  const baseLocator: OidcUsageInput = {
    store: "oidc",
    vibeHome,
    ...(tokenStore ? { tokenStore } : {}),
    issuer: config.issuer,
    clientId: config.clientId,
    audience: config.audience,
    ...(config.organizationId ? { organizationId: config.organizationId } : {}),
    ...(config.workspaceId ? { workspaceId: config.workspaceId } : {}),
  };
  const tokens = await readOidcTokens(baseLocator, env, variables);
  if (!tokens) return undefined;
  const key = oidcAccountKey(tokens, config.organizationId, config.workspaceId);
  const label = jwtEmail(tokens.id_token);
  const expectedOrgId =
    config.organizationId ?? matchingStoredTenant(tokens, config.workspaceId)?.organization_id;
  const input: OidcUsageInput = {
    ...baseLocator,
    subjectKey: oidcSubjectKey(tokens),
    ...(expectedOrgId ? { expectedOrgId } : {}),
  };
  return {
    key,
    ...(label ? { label } : {}),
    harness: "Vibe",
    provider: "mistral-vibe",
    input,
  };
}

async function discoverApiKeyAccount(
  vibeHome: string,
  variables: Readonly<Record<string, string | undefined>>,
  env: UsageEnvironment,
): Promise<UsageAccount | undefined> {
  const effectiveEnvKey = variables[API_KEY_ENV] || undefined;
  if (effectiveEnvKey) {
    // Only reference `{ store: "env" }` when the daemon environment holds this same key.
    // A launch- or session-only `MISTRAL_API_KEY` cannot be placed in `input`, and falling
    // through to local files or Keychain would report the wrong account.
    if (env.variables[API_KEY_ENV] === effectiveEnvKey) {
      return apiKeyAccount({ store: "env" });
    }
    return undefined;
  }

  const dotenvPath = join(vibeHome, ".env");
  if (await readDotenvApiKey(dotenvPath)) {
    return apiKeyAccount({ store: "dotenv", path: dotenvPath });
  }
  if (await readKeyringIfSupported(env, API_KEY_KEYRING_SERVICE, API_KEY_ENV, variables)) {
    return apiKeyAccount({ store: "keychain" });
  }
  return undefined;
}

function scopedVariables(
  scope: UsageScope,
  env: UsageEnvironment,
): { variables: Readonly<Record<string, string | undefined>>; homeDir: string } {
  if (scope.kind === "session") {
    const variables = scope.launch ? { ...scope.env, ...scope.launch.env } : scope.env;
    const homeDir = variables["HOME"] || variables["USERPROFILE"] || env.homeDir;
    return { variables, homeDir };
  }
  const variables = scope.launch ? { ...env.variables, ...scope.launch.env } : env.variables;
  const homeDir = scope.launch
    ? variables["HOME"] || variables["USERPROFILE"] || env.homeDir
    : env.homeDir;
  return { variables, homeDir };
}

/**
 * Discovers the active Mistral Vibe login (OIDC auth account or API key) for `scope`,
 * matching Vibe 3.2.7's auth-mechanism precedence and storage layout across macOS, Linux,
 * and Windows.
 */
export async function discover(
  scope: UsageScope = { kind: "global" },
  env: UsageEnvironment = systemEnvironment,
): Promise<UsageAccount[]> {
  if (scope.kind === "session" && scope.provider !== "mistral-vibe") return [];
  if (isWrapperLaunch({ launch: scope.launch, expectedBinary: "vibe-acp" })) return [];

  const { variables, homeDir } = scopedVariables(scope, env);
  const vibeHome = resolveVibeHome(variables, homeDir);
  const mode = await resolveEffectiveAuthMode(variables, vibeHome);

  if (mode === "oidc") {
    const account = await discoverOidcAccount(vibeHome, variables, env);
    return account ? [account] : [];
  }
  if (mode === "api_key") {
    const account = await discoverApiKeyAccount(vibeHome, variables, env);
    return account ? [account] : [];
  }

  // Auto mode (no persisted auth_mechanism.json and no env MISTRAL_API_KEY):
  // when OIDC is enabled (default in Vibe 3.2.7), a stored OIDC session wins over
  // legacy API keys; when disabled, durable API keys win and an existing OIDC session
  // still resolves as a rollback safeguard.
  if (isOidcEnabled(variables)) {
    const oidc = await discoverOidcAccount(vibeHome, variables, env);
    if (oidc) return [oidc];
    const apiKey = await discoverApiKeyAccount(vibeHome, variables, env);
    return apiKey ? [apiKey] : [];
  }

  const apiKey = await discoverApiKeyAccount(vibeHome, variables, env);
  if (apiKey) return [apiKey];
  const oidc = await discoverOidcAccount(vibeHome, variables, env);
  return oidc ? [oidc] : [];
}

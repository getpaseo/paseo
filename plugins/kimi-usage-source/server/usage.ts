import type { UsageInput } from "../shared/input.js";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { z } from "zod";
import {
  toneFromUsedPct,
  unavailable,
  type UsageAccount,
  type UsageBalance,
  type UsageScope,
  windowFromUsedPct,
  type UsageReport,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";

const ApiNumberSchema = z.coerce.number().finite();
const ApiOptionalStringSchema = z.preprocess(
  (value) => (value == null ? undefined : value),
  z.coerce.string().optional(),
);

const KIMI_CODE_BASE_URL = "https://api.kimi.com/coding/v1";

// The Kimi CLI's official deployments. A login writes its token to a credential
// slot derived from the deployment, so a global (.ai) login never touches
// kimi-code.json. Mirrors resolveKimiCodeOAuthKey in the Kimi CLI.
const KIMI_CODE_DEPLOYMENTS = [
  { oauthHost: "https://auth.kimi.com", baseUrl: KIMI_CODE_BASE_URL },
  { oauthHost: "https://auth.kimi.ai", baseUrl: "https://api.kimi.ai/coding/v1" },
];

function credentialSlot(deployment: { oauthHost: string; baseUrl: string }): string {
  if (deployment.baseUrl === KIMI_CODE_BASE_URL) return "kimi-code";
  const hash = createHash("sha256").update(JSON.stringify(deployment)).digest("hex");
  return `kimi-code-env-${hash.slice(0, 16)}`;
}

const KimiUsageFieldsSchema = z.object({
  limit: ApiOptionalStringSchema,
  used: ApiOptionalStringSchema,
  remaining: ApiOptionalStringSchema,
  resetTime: ApiOptionalStringSchema,
  resetAt: ApiOptionalStringSchema,
  reset_time: ApiOptionalStringSchema,
  reset_at: ApiOptionalStringSchema,
  name: ApiOptionalStringSchema,
  title: ApiOptionalStringSchema,
  scope: ApiOptionalStringSchema,
  duration: z.unknown().optional(),
  timeUnit: ApiOptionalStringSchema,
});

const KimiUsageLimitSchema = z
  .object({
    window: z.unknown().optional(),
    detail: z.unknown().optional(),
  })
  .passthrough();

const KimiUsageResponseSchema = z.object({
  usage: z.unknown().nullish(),
  usages: z.unknown().nullish(),
  limits: z.unknown().nullish(),
});

const KimiUsagesSchema = z.record(z.string(), z.unknown());
const KimiUsageEntrySchema = z.object({
  used_ratio: ApiNumberSchema.nullish(),
  reset_time: ApiOptionalStringSchema,
});
const MONTHLY_WINDOWS = [{ id: "limit_month_total", label: "Monthly total" }] as const;

type KimiUsageFields = z.infer<typeof KimiUsageFieldsSchema>;
type KimiUsageLimit = z.infer<typeof KimiUsageLimitSchema>;

function parseUsageFields(value: unknown): KimiUsageFields | null {
  const parsed = KimiUsageFieldsSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function usedPctFromFields(fields: KimiUsageFields): number | null {
  const limit = fields.limit === undefined ? null : Number(fields.limit);
  const used = fields.used === undefined ? null : Number(fields.used);
  const remaining = fields.remaining === undefined ? null : Number(fields.remaining);

  if (limit === null || !Number.isFinite(limit) || limit <= 0) return null;

  let usedValue: number | null = null;
  if (used !== null && Number.isFinite(used)) {
    usedValue = used;
  } else if (remaining !== null && Number.isFinite(remaining)) {
    usedValue = limit - remaining;
  }

  return usedValue === null ? null : Math.max(0, Math.min(100, (usedValue / limit) * 100));
}

function resetTimeFromFields(fields: KimiUsageFields): string | null {
  return fields.resetTime ?? fields.resetAt ?? fields.reset_time ?? fields.reset_at ?? null;
}

function explicitUsageLabel(...fields: Array<KimiUsageFields | null>): string | null {
  for (const field of fields) {
    if (!field) continue;
    const label = field.name ?? field.title ?? field.scope;
    if (label?.trim()) return label.trim();
  }
  return null;
}

function durationFrom(value: unknown): number | null {
  const duration = Number(value);
  return Number.isFinite(duration) && duration > 0 ? duration : null;
}

function durationLabel(duration: number | null, timeUnit: string | undefined): string | null {
  if (duration === null || !timeUnit) return null;

  const normalizedUnit = timeUnit.replace(/^TIME_UNIT_/i, "").toUpperCase();
  if (normalizedUnit === "MINUTE") {
    if (duration % 60 === 0) return `${duration / 60}-hour limit`;
    return `${duration}-minute limit`;
  }
  if (normalizedUnit === "HOUR") return `${duration}-hour limit`;
  if (normalizedUnit === "DAY") return `${duration}-day limit`;
  if (normalizedUnit === "WEEK") return `${duration}-week limit`;
  if (normalizedUnit === "SECOND") return `${duration}-second limit`;
  return null;
}

function idPart(value: string | number): string {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function hasUsageData(fields: KimiUsageFields | null): fields is KimiUsageFields {
  return (
    fields !== null &&
    (fields.limit !== undefined || fields.used !== undefined || fields.remaining !== undefined)
  );
}

function limitFields(limit: KimiUsageLimit): {
  fields: KimiUsageFields | null;
  metadata: KimiUsageFields | null;
} {
  const metadata = parseUsageFields(limit);
  const detail = parseUsageFields(limit.detail);
  return {
    fields: hasUsageData(detail) ? detail : metadata,
    metadata,
  };
}

function windowMetadata(limit: KimiUsageLimit): KimiUsageFields | null {
  return parseUsageFields(limit.window);
}

function limitIdentity(input: {
  metadata: KimiUsageFields | null;
  fields: KimiUsageFields;
  window: KimiUsageFields | null;
  index: number;
}): { id: string; label: string } {
  const label = explicitUsageLabel(input.metadata, input.fields);
  const duration = durationFrom(
    input.window?.duration ?? input.metadata?.duration ?? input.fields.duration,
  );
  const timeUnit = input.window?.timeUnit ?? input.metadata?.timeUnit ?? input.fields.timeUnit;
  const generatedLabel = duration === null ? null : durationLabel(duration, timeUnit);

  if (duration !== null && timeUnit) {
    return {
      id: `coding_limit_${idPart(duration)}_${idPart(timeUnit)}`,
      label: label ?? generatedLabel ?? `Limit ${input.index + 1}`,
    };
  }

  if (label) {
    return { id: `coding_limit_${idPart(label)}`, label };
  }

  return {
    id: `coding_limit_${input.index + 1}`,
    label: generatedLabel ?? `Limit ${input.index + 1}`,
  };
}

function windowFromFields(input: {
  id: string;
  label: string;
  fields: KimiUsageFields;
}): UsageWindow {
  const usedPct = usedPctFromFields(input.fields);
  return windowFromUsedPct({
    id: input.id,
    label: input.label,
    utilizationPct: usedPct,
    resetsAt: resetTimeFromFields(input.fields),
    tone: toneFromUsedPct(usedPct),
  });
}

function uniqueUsageId(baseId: string, seenIds: Set<string>): string {
  let id = baseId;
  let suffix = 2;
  while (seenIds.has(id)) {
    id = `${baseId}_${suffix}`;
    suffix += 1;
  }
  seenIds.add(id);
  return id;
}

function kimiUsageFromPayload(payload: unknown): {
  windows: UsageWindow[];
  balances: UsageBalance[];
} {
  const response = KimiUsageResponseSchema.parse(payload);
  const windows: UsageWindow[] = [];
  // The five-hour quota is a window now, so no absolute balances are reported.
  const balances: UsageBalance[] = [];
  const seenIds = new Set<string>();
  const usage = parseUsageFields(response.usage);
  const usages = KimiUsagesSchema.safeParse(response.usages).data;

  if (hasUsageData(usage)) {
    windows.push(
      windowFromFields({
        id: uniqueUsageId("coding_usage", seenIds),
        // Top-level usage reports no period unless it supplies duration metadata.
        label:
          explicitUsageLabel(usage) ??
          durationLabel(durationFrom(usage.duration), usage.timeUnit) ??
          "Usage limit",
        fields: usage,
      }),
    );
  }

  const limits = Array.isArray(response.limits) ? response.limits : [];
  for (const [index, rawLimit] of limits.entries()) {
    const parsedLimit = KimiUsageLimitSchema.safeParse(rawLimit);
    if (!parsedLimit.success) {
      continue;
    }

    const limit = parsedLimit.data;
    const { fields, metadata } = limitFields(limit);
    if (!hasUsageData(fields)) {
      continue;
    }

    const window = windowMetadata(limit);
    const identity = limitIdentity({ metadata, fields, window, index });
    windows.push(
      windowFromFields({
        id: uniqueUsageId(identity.id, seenIds),
        label: identity.label,
        fields,
      }),
    );
  }

  for (const { id, label } of MONTHLY_WINDOWS) {
    const entry = KimiUsageEntrySchema.safeParse(usages?.[id]).data;
    if (entry?.used_ratio == null) continue;
    const usedPct = Math.max(0, Math.min(100, Math.round(entry.used_ratio * 10000) / 100));
    windows.push(
      windowFromUsedPct({
        id,
        label,
        utilizationPct: usedPct,
        resetsAt: entry.reset_time,
        tone: toneFromUsedPct(usedPct),
      }),
    );
  }

  return { windows, balances };
}

const KimiAuthSchema = z
  .object({
    access_token: z.string().nullish(),
    refresh_token: z.string().nullish(),
    expires_at: ApiNumberSchema.nullish(),
    expires_in: ApiNumberSchema.nullish(),
    scope: z.string().nullish(),
    token_type: z.string().nullish(),
  })
  .passthrough();

type KimiAuth = z.infer<typeof KimiAuthSchema>;
type KimiCredentials = KimiAuth & { access_token: string };

export async function fetchUsage(
  input: UsageInput,
  fetchApi: typeof fetch = fetch,
): Promise<UsageReport> {
  async function callUsageApi(token: string): Promise<Response> {
    return fetchApi(`${input.baseUrl ?? KIMI_CODE_BASE_URL}/usages`, {
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
    });
  }

  const credentials = await readCredentials(input);
  if (!credentials) throw new Error("Kimi login store no longer exists");
  if (credentials.expires_at != null && credentials.expires_at * 1000 <= Date.now())
    return unavailable({
      kind: "expired",
      expiresAt: new Date(credentials.expires_at * 1000).toISOString(),
      refreshedBy: "kimi",
    });

  const res = await callUsageApi(credentials.access_token);

  if (res.status === 401 || res.status === 403)
    return unavailable({ kind: "rejected", status: res.status });
  if (!res.ok) throw new Error(`Kimi usage API returned ${res.status}`);

  const { windows, balances } = kimiUsageFromPayload(await res.json());

  return {
    status: "available",
    planLabel: undefined,
    windows,
    balances,
    details: [],
  };
}

async function readCredentials(input: UsageInput): Promise<KimiCredentials | undefined> {
  if (input.store === "env") {
    const token = process.env[input.locator];
    return token ? { access_token: token } : undefined;
  }
  try {
    const credentials = KimiAuthSchema.parse(JSON.parse(await fs.readFile(input.locator, "utf8")));
    return credentials.access_token
      ? { ...credentials, access_token: credentials.access_token }
      : undefined;
  } catch {
    return undefined;
  }
}
const OPENCODE_KIMI_PROVIDERS = new Set(["kimi-for-coding", "kimi"]);
// Extra Kimi logins live next to the default home, e.g. ~/.kimi-code-b.
const SIBLING_HOME_PATTERN = /^\.kimi-code-.+$/;

/** Stable login key, so rotating a token never creates a new usage card. */
function homeKey(home: string): string {
  return createHash("sha256").update(home).digest("hex").slice(0, 16);
}

/**
 * A login to another deployment leaves the old slot behind with a dead token, so
 * within a home prefer the latest expiry.
 */
async function credentialsForHome(
  candidateHome: string,
): Promise<{ input: UsageInput; accessToken: string; expiresAt: number } | undefined> {
  let found: { input: UsageInput; accessToken: string; expiresAt: number } | undefined;
  for (const deployment of KIMI_CODE_DEPLOYMENTS) {
    const input: UsageInput = {
      store: "file",
      locator: join(candidateHome, "credentials", `${credentialSlot(deployment)}.json`),
      baseUrl: deployment.baseUrl,
    };
    const credentials = await readCredentials(input);
    if (!credentials) continue;
    const expiresAt = credentials.expires_at ?? Number.POSITIVE_INFINITY;
    if (!found || expiresAt > found.expiresAt) {
      found = { input, accessToken: credentials.access_token, expiresAt };
    }
  }
  return found;
}

async function siblingHomes(primaryHome: string): Promise<string[]> {
  const parent = dirname(primaryHome);
  let entries;
  try {
    entries = await fs.readdir(parent, { withFileTypes: true });
  } catch {
    return [];
  }
  const homes: string[] = [];
  for (const name of entries
    .filter((entry) => entry.isDirectory() && SIBLING_HOME_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort()) {
    const candidateHome = join(parent, name);
    if (await credentialsForHome(candidateHome)) homes.push(candidateHome);
  }
  return homes;
}

/**
 * KIMI_CODE_HOMES wins when set; otherwise the configured home, its sibling
 * logins, and the legacy home. The configured home stays ahead of the legacy
 * fallback, even if that fallback holds a newer token.
 */
async function resolveHomes(
  env: NodeJS.ProcessEnv,
  home: string,
  { includeSiblings }: { includeSiblings: boolean },
): Promise<string[]> {
  const configured = env.KIMI_CODE_HOMES?.split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (configured?.length) return [...new Set(configured)];
  const primaryHome = env.KIMI_CODE_HOME || join(home, ".kimi-code");
  const homes = [primaryHome];
  if (includeSiblings) homes.push(...(await siblingHomes(primaryHome)));
  homes.push(join(home, ".kimi"));
  return [...new Set(homes)];
}

function homeLabel(
  home: string,
  defaultHome: string,
  usedLabels: Map<string, number>,
): string | undefined {
  if (home === defaultHome) return undefined;
  const name = basename(home).replace(/^\./, "");
  const siblingSuffix = name.match(/^kimi-code-(.+)$/)?.[1];
  const label = siblingSuffix
    ? `Kimi ${siblingSuffix.length === 1 ? siblingSuffix.toUpperCase() : siblingSuffix}`
    : name;
  const seen = (usedLabels.get(label) ?? 0) + 1;
  usedLabels.set(label, seen);
  return seen === 1 ? label : `${label} ${seen}`;
}

async function homeAccounts(
  env: NodeJS.ProcessEnv,
  home: string,
  { includeSiblings, single }: { includeSiblings: boolean; single: boolean },
): Promise<UsageAccount[]> {
  const homes = await resolveHomes(env, home, { includeSiblings });
  const defaultHome = env.KIMI_CODE_HOME || join(home, ".kimi-code");
  const accounts: UsageAccount[] = [];
  const usedLabels = new Map<string, number>();
  const seenTokens = new Set<string>();
  for (const candidateHome of homes) {
    const credentials = await credentialsForHome(candidateHome);
    if (!credentials) continue;
    // One login may exist under several homes; keep a single card for it.
    const tokenHash = createHash("sha256").update(credentials.accessToken).digest("hex");
    if (seenTokens.has(tokenHash)) continue;
    seenTokens.add(tokenHash);
    const label = homeLabel(candidateHome, defaultHome, usedLabels);
    accounts.push({
      key: homeKey(candidateHome),
      ...(label ? { label } : {}),
      input: credentials.input,
    });
    if (single) break;
  }
  return accounts;
}

async function envAccount(
  env: NodeJS.ProcessEnv,
  { matchHostEnv }: { matchHostEnv: boolean },
): Promise<UsageAccount | undefined> {
  for (const locator of ["KIMI_TOKEN", "KIMI_API_KEY"]) {
    const value = env[locator];
    if (value && (!matchHostEnv || value === process.env[locator])) {
      const input: UsageInput = { store: "env", locator };
      if (await readCredentials(input)) return { key: "default", input };
    }
  }
  return undefined;
}

async function discoverFromEnv(
  env: NodeJS.ProcessEnv,
  { matchHostEnv = false }: { matchHostEnv?: boolean } = {},
): Promise<UsageAccount[]> {
  const account = await envAccount(env, { matchHostEnv });
  // File stores reflect the host CLI login (matching Host -> Usage).
  const home = matchHostEnv ? env.HOME || env.USERPROFILE || homedir() : homedir();
  const homes = await homeAccounts(env, home, {
    includeSiblings: !matchHostEnv,
    single: matchHostEnv,
  });
  if (matchHostEnv) return account ? [account] : homes;
  return account ? [account, ...homes] : homes;
}

export async function discover(): Promise<UsageAccount[]> {
  return discoverFromEnv(process.env);
}

export async function discoverSession(
  scope: Extract<UsageScope, { kind: "session" }>,
): Promise<UsageAccount[]> {
  const modelProvider = scope.model?.includes("/") ? scope.model.split("/", 1)[0] : undefined;
  const matches =
    scope.provider === "kimi" ||
    (scope.provider === "opencode" && OPENCODE_KIMI_PROVIDERS.has(modelProvider ?? ""));
  if (!matches) return [];
  return discoverFromEnv(scope.env, { matchHostEnv: true });
}

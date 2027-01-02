import type { UsageInput } from "../shared/input.js";
import { homedir } from "node:os";
import { z } from "zod";
import { KIMI_CODE_BASE_URL, readKimiCredentials, resolveKimiAccounts } from "./accounts.js";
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

  const credentials = await readKimiCredentials(input);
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

const OPENCODE_KIMI_PROVIDERS = new Set(["kimi-for-coding", "kimi"]);

async function envAccount(
  env: NodeJS.ProcessEnv,
  { matchHostEnv }: { matchHostEnv: boolean },
): Promise<UsageAccount | undefined> {
  for (const locator of ["KIMI_TOKEN", "KIMI_API_KEY"]) {
    const value = env[locator];
    if (value && (!matchHostEnv || value === process.env[locator])) {
      const input: UsageInput = { store: "env", locator };
      if (await readKimiCredentials(input)) return { key: "default", input };
    }
  }
  return undefined;
}

interface DiscoverOptions {
  matchHostEnv?: boolean;
  fetchApi?: typeof fetch;
}

async function discoverFromEnv(
  env: NodeJS.ProcessEnv,
  { matchHostEnv = false, fetchApi = fetch }: DiscoverOptions = {},
): Promise<UsageAccount[]> {
  const account = await envAccount(env, { matchHostEnv });
  // File stores reflect the host CLI login (matching Host -> Usage).
  const home = matchHostEnv ? env.HOME || env.USERPROFILE || homedir() : homedir();
  const resolved = await resolveKimiAccounts({
    env,
    home,
    includeSiblings: !matchHostEnv,
    single: matchHostEnv,
    fetchApi,
  });
  const homes = resolved.map((resolvedAccount) => {
    const usageAccount: UsageAccount = {
      key: resolvedAccount.usageKey,
      input: resolvedAccount.input,
    };
    if (resolvedAccount.label) usageAccount.label = resolvedAccount.label;
    return usageAccount;
  });
  if (matchHostEnv) return account ? [account] : homes;
  return account ? [account, ...homes] : homes;
}

export async function discover(fetchApi: typeof fetch = fetch): Promise<UsageAccount[]> {
  return discoverFromEnv(process.env, { fetchApi });
}

export async function discoverSession(
  scope: Extract<UsageScope, { kind: "session" }>,
  fetchApi: typeof fetch = fetch,
): Promise<UsageAccount[]> {
  const modelProvider = scope.model?.includes("/") ? scope.model.split("/", 1)[0] : undefined;
  const matches =
    scope.provider === "kimi" ||
    (scope.provider === "opencode" && OPENCODE_KIMI_PROVIDERS.has(modelProvider ?? ""));
  if (!matches) return [];
  return discoverFromEnv(scope.env, { matchHostEnv: true, fetchApi });
}

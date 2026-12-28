import type { UsageInput } from "../shared/input.js";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  toneFromUsedPct,
  usedPctOf,
  unavailable,
  type UsageAccount,
  type UsageScope,
  windowFromUsedPct,
  type UsageReport,
  type UsageWindow,
  type UsageBalance,
} from "@getpaseo/plugin/server/usage";

const ApiNumberSchema = z.coerce.number().finite();
const ApiOptionalStringSchema = z.preprocess(
  (value) => (value == null ? undefined : value),
  z.coerce.string().optional(),
);

const GrokUsageResponseSchema = z.object({
  config: z
    .object({
      monthlyLimit: z
        .object({
          val: ApiNumberSchema.optional(),
        })
        .nullish(),
      used: z
        .object({
          val: ApiNumberSchema.optional(),
        })
        .nullish(),
      creditUsagePercent: ApiNumberSchema.optional(),
      currentPeriod: z
        .object({
          type: ApiOptionalStringSchema,
          end: ApiOptionalStringSchema,
        })
        .nullish(),
    })
    .nullish(),
  usage: z
    .object({
      creditUsage: ApiNumberSchema.optional(),
    })
    .nullish(),
});

/** Resolve a Grok CLI token from ~/.grok/auth.json (legacy or current nested shape). */
export function extractGrokTokenFromAuth(auth: unknown): string | null {
  if (auth == null || typeof auth !== "object" || Array.isArray(auth)) return null;
  const record = auth as Record<string, unknown>;

  const topLevel = record["access_token"];
  if (typeof topLevel === "string" && topLevel.length > 0) {
    return topLevel;
  }

  const entries = Object.entries(record);
  const preferred = entries.filter(([key]) => key.startsWith("https://auth.x.ai::"));
  const candidates = preferred.length > 0 ? preferred : entries;

  for (const [, value] of candidates) {
    if (value == null || typeof value !== "object" || Array.isArray(value)) continue;
    const nestedKey = (value as Record<string, unknown>)["key"];
    if (typeof nestedKey === "string" && nestedKey.length > 0) {
      return nestedKey;
    }
  }

  return null;
}

function grokCreditBalance(response: z.infer<typeof GrokUsageResponseSchema>): UsageBalance | null {
  const limit = response.config?.monthlyLimit?.val ?? null;
  const used = response.config?.used?.val ?? response.usage?.creditUsage ?? null;
  if (limit === null && used === null) return null;
  return {
    // Only the named monthly allowance establishes a monthly credit bucket.
    id: limit === null ? "credits" : "monthly_credits",
    label: limit === null ? "Credits" : "Monthly credits",
    shortLabel: limit === null ? "cr" : "cr mo",
    used,
    remaining: limit !== null && used !== null ? Math.max(0, limit - used) : null,
    limit,
    unit: "credits",
    tone: toneFromUsedPct(usedPctOf(used, limit)),
  };
}

function grokUsageWindow(response: z.infer<typeof GrokUsageResponseSchema>): UsageWindow | null {
  const percent = response.config?.creditUsagePercent;
  if (typeof percent !== "number") return null;
  const period = response.config?.currentPeriod;
  const names = {
    USAGE_PERIOD_TYPE_WEEKLY: { id: "weekly", label: "Weekly", shortLabel: "wk" },
    USAGE_PERIOD_TYPE_MONTHLY: { id: "monthly", label: "Monthly", shortLabel: "mo" },
  };
  // An absent or unfamiliar enum does not establish a monthly duration.
  const name = names[period?.type as keyof typeof names] ?? {
    id: `period:${period?.type || "unknown"}`,
    label: period?.type || "Current period",
    shortLabel: "",
  };
  return windowFromUsedPct({
    ...name,
    utilizationPct: percent,
    resetsAt: period?.end ?? null,
    tone: toneFromUsedPct(percent),
  });
}

export async function fetchUsage(
  input: UsageInput,
  fetchApi: typeof fetch = fetch,
): Promise<UsageReport> {
  const token = await readToken(input);
  if (!token) throw new Error("Grok login store no longer exists");

  // The Grok CLI's /usage uses ?format=credits; without it, unified-billing accounts
  // get a zeroed legacy monthly shape (monthlyLimit.val 0) instead of real usage.
  const res = await fetchApi("https://cli-chat-proxy.grok.com/v1/billing?format=credits", {
    signal: AbortSignal.timeout(15_000),
    headers: {
      Authorization: `Bearer ${token}`,
      "X-XAI-Token-Auth": "xai-grok-cli",
      Accept: "application/json",
    },
  });

  if (res.status === 401 || res.status === 403) {
    const expiresAt = await readRefreshableExpiry(input);
    if (expiresAt) return unavailable({ kind: "expired", expiresAt, refreshedBy: "grok" });
    return unavailable({ kind: "rejected", status: res.status });
  }
  if (!res.ok) throw new Error(`Grok usage API returned ${res.status}`);

  const resp = GrokUsageResponseSchema.parse(await res.json());
  const balance = grokCreditBalance(resp);
  const window = grokUsageWindow(resp);

  return {
    status: "available",
    planLabel: undefined,
    windows: window ? [window] : [],
    balances: balance ? [balance] : [],
    details: [],
  };
}

async function readToken(input: UsageInput): Promise<string | undefined> {
  if (input.store === "env") return process.env[input.locator];
  try {
    return (
      extractGrokTokenFromAuth(JSON.parse(await fs.readFile(input.locator, "utf8"))) ?? undefined
    );
  } catch {
    return undefined;
  }
}

const RefreshableLoginSchema = z.object({
  refresh_token: z.string().min(1),
  expires_at: z.string().datetime({ offset: true }),
});

/** Expiry of a lapsed xAI login that the Grok CLI renews by itself on its next start. */
async function readRefreshableExpiry(input: UsageInput): Promise<string | undefined> {
  if (input.store !== "file") return undefined;
  try {
    const auth: Record<string, unknown> = JSON.parse(await fs.readFile(input.locator, "utf8"));
    // With a unified Cursor session the CLI leaves the xAI entry expired, so running it is no remedy.
    if ("cursor::session" in auth) return undefined;
    const entry = Object.entries(auth).find(([key]) => key.startsWith("https://auth.x.ai::"));
    const login = RefreshableLoginSchema.parse(entry?.[1]);
    const expires = new Date(login.expires_at);
    return expires.getTime() <= Date.now() ? expires.toISOString() : undefined;
  } catch {
    return undefined;
  }
}

const OPENCODE_GROK_PROVIDERS = new Set(["xai", "grok"]);

async function discoverFromEnv(
  env: NodeJS.ProcessEnv,
  { matchHostEnv = false }: { matchHostEnv?: boolean } = {},
): Promise<UsageAccount[]> {
  const candidates: UsageInput[] = [];
  for (const locator of ["GROK_API_KEY", "GROK_TOKEN"]) {
    const value = env[locator];
    if (value && (!matchHostEnv || value === process.env[locator])) {
      candidates.push({ store: "env", locator });
    }
  }
  // File store reflects the host CLI login (matching Host -> Usage).
  const home = matchHostEnv ? env.HOME || env.USERPROFILE || homedir() : homedir();
  candidates.push({ store: "file", locator: join(home, ".grok", "auth.json") });
  for (const input of candidates) if (await readToken(input)) return [{ key: "default", input }];
  return [];
}

export async function discover(): Promise<UsageAccount[]> {
  return discoverFromEnv(process.env);
}

export async function discoverSession(
  scope: Extract<UsageScope, { kind: "session" }>,
): Promise<UsageAccount[]> {
  const modelProvider = scope.model?.includes("/") ? scope.model.split("/", 1)[0] : undefined;
  const matches =
    scope.provider === "grok" ||
    (scope.provider === "opencode" && OPENCODE_GROK_PROVIDERS.has(modelProvider ?? ""));
  if (!matches) return [];
  return discoverFromEnv(scope.env, { matchHostEnv: true });
}

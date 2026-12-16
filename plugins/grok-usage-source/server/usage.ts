import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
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

const MAX_STDOUT_BYTES = 256 * 1024;

const GrokCliUsageSchema = z.object({
  status: z.literal("ok"),
  plan: z.string().nullish(),
  period: z.string().nullish(),
  usedPercent: z.number().finite().nonnegative(),
  resetsAt: z.string().datetime({ offset: true }).nullish(),
});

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

  const entries = Object.entries(record).filter(([key]) => key !== "cursor::session");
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

function grokUsageWindow(
  percent: number,
  period?: string | null,
  resetsAt?: string | null,
): UsageWindow {
  let name;
  if (period === "USAGE_PERIOD_TYPE_WEEKLY" || period === "weekly") {
    name = { id: "weekly", label: "Weekly", shortLabel: "wk" };
  } else if (period === "USAGE_PERIOD_TYPE_MONTHLY" || period === "monthly") {
    name = { id: "monthly", label: "Monthly", shortLabel: "mo" };
  } else {
    name = {
      id: `period:${period || "unknown"}`,
      label: period || "Current period",
      shortLabel: "",
    };
  }
  return windowFromUsedPct({
    ...name,
    utilizationPct: percent,
    resetsAt: resetsAt ?? null,
    tone: toneFromUsedPct(percent),
  });
}

export async function runGrokUsage(timeoutMs = 18_500): Promise<string> {
  const child = spawnProcess("grok", ["usage", "--json"], {
    cwd: homedir(),
    env: { ...process.env, NO_COLOR: "1" },
    stdio: ["ignore", "pipe", "ignore"],
    detached: process.platform !== "win32",
  });

  function signalTree(signal: NodeJS.Signals) {
    if (process.platform !== "win32" && child.pid !== undefined) {
      try {
        // A wrapper may exit before its descendants release the stdout pipe.
        process.kill(-child.pid, signal);
        return;
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ESRCH") return;
      }
    }
    void terminateProcess(child, signal).catch(() => child.kill(signal));
  }

  const chunks: Buffer[] = [];
  let bytes = 0;
  let failure: Error | undefined;
  let forceKill: ReturnType<typeof setTimeout> | undefined;
  const timeout = setTimeout(() => stop("Grok usage timed out"), timeoutMs);
  function stop(message: string) {
    if (failure) return;
    failure = new Error(message);
    if (process.platform === "win32") {
      // The SDK terminates the entire Windows process tree in one call.
      signalTree("SIGKILL");
      return;
    }
    signalTree("SIGTERM");
    forceKill = setTimeout(() => signalTree("SIGKILL"), 500);
  }

  try {
    return await new Promise<string>((resolve, reject) => {
      child.once("error", reject);
      child.stdout?.on("data", (chunk: Buffer) => {
        if (failure) return;
        bytes += chunk.length;
        if (bytes > MAX_STDOUT_BYTES) return stop("Grok usage exceeded output limit");
        chunks.push(chunk);
      });
      child.once("close", (code) => {
        if (failure) reject(failure);
        else if (code !== 0) reject(new Error("Grok usage command failed"));
        else resolve(Buffer.concat(chunks).toString("utf8"));
      });
    });
  } finally {
    clearTimeout(timeout);
    clearTimeout(forceKill);
    if (failure && process.platform !== "win32") signalTree("SIGKILL");
  }
}

async function fetchCliUsage(run: () => Promise<string>): Promise<UsageReport> {
  let data: z.infer<typeof GrokCliUsageSchema>;
  try {
    data = GrokCliUsageSchema.parse(JSON.parse(await run()));
  } catch {
    // Process errors can contain stdout and stderr with private account data.
    throw new Error("Grok CLI usage unavailable");
  }
  return {
    status: "available",
    planLabel: data.plan ?? undefined,
    windows: [grokUsageWindow(data.usedPercent, data.period?.toLowerCase(), data.resetsAt)],
    balances: [],
    details: [],
  };
}

export async function fetchUsage(
  input: UsageInput,
  fetchApi: typeof fetch = fetch,
  runCli: () => Promise<string> = runGrokUsage,
): Promise<UsageReport> {
  const login = await readLogin(input);
  if (login?.kind === "cli") return fetchCliUsage(runCli);
  const token = login?.token;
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

  if (res.status === 401 || res.status === 403)
    return unavailable({ kind: "rejected", status: res.status });
  if (!res.ok) throw new Error(`Grok usage API returned ${res.status}`);

  const resp = GrokUsageResponseSchema.parse(await res.json());
  const balance = grokCreditBalance(resp);
  const percent = resp.config?.creditUsagePercent;
  const period = resp.config?.currentPeriod;

  return {
    status: "available",
    planLabel: undefined,
    windows: percent === undefined ? [] : [grokUsageWindow(percent, period?.type, period?.end)],
    balances: balance ? [balance] : [],
    details: [],
  };
}

type Login = { kind: "cli" } | { kind: "token"; token: string };

async function readLogin(input: UsageInput): Promise<Login | undefined> {
  if (input.store === "env") {
    const token = process.env[input.locator];
    return token ? { kind: "token", token } : undefined;
  }
  try {
    const auth = JSON.parse(await fs.readFile(input.locator, "utf8"));
    const token = extractGrokTokenFromAuth(auth);
    if (token) return { kind: "token", token };
    // The CLI owns unified sessions and can only report the host user's account.
    const key = auth?.["cursor::session"]?.key;
    if (typeof key === "string" && key && input.locator === join(homedir(), ".grok", "auth.json")) {
      return { kind: "cli" };
    }
    return undefined;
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
  for (const input of candidates) if (await readLogin(input)) return [{ key: "default", input }];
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

import type { UsageInput } from "../shared/input.js";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { execCommand } from "@getpaseo/plugin/server";
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageAccount,
  type UsageDetail,
  type UsageReport,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";

const BUDGET_URL = "https://api.mistral.ai/v1/billing/budget";
const API_KEY_ENV = "MISTRAL_API_KEY";
// Vibe stores its login under this service, with the env var name as the account.
const KEYCHAIN_SERVICE = "ai.mistral.vibe";
const KEYCHAIN_TIMEOUT_MS = 2_000;

const BudgetSchema = z.object({
  usage_percentage: z.number().finite().nonnegative(),
  reset_at: z.string().datetime({ offset: true }).nullish(),
  payg_enabled: z.boolean().nullish(),
});
const BudgetResponseSchema = z.object({
  vibe_budget: z.unknown().optional(),
  api_budget: z.unknown().optional(),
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

function vibeHome(env: UsageEnvironment): string {
  return env.variables["VIBE_HOME"] || join(env.homeDir, ".vibe");
}

// Vibe reads `$VIBE_HOME/.env` with python-dotenv, so a line here means what it means there:
// optional `export`, quoted or unquoted key and value, ` # comment` tails, and the last assignment
// wins, even an empty one (an empty value is no key).
const DOTENV_LINE =
  /^\s*(?:export\s+)?(?:'([^']+)'|([^=#\s]+))\s*=\s*(?:'((?:\\'|[^'])*)'|"((?:\\"|[^"])*)"|(.*))/;

function parseDotenvValue(content: string, name: string): string | undefined {
  let found: string | undefined;
  for (const line of content.split(/\r\n|\n|\r/)) {
    const match = DOTENV_LINE.exec(line);
    if (!match || (match[1] ?? match[2]) !== name) continue;
    const quoted = match[3] ?? match[4];
    const value =
      quoted !== undefined
        ? quoted.replace(/\\(["'\\])/g, "$1")
        : (match[5] ?? "").replace(/\s+#.*/, "").trimEnd();
    found = value;
  }
  return found || undefined;
}

/** Everything the usage source takes from the machine, so tests can supply synthetic ones. */
export interface UsageEnvironment {
  fetch: typeof fetch;
  platform: NodeJS.Platform;
  /** The environment variables Vibe would see: `MISTRAL_API_KEY` and `VIBE_HOME`. */
  variables: Readonly<Record<string, string | undefined>>;
  /** The user's home directory, where Vibe keeps `.vibe` unless `VIBE_HOME` says otherwise. */
  homeDir: string;
  /** The Keychain password Vibe stored under `service` for `MISTRAL_API_KEY`, if any. */
  readKeychain(service: string): Promise<string | undefined>;
}

async function readMacKeychain(service: string): Promise<string | undefined> {
  try {
    // The absolute path, as Vibe uses: a `security` planted on PATH must not see Keychain queries.
    const { stdout } = await execCommand(
      "/usr/bin/security",
      ["find-generic-password", "-a", API_KEY_ENV, "-w", "-s", service],
      { timeout: KEYCHAIN_TIMEOUT_MS },
    );
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

const systemEnvironment: UsageEnvironment = {
  fetch: (input, init) => fetch(input, init),
  platform: process.platform,
  variables: process.env,
  homeDir: homedir(),
  readKeychain: readMacKeychain,
};

async function readApiKey(input: UsageInput, env: UsageEnvironment): Promise<string | undefined> {
  if (input.store === "env") return env.variables[API_KEY_ENV] || undefined;
  if (input.store === "keychain") return env.readKeychain(KEYCHAIN_SERVICE);
  try {
    // Vibe never reads a FIFO (e.g. a 1Password environment file): opening one blocks.
    if (!(await fs.stat(input.path)).isFile()) return undefined;
    return parseDotenvValue(await fs.readFile(input.path, "utf8"), API_KEY_ENV);
  } catch {
    return undefined;
  }
}

// Printable ASCII without spaces: the only keys an HTTP header can carry, and Vibe refuses the rest.
const SENDABLE_KEY = /^[\x21-\x7e]+$/;

export async function fetchUsage(
  input: UsageInput,
  env: UsageEnvironment = systemEnvironment,
): Promise<UsageReport> {
  const apiKey = await readApiKey(input, env);
  if (!apiKey) throw new Error("Mistral Vibe login store no longer exists");
  // An invalid header value makes fetch throw an error that quotes the whole Bearer value.
  if (!SENDABLE_KEY.test(apiKey)) {
    throw new Error("Mistral Vibe login is not a valid API key (check for stray whitespace)");
  }

  const res = await env
    .fetch(BUDGET_URL, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    })
    .catch(() => {
      // Never forward the raw error: a fetch failure can echo the request headers.
      throw new Error("Could not reach the Mistral billing API");
    });
  if (res.status === 401) {
    return unavailable({ kind: "rejected", status: res.status, refreshedBy: "vibe" });
  }
  if (res.status === 403) {
    return unavailable({
      kind: "no_quota",
      detail:
        "Mistral denied billing access (403). The key may lack see_org_inference_usage permission.",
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

/** What distinguishes one login from another of the same store; keeps account keys stable. */
function accountLocator(input: UsageInput): string {
  if (input.store === "env") return API_KEY_ENV;
  if (input.store === "keychain") return KEYCHAIN_SERVICE;
  return input.path;
}

/** Same precedence as Vibe: process env, then `$VIBE_HOME/.env`, then the macOS Keychain. */
export async function discover(env: UsageEnvironment = systemEnvironment): Promise<UsageAccount[]> {
  const candidates: UsageInput[] = [
    { store: "env" },
    { store: "dotenv", path: join(vibeHome(env), ".env") },
  ];
  if (env.platform === "darwin") {
    candidates.push({ store: "keychain" });
  }
  for (const input of candidates) {
    if (await readApiKey(input, env)) {
      return [
        {
          key: hashAccountKey(`mistral-vibe:${input.store}:${accountLocator(input)}`),
          harness: "Vibe",
          input,
        },
      ];
    }
  }
  return [];
}

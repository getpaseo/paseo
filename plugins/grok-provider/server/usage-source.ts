import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  usedPctOf,
  windowFromUsedPct,
  type UsageBalance,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageSourceRegistration,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { GROK_INSTALL_URL, GROK_SIGN_IN_HINT, runGrok } from "./cli.js";

const DEFAULT_COMMAND_TIMEOUT_MS = 18_000;
const USAGE_ARGS = ["usage", "--json"] as const;
const OPENCODE_GROK_PROVIDERS = new Set(["xai", "grok"]);
const GLOBAL_SLOT = "global";

const NOT_SIGNED_IN_PATTERN =
  /not signed in|not logged in|unauthenticated|authentication required/i;
const UNSUPPORTED_USAGE_PATTERN =
  /(?:unexpected|unknown|unrecognized)\s+(?:argument|subcommand|command)\s+["'`]?usage["'`]?/i;

const inputSchema = z.object({ slot: z.string().min(1) }).strict();

const payAsYouGoSchema = z.object({
  mode: z.string(),
  usedCents: z.number().finite().nonnegative().optional(),
  limitCents: z.number().finite().nonnegative().optional(),
});

const grokCliUsageSchema = z.object({
  status: z.string(),
  plan: z.string().nullish(),
  period: z.string().nullish(),
  usedPercent: z.number().finite().min(0).nullish(),
  resetsAt: z.string().nullish(),
  payAsYouGo: payAsYouGoSchema.nullish(),
  partialFailure: z.string().nullish(),
});

export type GrokCliUsageJson = z.infer<typeof grokCliUsageSchema>;

const NO_QUOTA_DETAILS: Readonly<Record<string, string>> = {
  apiKey: "Grok Build is using an API key. API key billing has no subscription quota.",
  modelEndpoint: "Grok Build is using a custom model endpoint, which has no subscription quota.",
  selfMetered: "This Grok Build account is self-metered and has no subscription quota.",
  managedByTeam: "Grok Build usage is managed by your team.",
  noBillingData: "No billing data is available for this Grok Build account.",
};

const UPGRADE_USAGE_HINT =
  "Grok Build CLI does not support `grok usage --json`. Upgrade to unified Grok Build CLI 2.x with `grok update --channel unified`.";

function resolveGrokHome(env: Readonly<Record<string, string | undefined>>): string {
  const explicit = env.GROK_HOME?.trim();
  if (explicit) return path.resolve(explicit);
  return path.resolve(env.HOME ?? env.USERPROFILE ?? homedir(), ".grok");
}

function hasGrokLogin(grokHome: string): boolean {
  return existsSync(path.join(grokHome, "auth.json"));
}

export function grokAccountKey(env: Readonly<Record<string, string | undefined>>): string {
  return hashAccountKey(resolveGrokHome(env));
}

function normalizeResetTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : null;
}

function buildUsageWindow(payload: GrokCliUsageJson): UsageWindow | null {
  if (typeof payload.usedPercent !== "number") return null;
  const rawPeriod = payload.period?.trim() || null;
  const normalized = rawPeriod?.toLowerCase() ?? null;

  let id: string;
  let label: string;
  let shortLabel: string;
  let durationSeconds: number | undefined;

  if (normalized === "weekly") {
    id = "weekly";
    label = "Weekly";
    shortLabel = "wk";
    durationSeconds = 7 * 86400;
  } else if (normalized === "monthly") {
    id = "monthly";
    label = "Monthly";
    shortLabel = "mo";
  } else if (normalized === null) {
    // Free plans report period: null alongside a valid usedPercent (including 0.0).
    id = "included";
    label = "Included";
    shortLabel = "";
  } else {
    id = `period:${rawPeriod}`;
    label = `${rawPeriod![0]!.toUpperCase()}${rawPeriod!.slice(1)}`;
    shortLabel = "";
  }

  return windowFromUsedPct({
    id,
    label,
    shortLabel,
    summary: true,
    utilizationPct: payload.usedPercent,
    durationSeconds,
    resetsAt: normalizeResetTime(payload.resetsAt),
    tone: toneFromUsedPct(payload.usedPercent),
  });
}

function centsToUsd(cents: number): number {
  return cents / 100;
}

function buildPayAsYouGo(payAsYouGo: GrokCliUsageJson["payAsYouGo"]): {
  balances: UsageBalance[];
  details: UsageDetail[];
} {
  const balances: UsageBalance[] = [];
  const details: UsageDetail[] = [];
  if (!payAsYouGo) return { balances, details };

  const usedCents = payAsYouGo.usedCents;
  const limitCents = payAsYouGo.limitCents;

  switch (payAsYouGo.mode) {
    case "limited": {
      if (usedCents !== undefined || limitCents !== undefined) {
        let used: number | null = null;
        if (usedCents !== undefined) used = centsToUsd(usedCents);
        let limit: number | null = null;
        if (limitCents !== undefined) limit = centsToUsd(limitCents);
        let remaining: number | null = null;
        if (usedCents !== undefined && limitCents !== undefined) {
          remaining = centsToUsd(Math.max(0, limitCents - usedCents));
        }
        balances.push({
          id: "pay_as_you_go",
          label: "Pay as you go",
          shortLabel: "PAYG",
          used,
          remaining,
          limit,
          unit: "usd",
          tone: toneFromUsedPct(usedPctOf(usedCents, limitCents)),
        });
      } else {
        details.push({ id: "pay_as_you_go", label: "Pay as you go", value: "Limited" });
      }
      break;
    }
    case "unlimited":
    case "noPersonalLimit": {
      const modeLabel = payAsYouGo.mode === "unlimited" ? "Unlimited" : "No personal limit";
      if (usedCents !== undefined) {
        balances.push({
          id: "pay_as_you_go",
          label: "Pay as you go",
          shortLabel: "PAYG",
          used: centsToUsd(usedCents),
          remaining: null,
          limit: null,
          unit: "usd",
          tone: "default",
        });
      }
      details.push({ id: "pay_as_you_go", label: "Pay as you go", value: modeLabel });
      break;
    }
    case "disabled": {
      details.push({ id: "pay_as_you_go", label: "Pay as you go", value: "Disabled" });
      break;
    }
    default:
      break;
  }

  return { balances, details };
}

/** Converts parsed `grok --no-auto-update usage --json` output into a Paseo usage report. */
export function mapGrokCliUsageReport(raw: unknown): UsageReport {
  const payload = grokCliUsageSchema.parse(raw);

  if (payload.status !== "ok") {
    const noQuotaDetail = NO_QUOTA_DETAILS[payload.status];
    if (noQuotaDetail) return unavailable({ kind: "no_quota", detail: noQuotaDetail });
    return {
      status: "error",
      error: `Unexpected Grok Build usage status: ${payload.status}`,
    };
  }

  const window = buildUsageWindow(payload);
  const windows = window ? [window] : [];
  const { balances, details } = buildPayAsYouGo(payload.payAsYouGo);
  const partialFailure = payload.partialFailure?.trim() || null;

  if (partialFailure) {
    details.push({
      id: "partial_failure",
      label: "Warning",
      value: partialFailure,
      tone: "warning",
    });
  }

  if (windows.length === 0 && balances.length === 0) {
    return unavailable({
      kind: "no_quota",
      detail: partialFailure ?? "Grok Build returned no usage quota for this account.",
    });
  }

  return {
    status: "available",
    planLabel: payload.plan?.trim() || undefined,
    windows,
    balances,
    details,
  };
}

function parseUsageJson(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("Grok Build returned empty usage output.");
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]!.trim();
      if (!line.startsWith("{")) continue;
      try {
        return JSON.parse(line);
      } catch {
        continue;
      }
    }
    throw new Error("Grok Build returned unreadable usage JSON.");
  }
}

interface ExecErrorFields {
  code?: number | string;
  killed?: boolean;
  stdout: string;
  stderr: string;
  message: string;
}

function readExecErrorFields(error: unknown): ExecErrorFields {
  if (typeof error !== "object" || error === null) {
    return { stdout: "", stderr: "", message: String(error) };
  }
  const record = error as Record<string, unknown>;
  return {
    code:
      typeof record.code === "number" || typeof record.code === "string" ? record.code : undefined,
    killed: record.killed === true,
    stdout: typeof record.stdout === "string" ? record.stdout : "",
    stderr: typeof record.stderr === "string" ? record.stderr : "",
    message: typeof record.message === "string" ? record.message : String(error),
  };
}

function mapExecError(error: unknown): UsageReport {
  const info = readExecErrorFields(error);
  if (info.code === "ENOENT") {
    return {
      status: "error",
      error: `Grok Build CLI was not found. Install it from ${GROK_INSTALL_URL}.`,
    };
  }

  const combined = [info.stderr, info.stdout, info.message].filter(Boolean).join("\n");
  if (NOT_SIGNED_IN_PATTERN.test(combined)) {
    return {
      status: "error",
      error: `Grok Build is not signed in. ${GROK_SIGN_IN_HINT}`,
    };
  }
  if (UNSUPPORTED_USAGE_PATTERN.test(combined)) {
    return {
      status: "error",
      error: UPGRADE_USAGE_HINT,
    };
  }
  if (info.killed) {
    return {
      status: "error",
      error: "Grok Build usage command timed out.",
    };
  }

  const detail = info.stderr.trim() || info.stdout.trim() || info.message;
  return {
    status: "error",
    error: `Grok Build usage failed: ${detail}`,
  };
}

export type RunGrokUsageFn = (
  launch: ProviderLaunch,
  options: { timeoutMs: number },
) => Promise<string>;

export interface GrokUsageSourceOptions {
  commandTimeoutMs?: number;
  runUsage?: RunGrokUsageFn;
  hasLogin?: (grokHome: string) => boolean;
}

interface SlotEntry {
  grokHome: string;
  launch?: ProviderLaunch;
}

function isMatchingOpenCodeSession(scope: Extract<UsageScope, { kind: "session" }>): boolean {
  if (scope.provider !== "opencode") return false;
  const modelProvider = scope.model?.includes("/") ? scope.model.split("/", 1)[0] : undefined;
  return OPENCODE_GROK_PROVIDERS.has(modelProvider ?? "");
}

function fallbackLaunch(grokHome: string): ProviderLaunch {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.GROK_HOME = grokHome;
  return { command: "grok", args: [], env };
}

function launchDigest(launch: ProviderLaunch): string {
  const sortedEnv = Object.fromEntries(
    Object.entries(launch.env).sort(([left], [right]) => (left < right ? -1 : 1)),
  );
  return hashAccountKey(
    JSON.stringify({ command: launch.command, args: launch.args, env: sortedEnv }),
  );
}

function grokSessionSlot(
  scope: Extract<UsageScope, { kind: "session" }>,
  key: string,
  launch?: ProviderLaunch,
): string {
  if (scope.instance) return `instance:${scope.instance.id}`;
  if (launch) return `session:${key}:${launchDigest(launch)}`;
  return `session:${key}`;
}

export class GrokUsageSource {
  // One slot per discovery scope (global, configured instance id, or home fallback) so
  // rotating credentials replaces that slot in place without overwriting other launches.
  private readonly slots = new Map<string, SlotEntry>();
  private readonly commandTimeoutMs: number;
  private readonly runUsage: RunGrokUsageFn;
  private readonly hasLogin: (grokHome: string) => boolean;

  constructor(options: GrokUsageSourceOptions = {}) {
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.runUsage =
      options.runUsage ??
      ((launch, runOptions) => runGrok(launch, USAGE_ARGS, { timeoutMs: runOptions.timeoutMs }));
    this.hasLogin = options.hasLogin ?? hasGrokLogin;
  }

  registration(): UsageSourceRegistration {
    return {
      id: "grok",
      label: "Grok Build",
      icon: "icon.svg",
      provider: "grok",
      providers: ["grok", "opencode"],
      locatorEnvKeys: ["GROK_HOME"],
      input: inputSchema,
      discover: async (scope) => {
        if (scope.kind === "global") {
          if (scope.launch) {
            return [this.setSlot(GLOBAL_SLOT, resolveGrokHome(scope.launch.env), scope.launch)];
          }
          const grokHome = resolveGrokHome(process.env);
          if (this.hasLogin(grokHome)) return [this.setSlot(GLOBAL_SLOT, grokHome)];
          this.slots.delete(GLOBAL_SLOT);
          return [];
        }
        if (scope.provider === "grok") {
          if (scope.launch) {
            const grokHome = resolveGrokHome(scope.launch.env);
            const key = hashAccountKey(grokHome);
            return [
              this.setSlot(grokSessionSlot(scope, key, scope.launch), grokHome, scope.launch),
            ];
          }
          const grokHome = resolveGrokHome(scope.env);
          const key = hashAccountKey(grokHome);
          const slot = grokSessionSlot(scope, key);
          if (this.hasLogin(grokHome)) return [this.setSlot(slot, grokHome)];
          this.slots.delete(slot);
          return [];
        }
        if (isMatchingOpenCodeSession(scope)) {
          const grokHome = resolveGrokHome(scope.env);
          const key = hashAccountKey(grokHome);
          const globalEntry = this.slots.get(GLOBAL_SLOT);
          if (globalEntry?.grokHome === grokHome || this.hasLogin(grokHome)) {
            return [this.setSlot(`home:${key}`, grokHome)];
          }
          this.slots.delete(`home:${key}`);
          return [];
        }
        return [];
      },
      fetch: async (value) => {
        const { slot } = inputSchema.parse(value);
        const entry = this.slots.get(slot);
        if (!entry) throw new Error("Grok Build launch no longer exists");
        const launch = this.resolveFetchLaunch(slot, entry);

        let stdout: string;
        try {
          stdout = await this.runUsage(launch, { timeoutMs: this.commandTimeoutMs });
        } catch (error) {
          return mapExecError(error);
        }

        try {
          return mapGrokCliUsageReport(parseUsageJson(stdout));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            status: "error",
            error: `Could not parse Grok Build usage: ${message}`,
          };
        }
      },
    };
  }

  private resolveFetchLaunch(slot: string, entry: SlotEntry): ProviderLaunch {
    if (entry.launch) return entry.launch;
    if (slot.startsWith("home:")) {
      const globalEntry = this.slots.get(GLOBAL_SLOT);
      if (globalEntry?.launch && globalEntry.grokHome === entry.grokHome) {
        return globalEntry.launch;
      }
    }
    return fallbackLaunch(entry.grokHome);
  }

  private setSlot(
    slot: string,
    grokHome: string,
    launch?: ProviderLaunch,
  ): { key: string; input: { slot: string } } {
    this.slots.set(slot, launch ? { grokHome, launch } : { grokHome });
    return { key: hashAccountKey(grokHome), input: { slot } };
  }
}

export function createGrokUsageSource(options?: GrokUsageSourceOptions): UsageSourceRegistration {
  return new GrokUsageSource(options).registration();
}

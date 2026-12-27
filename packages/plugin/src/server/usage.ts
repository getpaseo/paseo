import { createHash } from "node:crypto";
import { z, type ZodType } from "zod";
import { ProviderLaunchSchema, type ProviderLaunch } from "./provider.js";
import type { JsonValue } from "@getpaseo/protocol/agent-types";

export interface UsageWindow {
  id: string;
  label: string;
  /**
   * A few characters naming the window where space is tight, e.g. "5h" or "wk". An empty string
   * shows the percent alone; leaving it out shows `label`.
   */
  shortLabel?: string;
  /** Shown in the usage summary until the user pins windows of their own. */
  summary?: boolean;
  usedPct?: number | null;
  remainingPct?: number | null;
  resetsAt?: string | null;
  /** Full length of the quota window when known. */
  durationSeconds?: number;
  runsOutAt?: string | null;
  shortfallPct?: number | null;
  tone?: "default" | "ok" | "warning" | "danger";
}

export interface UsageBalance {
  id: string;
  label: string;
  /**
   * A few characters naming the balance where space is tight, e.g. "cr" or "extra". An empty
   * string shows the amount alone; leaving it out shows `label`.
   */
  shortLabel?: string;
  used?: number | null;
  remaining?: number | null;
  limit?: number | null;
  unit: "usd" | "credits" | "requests" | "tokens";
  resetsAt?: string | null;
  tone?: UsageWindow["tone"];
}

export interface UsageDetail {
  id: string;
  label: string;
  value: string;
  tone?: UsageWindow["tone"];
}

export type UsageProblem =
  | { kind: "expired"; expiresAt: string; refreshedBy?: string }
  | { kind: "rejected"; status: number; refreshedBy?: string }
  | { kind: "no_quota"; detail: string };

export type UsageReport =
  | {
      status: "available";
      planLabel?: string;
      /** When the provider measured the quota, if the report returns a previous reading. */
      observedAt?: string;
      windows: UsageWindow[];
      balances?: UsageBalance[];
      details?: UsageDetail[];
    }
  | { status: "unavailable"; problem: UsageProblem }
  | {
      status: "error";
      error: string;
      /**
       * ISO time when fetching again can succeed, such as when a vendor's rate limit ends. Paseo
       * does not call `fetch` for this account before then, except when the user selects Refresh.
       */
      retryAt?: string;
    };

export interface UsageAccount {
  /** Stable across token rotation; [A-Za-z0-9._-]{1,128}. Never a credential or raw email. */
  key: string;
  label?: string;
  /** Harness owning this login, e.g. Codex, OpenCode, Pi or OMP. */
  harness?: string;
  /** Provider ID associated with this login, used as a hint for default visibility. */
  provider?: string;
  /** Store locator, opaque to the daemon. */
  input: JsonValue;
  /**
   * When Paseo calls `fetch` for this account, overriding the source's `refresh`. Leave it out to
   * keep the source's choice. Several scopes can find one account and share its report: any
   * "automatic" among them wins over "manual".
   */
  refresh?: "automatic" | "manual";
  /**
   * Optional usage report already obtained during discovery (for CLI-backed sources whose
   * discovery command returns full quota data). Consumed only by the current discovery-to-fetch
   * pass; standalone refreshes still call `fetch` live.
   */
  report?: UsageReport;
}

export const UsageScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("global"), launch: ProviderLaunchSchema.optional() }),
  z.object({
    kind: z.literal("session"),
    provider: z.string(),
    model: z.string().optional(),
    env: z.record(z.string(), z.string()),
    launch: ProviderLaunchSchema.optional(),
    /** When true, discovery must stay offline and avoid vendor network calls (e.g. live observation routing). */
    offline: z.boolean().optional(),
    /**
     * The configured provider this scope was built from. `dir` is its own folder, when it has one.
     * Absent for agent sessions and for the host's own logins. `settings` holds the values the
     * provider's `instanceSettings` schema accepted, never a secret. Only the source that owns the
     * provider receives them.
     */
    instance: z
      .object({
        id: z.string(),
        label: z.string(),
        dir: z.string().optional(),
        settings: z.record(z.string(), z.json()).optional(),
      })
      .optional(),
  }),
]);
export type UsageScope = z.infer<typeof UsageScopeSchema>;

export interface UsageSourceRegistration {
  id: string;
  label: string;
  icon?: string;
  /** Provider whose resolved launch is needed for discovery. */
  provider?: string;
  /** Provider IDs associated with this source, used as a hint for default visibility. */
  providers?: readonly string[];
  /**
   * Non-secret config-directory or credential-store locator environment variable names
   * forwarded to `discover` for configured providers matching `providers`.
   */
  locatorEnvKeys?: readonly string[];
  input: ZodType;
  /**
   * When Paseo calls `fetch`. "automatic" (the default) fetches when a client lists usage and
   * refreshes the result every few minutes. "manual" fetches only when the user selects Refresh:
   * lists show the last result, or a prompt to refresh before the first one, and a failure is
   * not retried. Use it when each fetch costs the user something, such as a vendor's quota check.
   * An account's own `refresh` overrides it.
   */
  refresh?: "automatic" | "manual";
  /**
   * How long Paseo caches a successful automatic fetch before calling `fetch` again, in
   * milliseconds. Defaults to five minutes (`300_000`). Has no effect on an account that refreshes
   * manually.
   */
  cacheTtlMs?: number;
  /** Accounts for this scope only. The same key in any scope identifies the same account. */
  discover(scope: UsageScope): Promise<UsageAccount[]>;
  /** Re-reads the login store; never writes it. */
  fetch(input: unknown): Promise<UsageReport>;
}

export function windowFromUsedPct(input: {
  id: string;
  label: string;
  shortLabel?: string;
  summary?: boolean;
  utilizationPct: number | null | undefined;
  durationSeconds?: number;
  resetsAt?: string | null;
  tone?: UsageWindow["tone"];
}): UsageWindow {
  const usedPct = typeof input.utilizationPct === "number" ? input.utilizationPct : null;
  const window: UsageWindow = {
    id: input.id,
    label: input.label,
    usedPct,
    remainingPct: usedPct === null ? null : Math.max(0, 100 - usedPct),
    resetsAt: input.resetsAt ?? null,
  };
  if (input.durationSeconds !== undefined) window.durationSeconds = input.durationSeconds;
  if (input.shortLabel !== undefined) window.shortLabel = input.shortLabel;
  if (input.summary) window.summary = true;
  if (input.tone) window.tone = input.tone;
  return window;
}

/**
 * Numeric provider windows have one identity and vocabulary, independent of response slots.
 * Pass null when the provider omits the duration; reset countdowns are not window lengths.
 * Named API fields (weekly, monthly, etc.) use windowFromUsedPct instead.
 */
export function windowFromReportedDuration(input: {
  durationSeconds: number | null;
  /** Stable quota identity and provider name for a model- or feature-scoped limit. */
  scope?: { id: string; label: string };
  /** Neutral identity and names when the provider does not report a positive duration. */
  unknown: { id: string; label: string; shortLabel: string };
  utilizationPct: number | null | undefined;
  resetsAt?: string | null;
  summary?: boolean;
  tone?: UsageWindow["tone"];
}): UsageWindow {
  const reported = input.durationSeconds;
  const duration =
    reported !== null && Number.isFinite(reported) && reported > 0 ? reported : undefined;
  const name = duration === undefined ? input.unknown : durationWindowName(duration);
  const scope = input.scope;
  return windowFromUsedPct({
    id: scope ? `${scope.id}:${name.id}` : name.id,
    label: scope ? `${scope.label} · ${name.label}` : name.label,
    shortLabel: scope
      ? `${scope.label}${name.shortLabel ? ` ${name.shortLabel}` : ""}`
      : name.shortLabel,
    utilizationPct: input.utilizationPct,
    durationSeconds: duration,
    resetsAt: input.resetsAt,
    summary: input.summary,
    tone: input.tone,
  });
}

function durationWindowName(seconds: number): { id: string; label: string; shortLabel: string } {
  if (seconds === 604800) return { id: "weekly", label: "Weekly", shortLabel: "wk" };
  const id = seconds === 18000 ? "five_hour" : `${seconds}s`;
  const units = [
    [86400, "day", "d"],
    [3600, "hour", "h"],
    [60, "minute", "m"],
    [1, "second", "s"],
  ] as const;
  const unit = units.find(([size]) => seconds % size === 0) ?? units[units.length - 1]!;
  const amount = seconds / unit[0];
  return { id, label: `${amount}-${unit[1]}`, shortLabel: `${amount}${unit[2]}` };
}

/**
 * The tone scale for anything measured against a known limit, windows and balances alike.
 *
 * Thresholds match `deriveTone` in the app's provider-usage/tone.ts, which is what the
 * client falls back to when a window arrives without a tone. Healthy is "ok" rather than
 * "default" because that is what every provider setting a tone has always sent, and it is
 * what the bars render today below their thresholds.
 */
export function toneFromUsedPct(usedPct: number | null | undefined): UsageWindow["tone"] {
  if (typeof usedPct !== "number") return "default";
  if (usedPct > 90) return "danger";
  if (usedPct >= 70) return "warning";
  return "ok";
}

/**
 * Tone for a balance with no known limit, where a percentage cannot be computed and the
 * only signal is whether anything is left. Prefer `toneFromUsedPct` when a limit exists:
 * this one stays "ok" until the balance is completely spent.
 */
export function balanceToneFromRemaining(
  remaining: number | null | undefined,
): UsageBalance["tone"] {
  if (typeof remaining !== "number") return "default";
  if (remaining <= 0) return "danger";
  return "ok";
}

/** Percentage of a limit consumed, or null when either side is unknown. */
export function usedPctOf(
  used: number | null | undefined,
  limit: number | null | undefined,
): number | null {
  if (typeof used !== "number" || typeof limit !== "number" || limit <= 0) return null;
  return (used / limit) * 100;
}

export function hashAccountKey(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function unavailable(problem: UsageProblem): UsageReport {
  return { status: "unavailable", problem };
}

export interface WrapperLaunchCheckInput {
  readonly launch: Pick<ProviderLaunch, "command" | "args"> | undefined;
  readonly expectedBinary: string;
  /**
   * CLI flags that isolate configuration, profile, endpoint, or credentials from
   * the binary's default local store. Long flags (`--name`) match `--name` and
   * `--name=value`; short flags (`-x`) match `-x`, `-xvalue`, and `-x=value`.
   */
  readonly isolatingFlags?: readonly string[];
}

function matchesIsolatingFlag(arg: string, isolatingFlags: readonly string[]): boolean {
  for (const flag of isolatingFlags) {
    if (flag.startsWith("--")) {
      if (arg === flag || arg.startsWith(`${flag}=`)) return true;
    } else if (flag.startsWith("-") && flag.length === 2) {
      if (arg === flag || arg.startsWith(flag)) return true;
    } else if (arg === flag) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true when a provider launch invokes a different executable than `expectedBinary`
 * (such as a wrapper script) or passes an isolating flag before `--`.
 */
export function isWrapperLaunch({
  launch,
  expectedBinary,
  isolatingFlags,
}: WrapperLaunchCheckInput): boolean {
  if (!launch) return false;
  const command = launch.command.trim();
  if (!command) return false;
  const base = command.replaceAll("\\", "/").split("/").pop()?.toLowerCase() ?? "";
  const stem = base.replace(/\.(?:exe|cmd|bat|ps1)$/, "");
  if (stem !== expectedBinary.toLowerCase()) return true;

  if (!isolatingFlags?.length) return false;

  for (const arg of launch.args) {
    if (arg === "--") break;
    if (matchesIsolatingFlag(arg, isolatingFlags)) return true;
  }
  return false;
}

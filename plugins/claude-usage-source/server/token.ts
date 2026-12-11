/**
 * Usage for long-lived Claude logins (`claude setup-token`, used through CLAUDE_CODE_OAUTH_TOKEN).
 *
 * Those tokens carry only the `user:inference` scope, so `/api/oauth/usage` and
 * `/api/oauth/profile` answer 403 for them. Two things still describe the account's usage:
 *
 * 1. Every Claude Code turn emits a `rate_limit_event` with the 5-hour and weekly utilization.
 *    The daemon already merges those into this source's report (`usage_observed`), so the report
 *    for a token login starts with the same two windows, unknown, for those events to fill.
 * 2. Optionally (PASEO_CLAUDE_TOKEN_USAGE_PROBE=1), a one-token Messages request returns the same
 *    numbers in its `anthropic-ratelimit-unified-*` response headers. That request spends a sliver
 *    of the plan's quota, so it is off unless the operator turns it on.
 *
 * The token is held in process memory only, keyed by a fingerprint, so the opaque locator the
 * daemon stores and shows to clients never contains it.
 */
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageReport,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { assertNotRateLimited, decayRateLimit, recordRateLimit } from "./rate-limit.js";

const CLAUDE_OAUTH_BETA = "oauth-2025-04-20";
const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_PROBE_MODEL = "claude-haiku-4-5";
const CLAUDE_CODE_SYSTEM_PROMPT = "You are Claude Code, Anthropic's official CLI for Claude.";

export const TOKEN_ACCOUNT_LABEL = "Long-lived token";

const WINDOWS = [
  { header: "5h", id: "five_hour", label: "Session", shortLabel: "5h", seconds: 5 * 3600 },
  { header: "7d", id: "weekly", label: "Weekly", shortLabel: "wk", seconds: 7 * 86400 },
] as const;

const tokens = new Map<string, string>();

export function tokenFingerprint(token: string): string {
  return hashAccountKey(token.trim()).slice(0, 32);
}

/** Remembers a token found during discovery and returns its fingerprint. */
export function rememberToken(token: string): string {
  const fingerprint = tokenFingerprint(token);
  tokens.set(fingerprint, token.trim());
  return fingerprint;
}

/** For tests. */
export function forgetTokens(): void {
  tokens.clear();
}

export function tokenAccountKey(fingerprint: string): string {
  return `token-${fingerprint.slice(0, 16)}`;
}

function enabled(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true" || value?.toLowerCase() === "yes";
}

/** The 5-hour and weekly windows with unknown utilization, for observed usage to fill. */
function placeholderReport(): UsageReport {
  return {
    status: "available",
    windows: WINDOWS.map((spec) =>
      windowFromUsedPct({
        id: spec.id,
        label: spec.label,
        shortLabel: spec.shortLabel,
        summary: true,
        utilizationPct: null,
        durationSeconds: spec.seconds,
        resetsAt: null,
      }),
    ),
    details: [
      {
        id: "token_usage",
        label: "Long-lived token",
        value: "Updates when an agent starts a turn",
      },
    ],
  };
}

/** Windows from `anthropic-ratelimit-unified-*` response headers; empty when none are present. */
export function windowsFromRateLimitHeaders(headers: Headers): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const spec of WINDOWS) {
    const raw = headers.get(`anthropic-ratelimit-unified-${spec.header}-utilization`);
    const fraction = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
    if (!Number.isFinite(fraction)) continue;
    const usedPct = Math.round(fraction * 10_000) / 100;
    const resetSeconds = Number(headers.get(`anthropic-ratelimit-unified-${spec.header}-reset`));
    windows.push(
      windowFromUsedPct({
        id: spec.id,
        label: spec.label,
        shortLabel: spec.shortLabel,
        summary: true,
        utilizationPct: usedPct,
        durationSeconds: spec.seconds,
        resetsAt:
          Number.isFinite(resetSeconds) && resetSeconds > 0
            ? new Date(resetSeconds * 1000).toISOString()
            : null,
        tone: toneFromUsedPct(usedPct),
      }),
    );
  }
  return windows;
}

export interface TokenUsageOptions {
  fetchApi?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  random?: () => number;
}

export async function fetchTokenUsage(
  fingerprint: string,
  { fetchApi = fetch, env = process.env, now = Date.now, random }: TokenUsageOptions = {},
): Promise<UsageReport> {
  const token = tokens.get(fingerprint);
  if (!token || !enabled(env.PASEO_CLAUDE_TOKEN_USAGE_PROBE)) return placeholderReport();

  const login = `token:${fingerprint}`;
  assertNotRateLimited(login, now());
  const response = await fetchApi("https://api.anthropic.com/v1/messages", {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      "anthropic-version": ANTHROPIC_VERSION,
      "anthropic-beta": CLAUDE_OAUTH_BETA,
    },
    body: JSON.stringify({
      model: env.PASEO_CLAUDE_TOKEN_USAGE_PROBE_MODEL?.trim() || DEFAULT_PROBE_MODEL,
      max_tokens: 1,
      system: CLAUDE_CODE_SYSTEM_PROMPT,
      messages: [{ role: "user", content: "." }],
    }),
  });
  // Drain the body so the connection can be reused; its content is not needed.
  await response.arrayBuffer().catch(() => undefined);

  if (response.status === 401 || response.status === 403)
    return unavailable({ kind: "rejected", status: response.status });

  // A 429 still carries the unified headers, and they are exactly what the meter should show.
  const windows = windowsFromRateLimitHeaders(response.headers);
  if (response.status === 429 && windows.length === 0)
    throw recordRateLimit(login, response.headers.get("retry-after"), now(), random);
  if (windows.length === 0) {
    if (!response.ok) throw new Error(`Claude Messages API returned ${response.status}`);
    console.warn("Claude Messages API sent no unified rate limit headers for a token login");
    return placeholderReport();
  }
  if (response.ok) decayRateLimit(login);
  return { status: "available", windows };
}

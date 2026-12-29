/**
 * How long a Claude login waits after the OAuth API answers 429, before either OAuth endpoint
 * (usage or profile) is called for it again.
 *
 * The wait belongs to the login's locator, not its token: Claude Code refreshes the token on its
 * own, and a fresh token must not end the wait. Each 429 in a row waits longer, starting at five
 * minutes and capped at an hour, because the API often sends `Retry-After: 0` or nothing at all.
 * Positive jitter spreads retries so multiple daemons or tabs do not retry in lockstep. A longer
 * `Retry-After` wins, within the same hour cap Claude Code uses. Each successful usage read decays
 * strikes by one rather than resetting to zero immediately, breaking `429 -> OK -> 429` oscillation.
 */
const WAIT_FLOOR_MS = [5, 15, 30, 60].map((minutes) => minutes * 60_000);
const MAX_WAIT_MS = 60 * 60_000;
const JITTER_RATIO = 0.2;
const MAX_JITTER_MS = 2 * 60_000;

interface LoginWait {
  until: number;
  /** Consecutive 429 pressure level (1..WAIT_FLOOR_MS.length), decayed by 1 on each success. */
  strikes: number;
}

const waits = new Map<string, LoginWait>();

export class RateLimitedError extends Error {
  constructor(readonly until: number) {
    super("Rate limited by Claude");
    this.name = "RateLimitedError";
  }
}

/** Throws while the login waits. */
export function assertNotRateLimited(login: string, now: number): void {
  const wait = waits.get(login);
  if (wait && wait.until > now) throw new RateLimitedError(wait.until);
}

/** Records a 429 and returns the error to raise for it. */
export function recordRateLimit(
  login: string,
  retryAfter: string | null,
  now: number,
  random: () => number = Math.random,
): RateLimitedError {
  const strikes = Math.min(WAIT_FLOOR_MS.length, (waits.get(login)?.strikes ?? 0) + 1);
  const floor = WAIT_FLOOR_MS[strikes - 1]!;
  const baseWait = Math.min(MAX_WAIT_MS, Math.max(floor, retryAfterMs(retryAfter, now)));
  const sample = Math.min(1, Math.max(0, random()));
  const jitter = Math.round(Math.min(baseWait * JITTER_RATIO, MAX_JITTER_MS) * sample);
  const until = now + Math.min(MAX_WAIT_MS, baseWait + jitter);
  waits.set(login, { until, strikes });
  console.warn(
    { retryAfter, strikes, until: new Date(until).toISOString() },
    "Claude OAuth API answered 429",
  );
  return new RateLimitedError(until);
}

/** Ends the active cooldown and decays accumulated strike pressure by one step. */
export function decayRateLimit(login: string): void {
  const wait = waits.get(login);
  if (!wait) return;
  const strikes = wait.strikes - 1;
  if (strikes <= 0) waits.delete(login);
  else waits.set(login, { until: 0, strikes });
}

/** `Retry-After` as seconds or an HTTP date; zero when absent, invalid or already past. */
function retryAfterMs(header: string | null, now: number): number {
  if (!header) return 0;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? 0 : Math.max(0, at - now);
}

/**
 * How long a Claude login waits after the OAuth API answers 429, before either OAuth endpoint
 * (usage or profile) is called for it again.
 *
 * The wait belongs to the login's locator, not its token: Claude Code refreshes the token on its
 * own, and a fresh token must not end the wait. Each 429 in a row waits longer, starting at five
 * minutes and capped at an hour, because the API often sends `Retry-After: 0` or nothing at all.
 * A longer `Retry-After` wins, within the same hour cap Claude Code uses. A successful usage read
 * starts the escalation over.
 */
const WAIT_FLOOR_MS = [5, 15, 30, 60].map((minutes) => minutes * 60_000);
const MAX_WAIT_MS = 60 * 60_000;

interface LoginWait {
  until: number;
  /** 429s in a row since the last successful usage read. */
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
): RateLimitedError {
  const strikes = (waits.get(login)?.strikes ?? 0) + 1;
  const floor = WAIT_FLOOR_MS[Math.min(strikes, WAIT_FLOOR_MS.length) - 1]!;
  const until = now + Math.min(MAX_WAIT_MS, Math.max(floor, retryAfterMs(retryAfter, now)));
  waits.set(login, { until, strikes });
  console.warn(
    { retryAfter, until: new Date(until).toISOString() },
    "Claude OAuth API answered 429",
  );
  return new RateLimitedError(until);
}

export function clearRateLimit(login: string): void {
  waits.delete(login);
}

/** `Retry-After` as seconds or an HTTP date; zero when absent, invalid or already past. */
function retryAfterMs(header: string | null, now: number): number {
  if (!header) return 0;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? 0 : Math.max(0, at - now);
}

export function formatWait(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return minutes < 60 ? `${minutes}m` : `${Math.ceil(minutes / 60)}h`;
}

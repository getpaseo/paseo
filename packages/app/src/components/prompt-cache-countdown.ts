import { useEffect, useState } from "react";
import type { TFunction } from "i18next";

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
/** From here down the countdown reads in seconds; above it a minute is as close as anyone needs. */
const SECONDS_BELOW_MS = 10 * MINUTE_MS;
const URGENT_BELOW_MS = MINUTE_MS;

export type PromptCacheCountdown =
  | { state: "expired" }
  /** Whole minutes left. `changesInMs` is how long the reading stays what it is. */
  | { state: "minutes"; minutes: number; changesInMs: number }
  /** The time left as `m:ss`, urgent through the last minute. */
  | { state: "seconds"; clock: string; urgent: boolean; changesInMs: number };

/** What a prompt cache that lapses at `expiresAt` reads at `now`, both in epoch milliseconds. */
export function readPromptCacheCountdown(expiresAt: number, now: number): PromptCacheCountdown {
  const remaining = expiresAt - now;
  if (remaining <= 0) {
    return { state: "expired" };
  }
  if (remaining >= SECONDS_BELOW_MS) {
    const minutes = Math.floor(remaining / MINUTE_MS);
    return { state: "minutes", minutes, changesInMs: remaining - minutes * MINUTE_MS + 1 };
  }
  // Rounded up so the last second reads 0:01, and 0:00 never shows before the cache has lapsed.
  const seconds = Math.ceil(remaining / SECOND_MS);
  return {
    state: "seconds",
    clock: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`,
    urgent: remaining <= URGENT_BELOW_MS,
    changesInMs: remaining - (seconds - 1) * SECOND_MS,
  };
}

/** The time left as short text, such as "52m" or "4:32"; null once the cache has expired. */
export function formatPromptCacheTimeLeft(
  countdown: PromptCacheCountdown,
  t: TFunction,
): string | null {
  switch (countdown.state) {
    case "expired":
      return null;
    case "minutes":
      return t("providerUsage.duration.minutes", { value: countdown.minutes });
    case "seconds":
      return countdown.clock;
  }
}

/**
 * The countdown as a render input, woken only when its reading changes. Mount it under a `key` of
 * `expiresAt` so a new expiry starts from the current time.
 */
export function usePromptCacheCountdown(expiresAt: number): PromptCacheCountdown {
  // Held in an object so a timer that fires in the millisecond it was set still renders again.
  const [read, setRead] = useState(() => ({ at: Date.now() }));
  const countdown = readPromptCacheCountdown(expiresAt, read.at);
  const changesInMs = countdown.state === "expired" ? null : countdown.changesInMs;

  useEffect(() => {
    if (changesInMs === null) return undefined;
    const timer = setTimeout(() => setRead({ at: Date.now() }), changesInMs);
    return () => clearTimeout(timer);
  }, [read, changesInMs]);

  return countdown;
}

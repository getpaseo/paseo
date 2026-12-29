const FIVE_MINUTES_MS = 5 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;

function tokens(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** The lifetime a request wrote its cache entries with, or undefined when it does not say. */
function writtenLifetimeMs(usage: Record<string, unknown>): number | undefined {
  const written = usage.cache_creation;
  if (typeof written !== "object" || written === null) {
    return undefined;
  }
  const record = written as Record<string, unknown>;
  const oneHour = tokens(record, "ephemeral_1h_input_tokens");
  const fiveMinutes = tokens(record, "ephemeral_5m_input_tokens");
  if (oneHour === 0 && fiveMinutes === 0) {
    return undefined;
  }
  // A request can mix lifetimes; the one holding more tokens is the one worth not losing.
  return oneHour > fiveMinutes ? ONE_HOUR_MS : FIVE_MINUTES_MS;
}

/**
 * When the main conversation's prompt cache lapses. Every request restarts the lifetime of what
 * it reads and writes, so the cache outlives the last request by one lifetime. Only a write names
 * its lifetime, so a request that only reads keeps the last one seen.
 */
export class ClaudePromptCacheClock {
  private lifetimeMs: number | undefined;
  private expiry: number | undefined;

  /** Reads the usage a request reports as it starts. */
  observeRequest(usage: Record<string, unknown>, startedAt: number): void {
    const written = writtenLifetimeMs(usage);
    if (written !== undefined) {
      this.lifetimeMs = written;
      this.expiry = startedAt + written;
      return;
    }
    // A write that does not name its lifetime leaves the earlier one unconfirmed.
    if (tokens(usage, "cache_creation_input_tokens") > 0) {
      this.forget();
      return;
    }
    this.expiry =
      this.lifetimeMs !== undefined && tokens(usage, "cache_read_input_tokens") > 0
        ? startedAt + this.lifetimeMs
        : undefined;
  }

  /** Compaction rewrites the conversation, so the next request finds none of it cached. */
  forget(): void {
    this.lifetimeMs = undefined;
    this.expiry = undefined;
  }

  /** Epoch milliseconds, or undefined when nothing is known to be cached. */
  expiresAt(): number | undefined {
    return this.expiry;
  }
}

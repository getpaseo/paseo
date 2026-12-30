import { hashAccountKey } from "@getpaseo/plugin/server/usage";

const VALID_ACCOUNT_KEY = /^[A-Za-z0-9._-]{1,128}$/;

export interface CodexAccountKeyParts {
  userId?: string | null;
  accountId?: string | null;
}

/** Trims a candidate identifier string, returning undefined when empty or non-string. */
export function nonEmptyId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Returns the first non-empty trimmed string in `values`. */
export function firstNonEmptyId(values: readonly unknown[]): string | undefined {
  for (const value of values) {
    const id = nonEmptyId(value);
    if (id !== undefined) return id;
  }
  return undefined;
}

/**
 * Builds the canonical UsageAccount key for a Codex/ChatGPT login.
 *
 * A ChatGPT quota pool belongs to one user seat within one workspace (`userId` + `accountId`):
 * - Two users in the same Business/Team/Enterprise workspace share `accountId` but have different
 *   `userId`s, so each seat gets its own key.
 * - One user across two workspaces shares `userId` but has different `accountId`s, so each
 *   workspace gets its own key.
 * - One user in the same workspace across Codex (`auth.json` or OS keyring), OpenCode, and Pi
 *   shares `(userId, accountId)` and deduplicates into one card.
 *
 * Returns null when neither identifier is known so callers can apply their store fallback.
 */
export function codexAccountKey(parts: CodexAccountKeyParts): string | null {
  const userId = nonEmptyId(parts.userId);
  const accountId = nonEmptyId(parts.accountId);
  if (!userId && !accountId) return null;

  const candidate = userId && accountId ? `${userId}.${accountId}` : (accountId ?? userId)!;
  if (VALID_ACCOUNT_KEY.test(candidate)) return candidate;
  // Never emit characters outside UsageAccount's `[A-Za-z0-9._-]{1,128}` contract
  // (e.g. Auth0/OIDC `sub` values containing `|` or long composite identifiers).
  return hashAccountKey(JSON.stringify([userId ?? null, accountId ?? null]));
}

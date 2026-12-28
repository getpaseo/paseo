/**
 * Read-only Git command environment: avoids taking optional index/config locks
 * and forces English diagnostics (`LC_ALL=C`) so error-message checks remain locale-safe.
 */
export const READ_ONLY_GIT_ENV = {
  GIT_OPTIONAL_LOCKS: "0",
  LC_ALL: "C",
} as const;

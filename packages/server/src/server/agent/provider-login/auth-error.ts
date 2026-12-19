// Claude Code's texts for a missing, expired or rejected login, as they reach `turn_failed`:
// "Failed to authenticate. API Error: 401 {... "authentication_error" ...}" and
// "... this login reached its time limit ... Run `claude auth login`".
const CLAUDE_AUTH_REQUIRED_PATTERNS = [
  /\bfailed to authenticate\b/i,
  /\bauthentication_error\b/,
  /\bclaude auth login\b/i,
  /\bplease run \/login\b/i,
];

/** Whether an agent error says the provider needs a new login on the host. */
export function isProviderAuthRequiredError(
  provider: string,
  message: string | null | undefined,
): boolean {
  if (!message) return false;
  if (CLAUDE_AUTH_REQUIRED_PATTERNS.some((pattern) => pattern.test(message))) return true;
  if (provider === "antigravity") {
    return /\bagy acp --login\b|\bauthentication required\b|\bauth_required\b/i.test(message);
  }
  if (provider === "codex") {
    return (
      /\brefresh_token_(?:expired|reused|invalidated|revoked)\b/i.test(message) ||
      /your access token could not be refreshed[^\r\n]{0,150}\. please (?:log out and )?sign in again/i.test(
        message,
      )
    );
  }
  return false;
}

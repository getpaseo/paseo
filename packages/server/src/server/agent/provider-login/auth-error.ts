// Each provider CLI's own texts for a missing, expired or rejected login, as they reach
// `turn_failed`. They are matched on the message alone: an agent carries its configured provider
// id, and a custom provider that extends `codex` or `antigravity` has an id of its own, so the id
// cannot say which CLI wrote the error. Every pattern is specific to its CLI.
const AUTH_REQUIRED_PATTERNS = [
  // Claude Code: "Failed to authenticate. API Error: 401 {... "authentication_error" ...}" and
  // "... this login reached its time limit ... Run `claude auth login`".
  /\bfailed to authenticate\b/i,
  /\bauthentication_error\b/,
  /\bclaude auth login\b/i,
  /\bplease run \/login\b/i,
  // Codex: the token refresh error codes, and "Your access token could not be refreshed because
  // ... Please log out and sign in again."
  /\brefresh_token_(?:expired|reused|invalidated|revoked)\b/i,
  /\byour access token could not be refreshed[^\r\n]{0,150}\. please (?:log out and )?sign in again/i,
  // Antigravity: "Error: authentication required. Run '<command>' to log in, then retry." names
  // `agy acp --login` when it runs as an ACP server; a bare ACP `auth_required` error says only
  // "Authentication required".
  /\bagy acp --login\b/i,
  /\bauthentication required\. run '[^'\r\n]*' to log in\b/i,
  /^\s*authentication required\.?\s*$/i,
];

/** Whether an agent error says the provider needs a new login on the host. */
export function isProviderAuthRequiredError(message: string | null | undefined): boolean {
  if (!message) return false;
  return AUTH_REQUIRED_PATTERNS.some((pattern) => pattern.test(message));
}

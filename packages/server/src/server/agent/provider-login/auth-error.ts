// Claude Code's texts for a missing, expired or rejected login, as they reach `turn_failed`:
// "Failed to authenticate. API Error: 401 {... "authentication_error" ...}" and
// "... this login reached its time limit ... Run `claude auth login`".
const AUTH_REQUIRED_PATTERNS = [
  /\bfailed to authenticate\b/i,
  /\bauthentication_error\b/,
  /\bclaude auth login\b/i,
  /\bplease run \/login\b/i,
];

/** Whether an agent error says the provider needs a new login on the host. */
export function isProviderAuthRequiredError(message: string | null | undefined): boolean {
  if (!message) return false;
  return AUTH_REQUIRED_PATTERNS.some((pattern) => pattern.test(message));
}

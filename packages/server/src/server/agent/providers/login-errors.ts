import { claudeLoginErrors } from "./claude/login.js";
import { codexLoginErrors } from "./codex-login.js";

// A profile has its own id. Classify the CLI's text and let the provider's source link
// determine whether the user can act on it.
const patterns = [
  ...claudeLoginErrors,
  ...codexLoginErrors,
  // ACP can also return a bare auth_required error without naming the command.
  /\bacp --login\b/i,
  /\bauthentication required\. run '[^'\r\n]*' to log in\b/i,
  /^\s*authentication required\.?\s*$/i,
];

export function isProviderAuthRequiredError(message?: string | null): boolean {
  return !!message && patterns.some((pattern) => pattern.test(message));
}

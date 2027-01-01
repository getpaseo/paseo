import type { AcpAuthContext } from "@getpaseo/plugin/server/acp";

export function hasApiKey(env: Readonly<Record<string, string | undefined>>): boolean {
  return Boolean(env.XAI_API_KEY || env.GROK_CODE_XAI_API_KEY);
}

/**
 * The non-interactive ACP sign-in to use, if any. `grok.com` is never picked: it opens a browser,
 * which Paseo cannot drive. A signed-in CLI opens sessions without authenticating.
 */
export function selectGrokAuthMethod(
  env: Readonly<Record<string, string | undefined>>,
  { authMethods, trigger }: Pick<AcpAuthContext, "authMethods" | "trigger">,
): string | null {
  const wanted = trigger === "initialize" ? "xai.api_key" : "cached_token";
  if (trigger === "initialize" && !hasApiKey(env)) return null;
  return authMethods.some((method) => method.id === wanted) ? wanted : null;
}

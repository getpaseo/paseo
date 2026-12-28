/** An OpenAI-compatible base URL as Codex expects it, ending in `/v1`. Null when blank. */
export function normalizeOpenAICompatibleBaseUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const withoutTrailingSlashes = trimmed.replace(/\/+$/u, "");
  if (withoutTrailingSlashes.endsWith("/v1")) {
    return withoutTrailingSlashes;
  }
  return `${withoutTrailingSlashes}/v1`;
}

/**
 * A Paseo provider's own entry in Codex's `model_providers`. The key is namespaced so it cannot
 * override Codex's built-ins, and every launch path must agree on it: Codex saves it on each thread.
 */
export function codexModelProvider(input: {
  providerId: string;
  name: string;
  baseUrl: string;
  /** Read `OPENAI_API_KEY` from the environment instead of using Codex's login. */
  usesEnvironmentKey: boolean;
}): { key: string; config: Record<string, string | boolean> } {
  return {
    // A colon is forbidden in Paseo ids, keeping these keys distinct from every legacy id.
    key: `paseo:${input.providerId}`,
    config: {
      name: input.name,
      base_url: input.baseUrl,
      wire_api: "responses",
      ...(input.usesEnvironmentKey
        ? { env_key: "OPENAI_API_KEY", requires_openai_auth: false }
        : {}),
    },
  };
}

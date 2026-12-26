export type OpenAiBaseUrlKind = "official_openai" | "custom_compatible" | "invalid";

/**
 * Classifies a base URL for OpenAI-protocol speech endpoints.
 * Empty/unset targets official `api.openai.com`. Non-HTTP(S) or unparseable
 * strings return `"invalid"` so callers can handle missing, official, and
 * malformed values explicitly.
 */
export function classifyOpenAiBaseUrl(url: string | undefined): OpenAiBaseUrlKind {
  const trimmed = url?.trim();
  if (!trimmed) {
    return "official_openai";
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "invalid";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "invalid";
  }
  if (parsed.hostname.toLowerCase() === "api.openai.com") {
    return "official_openai";
  }
  return "custom_compatible";
}

export type OpenAiBaseUrlKind = "official_openai" | "custom_compatible" | "invalid";

export const OFFICIAL_OPENAI_ORIGIN = "https://api.openai.com";
export const DEFAULT_OPENAI_STT_MODEL = "gpt-transcribe";
export const DEFAULT_CUSTOM_STT_MODEL = "whisper-1";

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

export function getDefaultOpenAiSttModel(kind: OpenAiBaseUrlKind): string {
  return kind === "official_openai" ? DEFAULT_OPENAI_STT_MODEL : DEFAULT_CUSTOM_STT_MODEL;
}

export function getOpenAiBaseUrlOrigin(url: string | undefined): string | null {
  const trimmed = url?.trim();
  if (!trimmed) {
    return OFFICIAL_OPENAI_ORIGIN;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function hasOpenAiBaseUrlOriginChanged(
  before: string | undefined,
  after: string | undefined,
): boolean {
  const beforeOrigin = getOpenAiBaseUrlOrigin(before);
  const afterOrigin = getOpenAiBaseUrlOrigin(after);
  if (beforeOrigin === null || afterOrigin === null) {
    return true;
  }
  return beforeOrigin !== afterOrigin;
}

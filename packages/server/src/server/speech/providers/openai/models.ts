import {
  classifyOpenAiBaseUrl as classifySharedOpenAiBaseUrl,
  hasOpenAiBaseUrlOriginChanged,
} from "@getpaseo/protocol/speech/openai-endpoint";

import type { PersistedConfig } from "../../../persisted-config.js";
import { firstNonEmptyString, resolveOpenAiEndpoint } from "./config.js";

export interface OpenAiModelsListInput {
  siteId: string;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
}

export interface ResolvedOpenAiModelsTarget {
  modelsUrl: string;
  apiKey: string | undefined;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MODELS = 500;

function readSavedSite(
  persisted: PersistedConfig,
  siteId: string,
): {
  role: "stt" | "tts";
  savedSite: { provider?: string; apiKey?: string; baseUrl?: string } | undefined;
} {
  switch (siteId) {
    case "dictation.stt":
      return { role: "stt", savedSite: persisted.features?.dictation?.stt };
    case "voiceMode.stt":
      return { role: "stt", savedSite: persisted.features?.voiceMode?.stt };
    case "voiceMode.tts":
      return { role: "tts", savedSite: persisted.features?.voiceMode?.tts };
    default:
      throw new Error(`Unknown speech site: ${siteId}`);
  }
}

/**
 * Resolves the `<baseUrl>/models` target and API key for a speech site without leaking
 * saved or host credentials across origins. Returns `null` for official `api.openai.com`
 * or missing/invalid URLs so callers skip discovery cleanly.
 */
export function resolveOpenAiModelsTarget(params: {
  persisted: PersistedConfig;
  env: NodeJS.ProcessEnv;
  input: OpenAiModelsListInput;
}): ResolvedOpenAiModelsTarget | null {
  const { persisted, env, input } = params;
  const { role, savedSite } = readSavedSite(persisted, input.siteId);
  const savedOpenAi = savedSite?.provider === "openai" ? savedSite : undefined;
  const savedEndpoint = resolveOpenAiEndpoint(
    role,
    savedOpenAi ? { apiKey: savedOpenAi.apiKey, baseUrl: savedOpenAi.baseUrl } : undefined,
    env,
  );

  const draftSiteBaseUrl =
    input.baseUrl !== undefined
      ? firstNonEmptyString(input.baseUrl)
      : firstNonEmptyString(savedOpenAi?.baseUrl);
  const targetEndpoint = resolveOpenAiEndpoint(role, { baseUrl: draftSiteBaseUrl }, env);

  if (
    !targetEndpoint.baseUrl ||
    classifySharedOpenAiBaseUrl(targetEndpoint.baseUrl) !== "custom_compatible"
  ) {
    return null;
  }

  const explicitApiKey = firstNonEmptyString(input.apiKey);
  const reuseSavedKey =
    input.clearApiKey !== true &&
    !hasOpenAiBaseUrlOriginChanged(savedEndpoint.baseUrl, targetEndpoint.baseUrl);
  // targetEndpoint.apiKey is only populated from env when draftSiteBaseUrl is unset.
  const apiKey =
    explicitApiKey ?? (reuseSavedKey ? savedEndpoint.apiKey : undefined) ?? targetEndpoint.apiKey;

  const parsed = new URL(targetEndpoint.baseUrl);
  parsed.pathname = `${parsed.pathname.replace(/\/+$/, "")}/models`;
  parsed.hash = "";

  return {
    modelsUrl: parsed.toString(),
    apiKey,
  };
}

function parseOpenAiModelsResponse(payload: unknown): string[] {
  let items: unknown[] | null = null;
  if (Array.isArray(payload)) {
    items = payload;
  } else if (
    payload &&
    typeof payload === "object" &&
    Array.isArray((payload as { data?: unknown }).data)
  ) {
    items = (payload as { data: unknown[] }).data;
  }
  if (!items) {
    throw new Error("Unexpected models response format");
  }

  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of items) {
    let raw: string | null = null;
    if (typeof item === "string") {
      raw = item;
    } else if (
      item &&
      typeof item === "object" &&
      typeof (item as { id?: unknown }).id === "string"
    ) {
      raw = (item as { id: string }).id;
    }
    const id = raw?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= MAX_MODELS) break;
  }
  return ids;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("Models response exceeded size limit");
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Models response exceeded size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

export async function listOpenAiSpeechModels(params: {
  persisted: PersistedConfig;
  env: NodeJS.ProcessEnv;
  input: OpenAiModelsListInput;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
}): Promise<string[]> {
  const target = resolveOpenAiModelsTarget({
    persisted: params.persisted,
    env: params.env,
    input: params.input,
  });
  if (!target) {
    return [];
  }

  const headers: Record<string, string> = { Accept: "application/json" };
  if (target.apiKey) {
    headers.Authorization = `Bearer ${target.apiKey}`;
  }

  const response = await (params.fetchImpl ?? fetch)(target.modelsUrl, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(params.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`HTTP ${response.status}`);
  }

  const text = await readBoundedText(response, params.maxResponseBytes ?? MAX_RESPONSE_BYTES);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Models endpoint did not return valid JSON");
  }
  return parseOpenAiModelsResponse(parsed);
}

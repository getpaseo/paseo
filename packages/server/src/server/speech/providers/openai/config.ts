import { OpenAI } from "openai";
import { z } from "zod";

import type { PersistedConfig } from "../../../persisted-config.js";
import type { RequestedSpeechProviders } from "../../speech-types.js";
import type { STTConfig } from "./stt.js";
import type { TTSConfig } from "./tts.js";

export const DEFAULT_OPENAI_STT_MODEL = "gpt-transcribe";
export const DEFAULT_CUSTOM_STT_MODEL = "whisper-1";
export const DEFAULT_OPENAI_TTS_MODEL = "tts-1";
export type OpenAiSttFeature = "dictation" | "voiceMode";
export type OpenAiEndpointKind = "official_openai" | "custom_compatible";

export interface OpenAiClientTarget {
  endpointKind: OpenAiEndpointKind;
  baseUrl: string | undefined;
  apiKey: string | undefined;
}

export interface ResolvedOpenAiEndpoint extends OpenAiClientTarget {
  baseUrlEnv: string | undefined;
  apiKeyEnv: string | undefined;
}

export interface OpenAiSpeechProviderConfig {
  dictationStt?: Partial<STTConfig>;
  stt?: Partial<STTConfig>;
  tts?: Partial<TTSConfig>;
}

const OptionalFiniteNumberSchema = z
  .union([z.number(), z.string().trim().min(1)])
  .pipe(z.coerce.number<string | number>().finite())
  .optional();

export function firstNonEmptyString(...values: (string | undefined)[]): string | undefined {
  return values.map((value) => value?.trim()).find((value) => Boolean(value));
}

function firstEnvValue(
  env: NodeJS.ProcessEnv,
  names: string[],
): { value: string; name: string } | undefined {
  for (const name of names) {
    const trimmed = env[name]?.trim();
    if (trimmed) {
      return { value: trimmed, name };
    }
  }
  return undefined;
}

function parseHostnameLowercase(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function classifyOpenAiBaseUrl(url: string | undefined): OpenAiEndpointKind {
  const trimmed = firstNonEmptyString(url);
  if (trimmed === undefined) {
    return "official_openai";
  }
  if (parseHostnameLowercase(trimmed) === "api.openai.com") {
    return "official_openai";
  }
  return "custom_compatible";
}

export function isGptTranscribeModel(model: string): boolean {
  return model === "gpt-transcribe" || model.startsWith("gpt-transcribe-");
}

export function isRetiringOpenAiSttModel(model: string): boolean {
  if (model === "whisper-1") {
    return true;
  }
  if (model === "gpt-4o-transcribe" || model.startsWith("gpt-4o-transcribe-")) {
    return true;
  }
  if (model === "gpt-4o-mini-transcribe" || model.startsWith("gpt-4o-mini-transcribe-")) {
    return true;
  }
  return false;
}

export function resolveOpenAiSttModel(
  endpointKind: OpenAiEndpointKind,
  configuredModel: string | undefined,
): string {
  const configured = firstNonEmptyString(configuredModel);
  if (endpointKind === "official_openai") {
    if (configured === undefined || isRetiringOpenAiSttModel(configured)) {
      return DEFAULT_OPENAI_STT_MODEL;
    }
    return configured;
  }
  return configured ?? DEFAULT_CUSTOM_STT_MODEL;
}

export function resolveOpenAiClientTarget(site: {
  apiKey?: string;
  baseUrl?: string;
}): OpenAiClientTarget {
  const baseUrl = firstNonEmptyString(site.baseUrl);
  const apiKey = firstNonEmptyString(site.apiKey);
  return {
    endpointKind: classifyOpenAiBaseUrl(baseUrl),
    baseUrl,
    apiKey,
  };
}

export function isOpenAiEndpointUsable(
  site: { apiKey?: string; baseUrl?: string } | undefined,
): boolean {
  if (!site) {
    return false;
  }
  const target = resolveOpenAiClientTarget(site);
  return target.endpointKind === "custom_compatible" || target.apiKey !== undefined;
}

export function isOpenAiTtsEndpointUsable(
  site: { apiKey?: string; baseUrl?: string } | undefined,
): boolean {
  if (!site) {
    return false;
  }
  return resolveOpenAiClientTarget(site).endpointKind === "custom_compatible";
}

export function createOpenAiClient(target: OpenAiClientTarget): OpenAI {
  if (target.endpointKind === "custom_compatible") {
    // Never forward host OPENAI_ORG_ID or OPENAI_PROJECT_ID to third-party servers.
    if (target.apiKey === undefined) {
      return new OpenAI({
        apiKey: "unused",
        baseURL: target.baseUrl,
        defaultHeaders: { Authorization: null },
        organization: null,
        project: null,
      });
    }
    return new OpenAI({
      apiKey: target.apiKey,
      baseURL: target.baseUrl,
      organization: null,
      project: null,
    });
  }

  return new OpenAI({
    apiKey: target.apiKey,
    ...(target.baseUrl ? { baseURL: target.baseUrl } : {}),
  });
}

export function resolveOpenAiEndpoint(
  role: "stt" | "tts",
  site: { apiKey?: string; baseUrl?: string } | undefined,
  env: NodeJS.ProcessEnv,
): ResolvedOpenAiEndpoint {
  const siteBaseUrl = firstNonEmptyString(site?.baseUrl);
  const siteApiKey = firstNonEmptyString(site?.apiKey);
  const envBaseUrl =
    siteBaseUrl === undefined
      ? firstEnvValue(env, [`OPENAI_${role.toUpperCase()}_BASE_URL`, "OPENAI_BASE_URL"])
      : undefined;
  const baseUrl = siteBaseUrl ?? envBaseUrl?.value;
  const endpointKind = classifyOpenAiBaseUrl(baseUrl);
  // A site-configured custom baseUrl must never inherit host OpenAI keys from env.
  const isSavedCustomBaseUrl = siteBaseUrl !== undefined && endpointKind === "custom_compatible";
  const envApiKey =
    siteApiKey === undefined && !isSavedCustomBaseUrl
      ? firstEnvValue(env, [`OPENAI_${role.toUpperCase()}_API_KEY`, "OPENAI_API_KEY"])
      : undefined;

  return {
    endpointKind,
    baseUrl,
    baseUrlEnv: envBaseUrl?.name,
    apiKey: siteApiKey ?? envApiKey?.value,
    apiKeyEnv: envApiKey?.name,
  };
}

type Features = NonNullable<PersistedConfig["features"]>;
type SttSite = NonNullable<NonNullable<Features["dictation"]>["stt"]>;
type TtsSite = NonNullable<NonNullable<Features["voiceMode"]>["tts"]>;

function resolveStt(
  site: SttSite | undefined,
  env: NodeJS.ProcessEnv,
): Partial<STTConfig> | undefined {
  const config = site?.provider === "openai" ? site : undefined;
  const endpoint = resolveOpenAiEndpoint("stt", config, env);
  if (!isOpenAiEndpointUsable(endpoint)) {
    return undefined;
  }
  const model = resolveOpenAiSttModel(
    endpoint.endpointKind,
    firstNonEmptyString(env.STT_MODEL, config?.model),
  );
  const confidenceThreshold = OptionalFiniteNumberSchema.parse(
    firstNonEmptyString(env.STT_CONFIDENCE_THRESHOLD) ?? config?.confidenceThreshold,
  );
  return {
    ...(endpoint.apiKey ? { apiKey: endpoint.apiKey } : {}),
    ...(endpoint.baseUrl ? { baseUrl: endpoint.baseUrl } : {}),
    model,
    ...(confidenceThreshold !== undefined ? { confidenceThreshold } : {}),
  };
}

function resolveTts(
  site: TtsSite | undefined,
  env: NodeJS.ProcessEnv,
): Partial<TTSConfig> | undefined {
  const config = site?.provider === "openai" ? site : undefined;
  const endpoint = resolveOpenAiEndpoint("tts", config, env);
  // OpenAI discontinued hosted /v1/audio/speech on api.openai.com (Jan 6, 2027).
  if (!isOpenAiTtsEndpointUsable(endpoint)) {
    return undefined;
  }
  return {
    ...(endpoint.apiKey ? { apiKey: endpoint.apiKey } : {}),
    ...(endpoint.baseUrl ? { baseUrl: endpoint.baseUrl } : {}),
    model: firstNonEmptyString(env.TTS_MODEL, config?.model) ?? DEFAULT_OPENAI_TTS_MODEL,
    voice: firstNonEmptyString(env.TTS_VOICE, config?.voice) ?? "alloy",
    responseFormat: "pcm",
  };
}

export function resolveOpenAiSpeechConfig(params: {
  env: NodeJS.ProcessEnv;
  persisted: PersistedConfig;
  providers: RequestedSpeechProviders;
}): OpenAiSpeechProviderConfig | undefined {
  const { env, persisted } = params;
  const dictationStt = resolveStt(persisted.features?.dictation?.stt, env);
  const stt = resolveStt(persisted.features?.voiceMode?.stt, env);
  const tts = resolveTts(persisted.features?.voiceMode?.tts, env);
  if (!dictationStt && !stt && !tts) return undefined;
  return {
    ...(dictationStt ? { dictationStt } : {}),
    ...(stt ? { stt } : {}),
    ...(tts ? { tts } : {}),
  };
}

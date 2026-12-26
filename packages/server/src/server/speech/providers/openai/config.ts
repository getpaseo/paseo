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

interface ResolvedOpenAiEndpoint {
  endpointKind: OpenAiEndpointKind;
  baseUrl: string | undefined;
  baseUrlSource: "site" | "env" | "default";
  apiKey: string | undefined;
  allowKeyless: boolean;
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

function parseHostnameLowercase(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function classifyOpenAiBaseUrl(url: string | undefined): OpenAiEndpointKind {
  if (url === undefined) {
    return "official_openai";
  }
  const trimmed = url.trim();
  if (trimmed === "") {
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

export function createOpenAiClient(params: { apiKey?: string; baseUrl?: string }): OpenAI {
  const baseUrl = firstNonEmptyString(params.baseUrl);
  const apiKey = firstNonEmptyString(params.apiKey);
  const endpointKind = classifyOpenAiBaseUrl(baseUrl);

  if (endpointKind === "custom_compatible") {
    // Never forward host OPENAI_ORG_ID or OPENAI_PROJECT_ID to third-party servers.
    if (apiKey === undefined) {
      return new OpenAI({
        apiKey: "unused",
        baseURL: baseUrl,
        defaultHeaders: { Authorization: null },
        organization: null,
        project: null,
      });
    }
    return new OpenAI({
      apiKey,
      baseURL: baseUrl,
      organization: null,
      project: null,
    });
  }

  return new OpenAI({
    apiKey,
    ...(baseUrl ? { baseURL: baseUrl } : {}),
  });
}

function envRoleKey(role: "stt" | "tts", env: NodeJS.ProcessEnv): string | undefined {
  return role === "stt" ? env.OPENAI_STT_API_KEY : env.OPENAI_TTS_API_KEY;
}

function envRoleBaseUrl(role: "stt" | "tts", env: NodeJS.ProcessEnv): string | undefined {
  return role === "stt" ? env.OPENAI_STT_BASE_URL : env.OPENAI_TTS_BASE_URL;
}

function resolveOpenAiEndpoint(
  role: "stt" | "tts",
  site: { apiKey?: string; baseUrl?: string } | undefined,
  env: NodeJS.ProcessEnv,
): ResolvedOpenAiEndpoint {
  const siteBaseUrl = firstNonEmptyString(site?.baseUrl);
  const siteApiKey = firstNonEmptyString(site?.apiKey);

  if (siteBaseUrl !== undefined) {
    const endpointKind = classifyOpenAiBaseUrl(siteBaseUrl);
    if (endpointKind === "custom_compatible") {
      // A site-configured custom baseUrl must never inherit host OpenAI keys from env.
      return {
        endpointKind: "custom_compatible",
        baseUrl: siteBaseUrl,
        baseUrlSource: "site",
        apiKey: siteApiKey,
        allowKeyless: true,
      };
    }
    return {
      endpointKind: "official_openai",
      baseUrl: siteBaseUrl,
      baseUrlSource: "site",
      apiKey: firstNonEmptyString(siteApiKey, envRoleKey(role, env), env.OPENAI_API_KEY),
      allowKeyless: false,
    };
  }

  const envBaseUrl = firstNonEmptyString(envRoleBaseUrl(role, env), env.OPENAI_BASE_URL);
  if (envBaseUrl !== undefined) {
    const endpointKind = classifyOpenAiBaseUrl(envBaseUrl);
    const apiKey = firstNonEmptyString(siteApiKey, envRoleKey(role, env), env.OPENAI_API_KEY);
    if (endpointKind === "custom_compatible") {
      return {
        endpointKind: "custom_compatible",
        baseUrl: envBaseUrl,
        baseUrlSource: "env",
        apiKey,
        allowKeyless: true,
      };
    }
    return {
      endpointKind: "official_openai",
      baseUrl: envBaseUrl,
      baseUrlSource: "env",
      apiKey,
      allowKeyless: false,
    };
  }

  return {
    endpointKind: "official_openai",
    baseUrl: undefined,
    baseUrlSource: "default",
    apiKey: firstNonEmptyString(siteApiKey, envRoleKey(role, env), env.OPENAI_API_KEY),
    allowKeyless: false,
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
  if (!endpoint.allowKeyless && !endpoint.apiKey) {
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
  if (!endpoint.allowKeyless && !endpoint.apiKey) {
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

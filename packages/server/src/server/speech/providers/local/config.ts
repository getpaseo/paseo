import {
  LocalSpeechDeviceSchema,
  type LocalSpeechDevice,
} from "@getpaseo/protocol/speech/rpc-schemas";
import path from "node:path";

import { z } from "zod";

import type { PersistedConfig } from "../../../persisted-config.js";
import type { RequestedSpeechProviders } from "../../speech-types.js";
import {
  DEFAULT_LOCAL_STT_MODEL,
  DEFAULT_LOCAL_TTS_MODEL,
  LocalSttModelIdSchema,
  LocalTtsModelIdSchema,
  type LocalSpeechModelId,
  type LocalSttModelId,
  type LocalTtsModelId,
} from "./models.js";

export interface LocalSpeechModelConfig {
  dictationStt: LocalSttModelId;
  dictationSttDevice?: LocalSpeechDevice;
  voiceStt: LocalSttModelId;
  voiceSttDevice?: LocalSpeechDevice;
  voiceTts: LocalTtsModelId;
  voiceTtsSpeakerId?: number;
  voiceTtsSpeed?: number;
}

export interface LocalSpeechProviderConfig {
  modelsDir: string;
  models: LocalSpeechModelConfig;
}

export interface ResolvedLocalSpeechConfig {
  local: LocalSpeechProviderConfig | undefined;
  modelsDir: string;
  sttLanguages: LocalSpeechSttLanguageConfig;
}

export type { LocalSpeechModelId, LocalSttModelId, LocalTtsModelId };

export const LOCAL_STT_AUTO_COMMIT_SECONDS = 15;

const DEFAULT_LOCAL_MODELS_SUBDIR = path.join("models", "local-speech");
const DEFAULT_STT_LANGUAGE = "en";

export interface LocalSpeechSttLanguageConfig {
  dictation: string | undefined;
  voice: string;
}

const NumberLikeSchema = z.union([z.number(), z.string().trim().min(1)]);
const LanguageSchema = z.string().trim().min(1).default(DEFAULT_STT_LANGUAGE);

const OptionalFiniteNumberSchema = NumberLikeSchema.pipe(
  z.coerce.number<string | number>().finite(),
).optional();

const OptionalIntegerSchema = NumberLikeSchema.pipe(
  z.coerce.number<string | number>().int(),
).optional();

const DeviceOverrideSchema = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(LocalSpeechDeviceSchema)
  .optional();

const LocalSpeechResolutionSchema = z.object({
  includeProviderConfig: z.boolean(),
  modelsDir: z.string().trim().min(1),
  dictationLocalSttModel: LocalSttModelIdSchema.default(DEFAULT_LOCAL_STT_MODEL),
  dictationLocalSttDevice: DeviceOverrideSchema,
  voiceLocalSttModel: LocalSttModelIdSchema.default(DEFAULT_LOCAL_STT_MODEL),
  voiceLocalSttDevice: DeviceOverrideSchema,
  voiceLocalTtsModel: LocalTtsModelIdSchema.default(DEFAULT_LOCAL_TTS_MODEL),
  dictationLanguage: z.string().trim().min(1).optional(),
  voiceLanguage: LanguageSchema,
  voiceLocalTtsSpeakerId: OptionalIntegerSchema,
  voiceLocalTtsSpeed: OptionalFiniteNumberSchema,
});

function persistedLocalFeatureModel(
  provider: RequestedSpeechProviders[keyof RequestedSpeechProviders]["provider"],
  enabled: boolean | undefined,
  site: { provider: string; model?: string } | undefined,
): string | undefined {
  if (provider !== "local" || enabled === false) {
    return undefined;
  }
  return site?.provider === "local" ? site.model : undefined;
}

function persistedLocalFeatureDevice(
  provider: RequestedSpeechProviders[keyof RequestedSpeechProviders]["provider"],
  enabled: boolean | undefined,
  site: { provider: string; device?: string } | undefined,
): string | undefined {
  if (provider !== "local" || enabled === false) {
    return undefined;
  }
  return site?.provider === "local" ? site.device : undefined;
}

function shouldIncludeLocalProviderConfig(params: {
  providers: RequestedSpeechProviders;
  env: NodeJS.ProcessEnv;
  persisted: PersistedConfig;
}): boolean {
  const localRequestedByFeature =
    (params.providers.dictationStt.enabled !== false &&
      params.providers.dictationStt.provider === "local") ||
    (params.providers.voiceStt.enabled !== false &&
      params.providers.voiceStt.provider === "local") ||
    (params.providers.voiceTts.enabled !== false &&
      params.providers.voiceTts.provider === "local") ||
    // Turn detection is always local, so an enabled local turn detector
    // needs the local provider config even when no speech site uses it.
    (params.providers.voiceTurnDetection.enabled !== false &&
      params.providers.voiceTurnDetection.provider === "local");

  return (
    localRequestedByFeature ||
    params.env.PASEO_LOCAL_MODELS_DIR !== undefined ||
    params.persisted.providers?.local?.modelsDir !== undefined
  );
}

function firstDefinedValue<T>(values: Array<T | null | undefined>): T | undefined {
  for (const value of values) {
    if (value !== undefined && value !== null) {
      return value;
    }
  }
  return undefined;
}

function firstNonEmptyString(values: Array<string | null | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return undefined;
}

function buildLocalSpeechLanguageResolutionInput(params: {
  env: NodeJS.ProcessEnv;
  persisted: PersistedConfig;
}): Record<string, unknown> {
  const { env, persisted } = params;
  return {
    dictationLanguage: firstNonEmptyString([
      env.PASEO_DICTATION_LANGUAGE,
      persisted.features?.dictation?.stt?.language,
    ]),
    voiceLanguage: firstNonEmptyString([
      env.PASEO_VOICE_LANGUAGE,
      env.PASEO_DICTATION_LANGUAGE,
      persisted.features?.voiceMode?.stt?.language,
      persisted.features?.dictation?.stt?.language,
      DEFAULT_STT_LANGUAGE,
    ]),
  };
}

function buildLocalSpeechResolutionInput(params: {
  paseoHome: string;
  env: NodeJS.ProcessEnv;
  persisted: PersistedConfig;
  providers: RequestedSpeechProviders;
  includeProviderConfig: boolean;
}): Record<string, unknown> {
  const { paseoHome, env, persisted, providers, includeProviderConfig } = params;
  const tts = persisted.features?.voiceMode?.tts;
  const localTts = tts?.provider === "local" ? tts : undefined;
  return {
    includeProviderConfig,
    modelsDir: firstDefinedValue<string>([
      env.PASEO_LOCAL_MODELS_DIR,
      persisted.providers?.local?.modelsDir,
      path.join(paseoHome, DEFAULT_LOCAL_MODELS_SUBDIR),
    ]),
    dictationLocalSttModel: firstDefinedValue<string>([
      env.PASEO_DICTATION_LOCAL_STT_MODEL,
      persistedLocalFeatureModel(
        providers.dictationStt.provider,
        providers.dictationStt.enabled,
        persisted.features?.dictation?.stt,
      ),
      DEFAULT_LOCAL_STT_MODEL,
    ]),
    dictationLocalSttDevice: firstDefinedValue<string>([
      env.PASEO_DICTATION_LOCAL_STT_DEVICE,
      persistedLocalFeatureDevice(
        providers.dictationStt.provider,
        providers.dictationStt.enabled,
        persisted.features?.dictation?.stt,
      ),
    ]),
    voiceLocalSttModel: firstDefinedValue<string>([
      env.PASEO_VOICE_LOCAL_STT_MODEL,
      persistedLocalFeatureModel(
        providers.voiceStt.provider,
        providers.voiceStt.enabled,
        persisted.features?.voiceMode?.stt,
      ),
      DEFAULT_LOCAL_STT_MODEL,
    ]),
    voiceLocalSttDevice: firstDefinedValue<string>([
      env.PASEO_VOICE_LOCAL_STT_DEVICE,
      persistedLocalFeatureDevice(
        providers.voiceStt.provider,
        providers.voiceStt.enabled,
        persisted.features?.voiceMode?.stt,
      ),
    ]),
    voiceLocalTtsModel: firstDefinedValue<string>([
      env.PASEO_VOICE_LOCAL_TTS_MODEL,
      persistedLocalFeatureModel(
        providers.voiceTts.provider,
        providers.voiceTts.enabled,
        persisted.features?.voiceMode?.tts,
      ),
      DEFAULT_LOCAL_TTS_MODEL,
    ]),
    ...buildLocalSpeechLanguageResolutionInput({ env, persisted }),
    voiceLocalTtsSpeakerId: firstDefinedValue<string | number>([
      env.PASEO_VOICE_LOCAL_TTS_SPEAKER_ID,
      localTts?.speakerId,
    ]),
    voiceLocalTtsSpeed: firstDefinedValue<string | number>([
      env.PASEO_VOICE_LOCAL_TTS_SPEED,
      localTts?.speed,
    ]),
  };
}

export function resolveLocalSpeechConfig(params: {
  paseoHome: string;
  env: NodeJS.ProcessEnv;
  persisted: PersistedConfig;
  providers: RequestedSpeechProviders;
}): ResolvedLocalSpeechConfig {
  const includeProviderConfig = shouldIncludeLocalProviderConfig(params);
  const parsed = LocalSpeechResolutionSchema.parse(
    buildLocalSpeechResolutionInput({ ...params, includeProviderConfig }),
  );

  const resolvedVoiceTtsSpeakerId = parsed.voiceLocalTtsSpeakerId ?? 0;

  return {
    modelsDir: parsed.modelsDir,
    sttLanguages: {
      dictation: parsed.dictationLanguage,
      voice: parsed.voiceLanguage,
    },
    local: parsed.includeProviderConfig
      ? {
          modelsDir: parsed.modelsDir,
          models: {
            dictationStt: parsed.dictationLocalSttModel,
            ...(parsed.dictationLocalSttDevice
              ? { dictationSttDevice: parsed.dictationLocalSttDevice }
              : {}),
            voiceStt: parsed.voiceLocalSttModel,
            ...(parsed.voiceLocalSttDevice ? { voiceSttDevice: parsed.voiceLocalSttDevice } : {}),
            voiceTts: parsed.voiceLocalTtsModel,
            ...(resolvedVoiceTtsSpeakerId !== undefined
              ? { voiceTtsSpeakerId: resolvedVoiceTtsSpeakerId }
              : {}),
            ...(parsed.voiceLocalTtsSpeed !== undefined
              ? { voiceTtsSpeed: parsed.voiceLocalTtsSpeed }
              : {}),
          },
        }
      : undefined,
  };
}

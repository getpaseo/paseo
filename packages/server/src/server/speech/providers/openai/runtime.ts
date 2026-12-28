import type { Logger } from "pino";

import type { SpeechToTextProvider, TextToSpeechProvider } from "../../speech-provider.js";
import type { RequestedSpeechProviders } from "../../speech-types.js";
import type { TurnDetectionProvider } from "../../turn-detection-provider.js";
import {
  DEFAULT_OPENAI_TTS_MODEL,
  isOpenAiEndpointUsable,
  isOpenAiTtsEndpointUsable,
  type OpenAiSpeechProviderConfig,
  type OpenAiSttFeature,
} from "./config.js";

export const OPENAI_TTS_DISCONTINUED_MESSAGE =
  "OpenAI discontinued Text-to-Speech on Jan 6, 2027. Switch to Local or set an OpenAI-compatible server URL.";
import { OpenAISTT } from "./stt.js";
import { OpenAITTS } from "./tts.js";

export interface OpenAiSpeechAvailability {
  stt: boolean;
  tts: boolean;
  dictationStt: boolean;
}

export interface SpeechServices {
  turnDetectionService: TurnDetectionProvider | null;
  sttService: SpeechToTextProvider | null;
  ttsService: TextToSpeechProvider | null;
  dictationSttService: SpeechToTextProvider | null;
}

export function getOpenAiSpeechAvailability(
  openaiConfig: OpenAiSpeechProviderConfig | undefined,
): OpenAiSpeechAvailability {
  return {
    stt: isOpenAiEndpointUsable(openaiConfig?.stt),
    tts: isOpenAiTtsEndpointUsable(openaiConfig?.tts),
    dictationStt: isOpenAiEndpointUsable(openaiConfig?.dictationStt),
  };
}

export function validateOpenAiCredentialRequirements(params: {
  providers: RequestedSpeechProviders;
  openaiConfig: OpenAiSpeechProviderConfig | undefined;
  logger: Logger;
}): void {
  const { providers, logger, openaiConfig } = params;
  const availability = getOpenAiSpeechAvailability(openaiConfig);

  const missingOpenAiCredentialsFor: string[] = [];
  if (
    providers.voiceStt.enabled !== false &&
    providers.voiceStt.provider === "openai" &&
    !availability.stt
  ) {
    missingOpenAiCredentialsFor.push("voice.stt");
  }
  if (
    providers.dictationStt.enabled !== false &&
    providers.dictationStt.provider === "openai" &&
    !availability.dictationStt
  ) {
    missingOpenAiCredentialsFor.push("dictation.stt");
  }

  if (missingOpenAiCredentialsFor.length > 0) {
    logger.warn(
      {
        requestedProviders: {
          dictationStt: providers.dictationStt.provider,
          voiceStt: providers.voiceStt.provider,
          voiceTts: providers.voiceTts.provider,
        },
        missingOpenAiCredentialsFor,
      },
      "Invalid speech configuration: OpenAI provider selected but credentials are missing — speech features will be unavailable",
    );
  }

  if (
    providers.voiceTts.enabled !== false &&
    providers.voiceTts.provider === "openai" &&
    !availability.tts
  ) {
    logger.warn(
      {
        requestedProviders: {
          dictationStt: providers.dictationStt.provider,
          voiceStt: providers.voiceStt.provider,
          voiceTts: providers.voiceTts.provider,
        },
        unavailableFeature: "voice.tts",
      },
      `Invalid speech configuration: ${OPENAI_TTS_DISCONTINUED_MESSAGE}`,
    );
  }
}

function createOpenAiStt(params: {
  openaiConfig: OpenAiSpeechProviderConfig | undefined;
  feature: OpenAiSttFeature;
  logger: Logger;
}): SpeechToTextProvider {
  const site =
    params.feature === "dictation" ? params.openaiConfig?.dictationStt : params.openaiConfig?.stt;
  return new OpenAISTT(site ?? {}, params.logger);
}

function createOpenAiTts(
  openaiConfig: OpenAiSpeechProviderConfig | undefined,
  logger: Logger,
): TextToSpeechProvider {
  return new OpenAITTS(
    {
      voice: "alloy",
      model: DEFAULT_OPENAI_TTS_MODEL,
      responseFormat: "pcm",
      ...openaiConfig?.tts,
    },
    logger,
  );
}

export function initializeOpenAiSpeechServices(params: {
  providers: RequestedSpeechProviders;
  openaiConfig: OpenAiSpeechProviderConfig | undefined;
  existing: SpeechServices;
  logger: Logger;
}): SpeechServices {
  const { providers, openaiConfig, existing, logger } = params;
  const availability = getOpenAiSpeechAvailability(openaiConfig);

  let sttService = existing.sttService;
  let ttsService = existing.ttsService;
  let dictationSttService = existing.dictationSttService;
  const turnDetectionService = existing.turnDetectionService;

  const needsOpenAiStt =
    !sttService && providers.voiceStt.enabled !== false && providers.voiceStt.provider === "openai";
  const needsOpenAiTts =
    !ttsService && providers.voiceTts.enabled !== false && providers.voiceTts.provider === "openai";
  const needsOpenAiDictation =
    !dictationSttService &&
    providers.dictationStt.enabled !== false &&
    providers.dictationStt.provider === "openai";

  const needsAnyOpenAi = needsOpenAiStt || needsOpenAiTts || needsOpenAiDictation;
  const hasAnyOpenAiConfigured = availability.stt || availability.tts || availability.dictationStt;

  if (needsAnyOpenAi && hasAnyOpenAiConfigured) {
    logger.info("OpenAI speech provider initialized");

    if (needsOpenAiStt && availability.stt) {
      sttService = createOpenAiStt({
        openaiConfig,
        feature: "voiceMode",
        logger,
      });
    }

    if (needsOpenAiTts && availability.tts) {
      ttsService = createOpenAiTts(openaiConfig, logger);
    }

    if (needsOpenAiDictation && availability.dictationStt) {
      dictationSttService = createOpenAiStt({
        openaiConfig,
        feature: "dictation",
        logger,
      });
    }
  } else if (needsAnyOpenAi) {
    // validateOpenAiCredentialRequirements already warned about missing credentials
  }

  return {
    turnDetectionService,
    sttService,
    ttsService,
    dictationSttService,
  };
}

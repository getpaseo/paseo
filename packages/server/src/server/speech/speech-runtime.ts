import type { Logger } from "pino";

import type { PaseoOpenAIConfig, PaseoSpeechConfig } from "../bootstrap.js";
import type { PluginSttProvider } from "../plugins/index.js";
import { createPluginSttProvider } from "./providers/plugin-stt.js";
import type { LocalSpeechModelId } from "./providers/local/config.js";
import {
  LocalSpeechModelLibrary,
  type LocalSpeechModelEntry,
} from "./providers/local/model-library.js";
import { initializeLocalSpeechServices } from "./providers/local/runtime.js";
import {
  getOpenAiSpeechAvailability,
  initializeOpenAiSpeechServices,
  validateOpenAiCredentialRequirements,
} from "./providers/openai/runtime.js";
import type { SpeechToTextProvider, TextToSpeechProvider } from "./speech-provider.js";
import type { RequestedSpeechProviders } from "./speech-types.js";
import type { TurnDetectionProvider } from "./turn-detection-provider.js";

const SPEECH_RUNTIME_MONITOR_INTERVAL_MS = 3000;

export type SpeechReadinessReasonCode =
  | "ready"
  | "disabled"
  | "model_download_in_progress"
  | "models_missing"
  | "model_download_failed"
  | "turn_detection_unavailable"
  | "stt_unavailable"
  | "tts_unavailable";

export interface SpeechReadinessState {
  enabled: boolean;
  available: boolean;
  reasonCode: SpeechReadinessReasonCode;
  message: string;
  retryable: boolean;
  missingModelIds: LocalSpeechModelId[];
}

export interface SpeechReadinessSnapshot {
  generatedAt: string;
  requiredLocalModelIds: LocalSpeechModelId[];
  missingLocalModelIds: LocalSpeechModelId[];
  download: {
    inProgress: boolean;
    error: string | null;
  };
  realtimeVoice: SpeechReadinessState;
  dictation: SpeechReadinessState;
  voiceFeature: SpeechReadinessState;
}

function resolveRequestedSpeechProviders(
  speechConfig: PaseoSpeechConfig | null,
): RequestedSpeechProviders {
  const defaults: RequestedSpeechProviders = {
    dictationStt: { provider: "local", explicit: false, enabled: true },
    voiceTurnDetection: { provider: "local", explicit: false, enabled: true },
    voiceStt: { provider: "local", explicit: false, enabled: true },
    voiceTts: { provider: "local", explicit: false, enabled: true },
  };

  const fromConfig = speechConfig?.providers;
  if (!fromConfig) {
    return defaults;
  }

  return {
    dictationStt: fromConfig.dictationStt ?? defaults.dictationStt,
    voiceTurnDetection: fromConfig.voiceTurnDetection ?? defaults.voiceTurnDetection,
    voiceStt: fromConfig.voiceStt ?? defaults.voiceStt,
    voiceTts: fromConfig.voiceTts ?? defaults.voiceTts,
  };
}

function joinModelIds(modelIds: LocalSpeechModelId[]): string {
  if (modelIds.length === 0) {
    return "none";
  }
  return modelIds.join(", ");
}

function buildRealtimeVoiceReadiness(params: {
  providers: RequestedSpeechProviders;
  turnDetectionService: TurnDetectionProvider | null;
  sttService: SpeechToTextProvider | null;
  ttsService: TextToSpeechProvider | null;
}): SpeechReadinessState {
  const voiceTurnDetectionEnabled = params.providers.voiceTurnDetection.enabled !== false;
  const voiceSttEnabled = params.providers.voiceStt.enabled !== false;
  const voiceTtsEnabled = params.providers.voiceTts.enabled !== false;
  const enabled = voiceTurnDetectionEnabled || voiceSttEnabled || voiceTtsEnabled;
  if (!enabled) {
    return {
      enabled: false,
      available: false,
      reasonCode: "disabled",
      message: "Voice mode is off. Turn it on in Settings > Voice.",
      retryable: false,
      missingModelIds: [],
    };
  }
  if (voiceTurnDetectionEnabled && !params.turnDetectionService) {
    return {
      enabled: true,
      available: false,
      reasonCode: "turn_detection_unavailable",
      message: "Realtime voice is unavailable: turn-detection service is not ready.",
      retryable: false,
      missingModelIds: [],
    };
  }
  if (voiceSttEnabled && !params.sttService) {
    return {
      enabled: true,
      available: false,
      reasonCode: "stt_unavailable",
      message: params.providers.voiceStt.provider.startsWith("plugin:")
        ? `Voice recognition provider ${params.providers.voiceStt.provider} is unavailable.`
        : "Realtime voice is unavailable: speech-to-text service is not ready.",
      retryable: false,
      missingModelIds: [],
    };
  }
  if (voiceTtsEnabled && !params.ttsService) {
    return {
      enabled: true,
      available: false,
      reasonCode: "tts_unavailable",
      message: "Realtime voice is unavailable: text-to-speech service is not ready.",
      retryable: false,
      missingModelIds: [],
    };
  }
  return {
    enabled: true,
    available: true,
    reasonCode: "ready",
    message: "Realtime voice is ready.",
    retryable: false,
    missingModelIds: [],
  };
}

function buildDictationReadiness(params: {
  providers: RequestedSpeechProviders;
  dictationSttService: SpeechToTextProvider | null;
}): SpeechReadinessState {
  const enabled = params.providers.dictationStt.enabled !== false;
  if (!enabled) {
    return {
      enabled: false,
      available: false,
      reasonCode: "disabled",
      message: "Dictation is off. Turn it on in Settings > Voice.",
      retryable: false,
      missingModelIds: [],
    };
  }
  if (!params.dictationSttService) {
    return {
      enabled: true,
      available: false,
      reasonCode: "stt_unavailable",
      message: params.providers.dictationStt.provider.startsWith("plugin:")
        ? `Dictation provider ${params.providers.dictationStt.provider} is unavailable.`
        : "Dictation is unavailable: speech-to-text service is not ready.",
      retryable: false,
      missingModelIds: [],
    };
  }
  return {
    enabled: true,
    available: true,
    reasonCode: "ready",
    message: "Dictation is ready.",
    retryable: false,
    missingModelIds: [],
  };
}

function buildVoiceFeatureReadiness(params: {
  realtimeVoice: SpeechReadinessState;
  dictation: SpeechReadinessState;
  missingLocalModelIds: LocalSpeechModelId[];
  backgroundDownloadInProgress: boolean;
  backgroundDownloadError: string | null;
}): SpeechReadinessState {
  const enabled = params.realtimeVoice.enabled || params.dictation.enabled;
  if (!enabled) {
    return {
      enabled: false,
      available: false,
      reasonCode: "disabled",
      message: "Voice features are disabled in daemon config.",
      retryable: false,
      missingModelIds: [],
    };
  }

  if (params.missingLocalModelIds.length > 0) {
    const missingModelIds = [...params.missingLocalModelIds];
    if (params.backgroundDownloadInProgress) {
      return {
        enabled: true,
        available: false,
        reasonCode: "model_download_in_progress",
        message: `Voice features are unavailable while models download in the background (${joinModelIds(missingModelIds)}).`,
        retryable: true,
        missingModelIds,
      };
    }
    if (params.backgroundDownloadError) {
      return {
        enabled: true,
        available: false,
        reasonCode: "model_download_failed",
        message: `Voice features are unavailable: model download failed (${params.backgroundDownloadError}).`,
        retryable: false,
        missingModelIds,
      };
    }
    return {
      enabled: true,
      available: false,
      reasonCode: "models_missing",
      message: `Voice features are unavailable: missing local models (${joinModelIds(missingModelIds)}).`,
      retryable: true,
      missingModelIds,
    };
  }

  return {
    enabled: true,
    available: true,
    reasonCode: "ready",
    message: "Voice features are ready.",
    retryable: false,
    missingModelIds: [],
  };
}

function describeRequestedProviders(providers: RequestedSpeechProviders): {
  dictationStt: { provider: string; enabled: boolean; explicit: boolean };
  voiceTurnDetection: { provider: string; enabled: boolean; explicit: boolean };
  voiceStt: { provider: string; enabled: boolean; explicit: boolean };
  voiceTts: { provider: string; enabled: boolean; explicit: boolean };
} {
  return {
    dictationStt: {
      provider: providers.dictationStt.provider,
      enabled: providers.dictationStt.enabled !== false,
      explicit: providers.dictationStt.explicit,
    },
    voiceTurnDetection: {
      provider: providers.voiceTurnDetection.provider,
      enabled: providers.voiceTurnDetection.enabled !== false,
      explicit: providers.voiceTurnDetection.explicit,
    },
    voiceStt: {
      provider: providers.voiceStt.provider,
      enabled: providers.voiceStt.enabled !== false,
      explicit: providers.voiceStt.explicit,
    },
    voiceTts: {
      provider: providers.voiceTts.provider,
      enabled: providers.voiceTts.enabled !== false,
      explicit: providers.voiceTts.explicit,
    },
  };
}

function resolveVoiceTtsLabel(
  ttsService: TextToSpeechProvider | null,
  localVoiceTtsProvider: TextToSpeechProvider | null,
): "unavailable" | "local" | "openai" {
  if (!ttsService) return "unavailable";
  if (ttsService === localVoiceTtsProvider) return "local";
  return "openai";
}

function resolveEffectiveProviderIds(params: {
  turnDetectionService: TurnDetectionProvider | null;
  sttService: SpeechToTextProvider | null;
  ttsService: TextToSpeechProvider | null;
  dictationSttService: SpeechToTextProvider | null;
  localVoiceTtsProvider: TextToSpeechProvider | null;
}): {
  dictationStt: string;
  voiceTurnDetection: string;
  voiceStt: string;
  voiceTts: string;
} {
  return {
    dictationStt: params.dictationSttService?.id ?? "unavailable",
    voiceTurnDetection: params.turnDetectionService?.id ?? "unavailable",
    voiceStt: params.sttService?.id ?? "unavailable",
    voiceTts: resolveVoiceTtsLabel(params.ttsService, params.localVoiceTtsProvider),
  };
}

export interface LocalSpeechModelStatus extends LocalSpeechModelEntry {
  // Selected by an enabled feature, so the runtime keeps it installed.
  inUse: boolean;
}

export class LocalSpeechModelInUseError extends Error {
  constructor(public readonly modelId: LocalSpeechModelId) {
    super(`${modelId} is selected for dictation or voice mode. Choose another model first.`);
    this.name = "LocalSpeechModelInUseError";
  }
}

export interface SpeechServiceConfig {
  openaiConfig?: PaseoOpenAIConfig;
  speechConfig?: PaseoSpeechConfig;
}

export interface SpeechService {
  setPluginSttProviders: (pluginId: string, providers: readonly PluginSttProvider[]) => void;
  listPluginSttProviders: () => { id: string; name: string }[];
  resolveStt: () => SpeechToTextProvider | null;
  resolveSttLanguage: () => string;
  resolveTts: () => TextToSpeechProvider | null;
  resolveTurnDetection: () => TurnDetectionProvider | null;
  resolveDictationStt: () => SpeechToTextProvider | null;
  resolveDictationSttLanguage: () => string | undefined;
  getReadiness: () => SpeechReadinessSnapshot;
  onReadinessChange: (listener: (snapshot: SpeechReadinessSnapshot) => void) => () => void;
  // Applies new provider/model settings without restarting the daemon.
  reconfigure: (config: SpeechServiceConfig) => void;
  listLocalModels: () => Promise<LocalSpeechModelStatus[]>;
  downloadLocalModel: (modelId: LocalSpeechModelId) => void;
  deleteLocalModel: (modelId: LocalSpeechModelId) => Promise<void>;
  start: () => void;
  stop: () => Promise<void>;
  ready: Promise<void>;
}

export function createSpeechService(
  params: SpeechServiceConfig & {
    logger: Logger;
  },
): SpeechService {
  const logger = params.logger.child({ module: "speech-runtime" });
  let speechConfig = params.speechConfig ?? null;
  let openaiConfig = params.openaiConfig;
  let providers = resolveRequestedSpeechProviders(speechConfig);
  let requestedProviders = describeRequestedProviders(providers);
  // The models directory is fixed for the daemon's lifetime; settings changes only pick
  // which of its models are used.
  const modelLibrary = speechConfig
    ? new LocalSpeechModelLibrary(speechConfig.localModelsDir, logger)
    : null;

  const logReconciliationStart = (): void => {
    validateOpenAiCredentialRequirements({
      providers,
      openaiConfig,
      logger,
    });
    logger.info(
      {
        requestedProviders,
        availability: {
          openai: getOpenAiSpeechAvailability(openaiConfig),
        },
      },
      "Speech provider reconciliation started",
    );
  };
  logReconciliationStart();

  let sttService: SpeechToTextProvider | null = null;
  let ttsService: TextToSpeechProvider | null = null;
  let dictationSttService: SpeechToTextProvider | null = null;
  const pluginStt = new Map<string, PluginSttProvider>();
  let turnDetectionService: TurnDetectionProvider | null = null;
  let localModelConfig: {
    modelsDir: string;
    defaultModelIds: LocalSpeechModelId[];
  } | null = null;
  let localCleanup = () => {};
  let localVoiceTtsProvider: TextToSpeechProvider | null = null;

  let missingLocalModelIds: LocalSpeechModelId[] = [];
  let backgroundDownloadInProgress = false;
  let backgroundDownloadPromise: Promise<void> | null = null;
  let backgroundDownloadError: string | null = null;
  let stopped = false;
  let monitorTimeout: ReturnType<typeof setTimeout> | null = null;
  let reconcileQueue: Promise<void> = Promise.resolve();
  const readinessListeners = new Set<(snapshot: SpeechReadinessSnapshot) => void>();
  let lastReadinessFingerprint: string | null = null;
  let lastPublishedReadinessSnapshot: SpeechReadinessSnapshot | null = null;
  let started = false;
  let readySettled = false;
  let resolveReady!: () => void;
  let rejectReady!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const computeReadinessSnapshot = (): SpeechReadinessSnapshot => {
    const realtimeVoice = buildRealtimeVoiceReadiness({
      providers,
      turnDetectionService,
      sttService,
      ttsService,
    });
    const dictation = buildDictationReadiness({
      providers,
      dictationSttService,
    });
    const voiceFeature = buildVoiceFeatureReadiness({
      realtimeVoice,
      dictation,
      missingLocalModelIds,
      backgroundDownloadInProgress,
      backgroundDownloadError,
    });
    return {
      generatedAt: new Date().toISOString(),
      requiredLocalModelIds: localModelConfig?.defaultModelIds ?? [],
      missingLocalModelIds: [...missingLocalModelIds],
      download: {
        inProgress: backgroundDownloadInProgress,
        error: backgroundDownloadError,
      },
      realtimeVoice: {
        ...realtimeVoice,
      },
      dictation: {
        ...dictation,
      },
      voiceFeature: {
        ...voiceFeature,
      },
    };
  };

  const readinessFingerprint = (snapshot: SpeechReadinessSnapshot): string =>
    JSON.stringify({
      ...snapshot,
      generatedAt: "",
    });

  const publishReadinessIfChanged = (): void => {
    const snapshot = computeReadinessSnapshot();
    const fingerprint = readinessFingerprint(snapshot);
    if (fingerprint === lastReadinessFingerprint) {
      return;
    }
    lastReadinessFingerprint = fingerprint;
    lastPublishedReadinessSnapshot = snapshot;
    for (const listener of readinessListeners) {
      try {
        listener(snapshot);
      } catch (error) {
        logger.warn({ err: error }, "Speech readiness listener threw an error");
      }
    }
  };

  const subscribeSpeechReadiness = (
    listener: (snapshot: SpeechReadinessSnapshot) => void,
  ): (() => void) => {
    readinessListeners.add(listener);
    const snapshot = lastPublishedReadinessSnapshot ?? computeReadinessSnapshot();
    if (!lastPublishedReadinessSnapshot) {
      lastPublishedReadinessSnapshot = snapshot;
      lastReadinessFingerprint = readinessFingerprint(snapshot);
    }
    try {
      listener(snapshot);
    } catch (error) {
      logger.warn({ err: error }, "Speech readiness listener threw an error during subscribe");
    }
    return () => {
      readinessListeners.delete(listener);
    };
  };

  const refreshMissingLocalModels = async (): Promise<void> => {
    missingLocalModelIds =
      localModelConfig && modelLibrary
        ? await modelLibrary.listMissing(localModelConfig.defaultModelIds)
        : [];
  };

  function selectStt(key: "voiceStt" | "dictationStt", builtin: SpeechToTextProvider | null) {
    const { provider: id, enabled } = providers[key];
    if (enabled === false) return null;
    if (!id.startsWith("plugin:")) return builtin?.id.startsWith("plugin:") ? null : builtin;
    if (!pluginStt.has(id)) return null;
    return createPluginSttProvider(id, () => {
      const site = providers[key];
      if (site.enabled === false || site.provider !== id) return undefined;
      const provider = pluginStt.get(id);
      if (!provider) return undefined;
      const language = speechConfig?.sttLanguages?.[key === "voiceStt" ? "voice" : "dictation"];
      return { provider, language };
    });
  }

  function setPluginSttProviders(pluginId: string, registrations: readonly PluginSttProvider[]) {
    const prefix = `plugin:${pluginId}/`;
    for (const id of pluginStt.keys()) {
      if (id.startsWith(prefix)) pluginStt.delete(id);
    }
    for (const registration of registrations) {
      pluginStt.set(prefix + registration.id, registration);
    }
    if (started && !stopped) refreshPluginSelection();
  }

  function refreshPluginSelection() {
    sttService = selectStt("voiceStt", sttService);
    dictationSttService = selectStt("dictationStt", dictationSttService);
    publishReadinessIfChanged();
  }

  const reconcileServices = async (): Promise<void> => {
    const nextLocalSpeech = await initializeLocalSpeechServices({
      providers,
      speechConfig,
      logger,
    });
    const nextOpenAiSpeech = initializeOpenAiSpeechServices({
      providers,
      openaiConfig,
      existing: {
        turnDetectionService: nextLocalSpeech.turnDetectionService,
        sttService: nextLocalSpeech.sttService,
        ttsService: nextLocalSpeech.ttsService,
        dictationSttService: nextLocalSpeech.dictationSttService,
      },
      logger,
    });

    const previousLocalCleanup = localCleanup;
    turnDetectionService = nextOpenAiSpeech.turnDetectionService;
    sttService = selectStt("voiceStt", nextOpenAiSpeech.sttService);
    ttsService = nextOpenAiSpeech.ttsService;
    dictationSttService = selectStt("dictationStt", nextOpenAiSpeech.dictationSttService);
    localModelConfig = nextLocalSpeech.localModelConfig;
    localVoiceTtsProvider = nextLocalSpeech.localVoiceTtsProvider;
    localCleanup = nextLocalSpeech.cleanup;
    previousLocalCleanup();

    await refreshMissingLocalModels();

    const effectiveProviders = resolveEffectiveProviderIds({
      turnDetectionService,
      sttService,
      ttsService,
      dictationSttService,
      localVoiceTtsProvider,
    });
    const unavailableFeatures = [
      providers.dictationStt.enabled !== false && !dictationSttService ? "dictation.stt" : null,
      providers.voiceTurnDetection.enabled !== false && !turnDetectionService
        ? "voice.turnDetection"
        : null,
      providers.voiceStt.enabled !== false && !sttService ? "voice.stt" : null,
      providers.voiceTts.enabled !== false && !ttsService ? "voice.tts" : null,
    ].filter((feature): feature is string => feature !== null);

    if (unavailableFeatures.length > 0) {
      logger.warn(
        {
          requestedProviders,
          effectiveProviders,
          unavailableFeatures,
          missingLocalModelIds,
        },
        "Speech provider reconciliation completed with unavailable features",
      );
    } else {
      logger.info(
        {
          requestedProviders,
          effectiveProviders,
        },
        "Speech provider reconciliation completed",
      );
    }
  };

  // Reconciles run one after another, and each starts after it was requested, so a
  // reconfigure that lands mid-reconcile is applied instead of joining the stale run.
  const runReconcile = async (): Promise<void> => {
    const next = reconcileQueue.catch(() => undefined).then(reconcileServices);
    reconcileQueue = next;
    await next;
    publishReadinessIfChanged();
  };

  const scheduleMonitor = (): void => {
    if (stopped || monitorTimeout) {
      return;
    }
    monitorTimeout = setTimeout(() => {
      monitorTimeout = null;
      void runMonitorTick();
    }, SPEECH_RUNTIME_MONITOR_INTERVAL_MS);
  };

  const startBackgroundDownload = (): void => {
    if (stopped || backgroundDownloadInProgress || !modelLibrary) {
      return;
    }
    const modelsDir = modelLibrary.getModelsDir();
    const modelIds = [...missingLocalModelIds];
    if (modelIds.length === 0) {
      return;
    }

    backgroundDownloadInProgress = true;
    backgroundDownloadError = null;
    publishReadinessIfChanged();

    logger.info(
      {
        modelsDir,
        modelIds,
      },
      "Starting background download for missing local speech models",
    );

    backgroundDownloadPromise = (async () => {
      try {
        await Promise.all(modelIds.map((modelId) => modelLibrary.download(modelId)));
        await runReconcile();
        backgroundDownloadError = null;
      } catch (error) {
        backgroundDownloadError = error instanceof Error ? error.message : String(error);
        publishReadinessIfChanged();
        logger.error(
          {
            err: error,
            modelIds,
          },
          "Background local speech model download failed",
        );
      } finally {
        backgroundDownloadInProgress = false;
        await refreshMissingLocalModels().catch((error) => {
          logger.warn({ err: error }, "Failed to refresh local speech model status after download");
        });
        publishReadinessIfChanged();
        scheduleMonitor();
      }
    })();
  };

  const runMonitorTick = async (): Promise<void> => {
    if (stopped) {
      return;
    }
    try {
      await refreshMissingLocalModels();
      const snapshot = computeReadinessSnapshot();
      if (
        snapshot.voiceFeature.enabled &&
        !snapshot.voiceFeature.available &&
        missingLocalModelIds.length === 0 &&
        !backgroundDownloadInProgress
      ) {
        await runReconcile();
      }

      if (
        missingLocalModelIds.length > 0 &&
        !backgroundDownloadInProgress &&
        !backgroundDownloadError
      ) {
        startBackgroundDownload();
      }
    } catch (error) {
      logger.warn({ err: error }, "Speech runtime monitor tick failed");
    } finally {
      publishReadinessIfChanged();
      scheduleMonitor();
    }
  };

  const reconcileAndFetchMissingModels = async (): Promise<void> => {
    await runReconcile();
    const snapshot = computeReadinessSnapshot();
    if (snapshot.voiceFeature.enabled && !snapshot.voiceFeature.available) {
      if (missingLocalModelIds.length > 0) {
        startBackgroundDownload();
      }
      scheduleMonitor();
    }
  };

  const reconfigure = (next: SpeechServiceConfig): void => {
    speechConfig = next.speechConfig ?? null;
    openaiConfig = next.openaiConfig;
    providers = resolveRequestedSpeechProviders(speechConfig);
    requestedProviders = describeRequestedProviders(providers);
    // A failure for the previous selection must not block downloading the new one.
    backgroundDownloadError = null;
    logReconciliationStart();
    if (!started || stopped) {
      return;
    }
    // A new recording must not reach a deselected plugin while local models initialize.
    refreshPluginSelection();
    void reconcileAndFetchMissingModels().catch((error) => {
      logger.error({ err: error }, "Speech runtime failed to apply new configuration");
    });
  };

  const requireModelLibrary = (): LocalSpeechModelLibrary => {
    if (!modelLibrary) {
      throw new Error("Local speech models are unavailable on this daemon");
    }
    return modelLibrary;
  };

  const listLocalModels = async (): Promise<LocalSpeechModelStatus[]> => {
    const inUse = new Set(localModelConfig?.defaultModelIds ?? []);
    const entries = await requireModelLibrary().list();
    return entries.map(({ spec, state }) => ({ spec, state, inUse: inUse.has(spec.id) }));
  };

  const downloadLocalModel = (modelId: LocalSpeechModelId): void => {
    void requireModelLibrary()
      .download(modelId)
      .then(() => runMonitorTick())
      .catch((error) => {
        logger.warn({ err: error, modelId }, "Local speech model download failed");
      });
  };

  const deleteLocalModel = async (modelId: LocalSpeechModelId): Promise<void> => {
    if (localModelConfig?.defaultModelIds.includes(modelId)) {
      throw new LocalSpeechModelInUseError(modelId);
    }
    await requireModelLibrary().delete(modelId);
  };

  const start = (): void => {
    if (started || stopped) {
      return;
    }
    started = true;
    void (async () => {
      try {
        await reconcileAndFetchMissingModels();
        if (!readySettled) {
          readySettled = true;
          resolveReady();
        }
      } catch (error) {
        if (!readySettled) {
          readySettled = true;
          rejectReady(error);
        }
        logger.error({ err: error }, "Speech runtime failed during initial reconcile");
      }
    })();
  };

  const stop = async (): Promise<void> => {
    stopped = true;
    if (monitorTimeout) {
      clearTimeout(monitorTimeout);
      monitorTimeout = null;
    }
    localCleanup();
    await modelLibrary?.stop();
    await backgroundDownloadPromise?.catch(() => undefined);
    backgroundDownloadPromise = null;
  };

  return {
    setPluginSttProviders,
    listPluginSttProviders: () => Array.from(pluginStt, ([id, { name }]) => ({ id, name })),
    resolveTurnDetection: () => turnDetectionService,
    resolveStt: () => sttService,
    resolveSttLanguage: () => speechConfig?.sttLanguages?.voice ?? "en",
    resolveTts: () => ttsService,
    resolveDictationStt: () => dictationSttService,
    resolveDictationSttLanguage: () => speechConfig?.sttLanguages?.dictation,
    getReadiness: () => lastPublishedReadinessSnapshot ?? computeReadinessSnapshot(),
    onReadinessChange: subscribeSpeechReadiness,
    reconfigure,
    listLocalModels,
    downloadLocalModel,
    deleteLocalModel,
    start,
    stop,
    ready,
  };
}

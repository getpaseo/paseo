import { classifyOpenAiBaseUrl } from "@getpaseo/protocol/speech/openai-endpoint";
import type { SpeechSettingsPatch } from "@getpaseo/protocol/speech/rpc-schemas";
import {
  SPEECH_SITE_KIND,
  buildSpeechSitePatch,
  hasCustomOpenAiBaseUrl,
  hasOpenAiHostChanged,
  resolveOpenAiModel,
  resolveOpenAiVoice,
  speechSiteFieldPath,
  validateOpenAiTtsBaseUrl,
  type LocalSpeechDevice,
  type SpeechModelKind,
  type SpeechProvider,
  type SpeechSite,
  type SpeechSiteId,
  type SpeechSitePatch,
  type TtsBaseUrlError,
} from "./voice-settings";

// The provider sheet's form: one speech site, its provider and that provider's fields.
// Plain TypeScript so the save rules are testable without rendering.

export interface SpeechProviderFormSnapshot {
  siteId: SpeechSiteId;
  site: SpeechSite;
  envOverrides: Record<string, string>;
}

export type SpeechProviderField =
  | "provider"
  | "model"
  | "device"
  | "apiKey"
  | "baseUrl"
  | "language"
  | "voice";

// An env var set for one of these is only a fallback: a value saved in the sheet wins,
// so the field stays editable. Every other field is decided by its env var.
const FALLBACK_FIELDS: ReadonlySet<SpeechProviderField> = new Set(["apiKey", "baseUrl"]);

export interface SpeechProviderFieldSource {
  /** The env var that decides this field's effective value, when one does. */
  envVar: string | null;
  readOnly: boolean;
}

export interface SpeechProviderFormState {
  kind: SpeechModelKind;
  provider: SpeechProvider | "unknown";
  unknownProviderId: string | null;
  /** The local model the user picked in this sheet; null keeps the saved or default model. */
  localModel: string | null;
  savedLocalModel: string | undefined;
  localDevice: LocalSpeechDevice;
  savedLocalDevice: LocalSpeechDevice;
  apiKey: string;
  hasSavedApiKey: boolean;
  clearApiKey: boolean;
  apiKeyClearedByHostChange: boolean;
  willClearApiKey: boolean;
  baseUrl: string;
  isCustomBaseUrl: boolean;
  openAiModel: string;
  language: string;
  voice: string;
  fields: Record<SpeechProviderField, SpeechProviderFieldSource>;
  isDiscontinuedTts: boolean;
  baseUrlError: TtsBaseUrlError | null;
  showBaseUrlError: boolean;
  saving: boolean;
  canSave: boolean;
}

export type SpeechProviderSaveResult =
  | { status: "saved" }
  | { status: "skipped" }
  | { status: "failed"; error: unknown };

export interface SpeechProviderFormModel {
  getState: () => SpeechProviderFormState;
  subscribe: (listener: () => void) => () => void;
  close: () => void;
  setProvider: (provider: SpeechProvider) => void;
  setLocalModel: (modelId: string) => void;
  setLocalDevice: (device: LocalSpeechDevice) => void;
  setApiKey: (value: string) => void;
  setClearApiKey: (clear: boolean) => void;
  setBaseUrl: (value: string) => void;
  setOpenAiModel: (value: string) => void;
  setLanguage: (value: string) => void;
  setVoice: (value: string) => void;
  /** Sends the changed fields through `save`; the inputs survive a failed save. */
  save: (
    save: (patch: SpeechSettingsPatch) => Promise<unknown>,
  ) => Promise<SpeechProviderSaveResult>;
}

interface OpenAiValues {
  baseUrl: string;
  voice: string;
}

function savedLocalDevice(site: SpeechProviderFormSnapshot["site"]): LocalSpeechDevice {
  return site.provider === "local" ? (site.device ?? "auto") : "auto";
}

function savedLanguage(site: SpeechProviderFormSnapshot["site"]): string {
  return site.provider === "unknown" ? "" : (site.language ?? "");
}

export function openSpeechProviderForm(
  snapshot: SpeechProviderFormSnapshot,
): SpeechProviderFormModel {
  const { siteId, site, envOverrides } = snapshot;
  const kind = SPEECH_SITE_KIND[siteId];
  const savedOpenAi = site.provider === "openai" ? site : undefined;
  const initialOpenAi: OpenAiValues = {
    baseUrl: savedOpenAi?.baseUrl ?? "",
    voice: resolveOpenAiVoice(savedOpenAi?.voice),
  };
  const initialLocalDevice = savedLocalDevice(site);
  const initialLanguage = savedLanguage(site);
  // The daemon reports env vars for the provider that is in effect, so they only describe the
  // provider-specific fields while that provider is selected. Language applies to either STT provider.
  const savedFields = buildFieldSources(siteId, envOverrides);
  const switchedFields = {
    ...buildFieldSources(siteId, {}),
    provider: savedFields.provider,
    language: savedFields.language,
  };
  const initialHasHiddenCustomEnvBaseUrl =
    savedOpenAi !== undefined &&
    !savedOpenAi.baseUrl?.trim() &&
    hasCustomOpenAiBaseUrl(savedOpenAi, envOverrides, siteId);
  const listeners = new Set<() => void>();
  let closed = false;
  let baseUrlTouched = false;
  let selectedOpenAiModel: string | null = null;
  const savedExplicitOfficialTts =
    kind === "tts" &&
    site.provider === "openai" &&
    Boolean(site.baseUrl?.trim()) &&
    classifyOpenAiBaseUrl(site.baseUrl) === "official_openai";

  let state: SpeechProviderFormState = derive({
    kind,
    provider: site.provider,
    unknownProviderId: site.provider === "unknown" ? site.id : null,
    localModel: null,
    savedLocalModel: site.provider === "local" ? site.model : undefined,
    localDevice: initialLocalDevice,
    savedLocalDevice: initialLocalDevice,
    apiKey: "",
    hasSavedApiKey: savedOpenAi?.hasApiKey ?? false,
    clearApiKey: false,
    apiKeyClearedByHostChange: false,
    willClearApiKey: false,
    baseUrl: initialOpenAi.baseUrl,
    isCustomBaseUrl: false,
    openAiModel: resolveOpenAiModel(kind, savedOpenAi?.model),
    language: initialLanguage,
    voice: initialOpenAi.voice,
    fields: savedFields,
    isDiscontinuedTts: false,
    baseUrlError: null,
    showBaseUrlError: false,
    saving: false,
    canSave: false,
  });

  function deriveApiKeyFlags(
    next: SpeechProviderFormState,
    isOpenAi: boolean,
  ): Pick<SpeechProviderFormState, "apiKeyClearedByHostChange" | "willClearApiKey"> {
    if (!isOpenAi || savedOpenAi?.hasApiKey !== true || next.apiKey.trim().length > 0) {
      return { apiKeyClearedByHostChange: false, willClearApiKey: false };
    }
    const apiKeyClearedByHostChange = hasOpenAiHostChanged(
      initialOpenAi.baseUrl,
      next.baseUrl,
      initialHasHiddenCustomEnvBaseUrl,
    );
    return {
      apiKeyClearedByHostChange,
      willClearApiKey: next.clearApiKey || apiKeyClearedByHostChange,
    };
  }

  function deriveTtsStatus(
    next: SpeechProviderFormState,
    isOpenAiTts: boolean,
    hasCustomEnvBaseUrl: boolean,
    isCustomBaseUrl: boolean,
  ): Pick<SpeechProviderFormState, "isDiscontinuedTts" | "baseUrlError" | "showBaseUrlError"> {
    if (!isOpenAiTts) {
      return { isDiscontinuedTts: false, baseUrlError: null, showBaseUrlError: false };
    }
    const baseUrlError = validateOpenAiTtsBaseUrl(next.baseUrl, hasCustomEnvBaseUrl);
    const isDiscontinuedTts = site.provider === "openai" && !isCustomBaseUrl;
    const showBaseUrlError =
      baseUrlError !== null &&
      (baseUrlTouched || (savedExplicitOfficialTts && baseUrlError === "discontinued"));
    return { isDiscontinuedTts, baseUrlError, showBaseUrlError };
  }

  function derive(next: SpeechProviderFormState): SpeechProviderFormState {
    const isSavedProvider = next.provider === site.provider;
    const fields = isSavedProvider ? savedFields : switchedFields;
    const isOpenAi = next.provider === "openai";
    const savedHasCustomBaseUrl = isSavedProvider ? savedOpenAi?.hasCustomBaseUrl : undefined;
    const hasCustomEnvBaseUrl = Boolean(fields.baseUrl.envVar) && (savedHasCustomBaseUrl ?? true);
    const isCustomBaseUrl =
      isOpenAi &&
      hasCustomOpenAiBaseUrl(
        { baseUrl: next.baseUrl, hasCustomBaseUrl: hasCustomEnvBaseUrl },
        isSavedProvider ? envOverrides : {},
        siteId,
      );
    const openAiModel =
      selectedOpenAiModel ?? resolveOpenAiModel(kind, savedOpenAi?.model, { isCustomBaseUrl });
    const apiKeyFlags = deriveApiKeyFlags(next, isOpenAi);
    const ttsStatus = deriveTtsStatus(
      next,
      kind === "tts" && isOpenAi,
      hasCustomEnvBaseUrl,
      isCustomBaseUrl,
    );
    const derivedState: SpeechProviderFormState = {
      ...next,
      fields,
      isCustomBaseUrl,
      openAiModel,
      ...apiKeyFlags,
      ...ttsStatus,
      canSave: false,
    };
    return {
      ...derivedState,
      canSave: !next.saving && isChanged(derivedState) && ttsStatus.baseUrlError === null,
    };
  }

  function isChanged(next: SpeechProviderFormState): boolean {
    if (next.provider !== site.provider) return true;
    if (next.provider === "unknown") return false;
    if (kind === "stt" && next.language.trim() !== initialLanguage) return true;
    if (next.provider === "local") {
      return (
        (next.localModel !== null && next.localModel !== next.savedLocalModel) ||
        (kind === "stt" && next.localDevice !== next.savedLocalDevice)
      );
    }
    if (next.provider === "openai") {
      return (
        next.apiKey.trim().length > 0 ||
        next.willClearApiKey ||
        selectedOpenAiModel !== null ||
        changedOpenAiFields(next).length > 0
      );
    }
    return false;
  }

  function changedOpenAiFields(next: SpeechProviderFormState): (keyof OpenAiValues)[] {
    const keys: (keyof OpenAiValues)[] = kind === "stt" ? ["baseUrl"] : ["baseUrl", "voice"];
    return keys.filter((key) => next[key].trim() !== initialOpenAi[key]);
  }

  function buildLocalPatch(
    next: SpeechProviderFormState,
    languagePatch: Record<string, string | null>,
  ): SpeechSitePatch {
    const deviceChanged =
      kind === "stt" && !next.fields.device.readOnly && next.localDevice !== next.savedLocalDevice;
    return {
      provider: "local",
      ...languagePatch,
      ...(next.localModel !== null && !next.fields.model.readOnly
        ? { model: next.localModel }
        : {}),
      ...(deviceChanged ? { device: next.localDevice } : {}),
    };
  }

  function buildSitePatch(next: SpeechProviderFormState): SpeechSitePatch {
    const language = next.language.trim();
    const languagePatch: Record<string, string | null> =
      kind === "stt" &&
      !next.fields.language.readOnly &&
      (language !== initialLanguage || (next.provider !== site.provider && language.length > 0))
        ? { language: language || null }
        : {};
    if (next.provider === "local") return buildLocalPatch(next, languagePatch);
    if (next.provider !== "openai") {
      throw new Error(`Cannot build save patch for unsupported speech provider: ${next.provider}`);
    }
    const patch: Record<string, string | null> = { provider: "openai", ...languagePatch };
    const apiKey = next.apiKey.trim();
    if (apiKey) {
      patch.apiKey = apiKey;
    } else if (next.willClearApiKey) {
      patch.apiKey = null;
    }
    if (selectedOpenAiModel !== null && !next.fields.model.readOnly) {
      patch.model = selectedOpenAiModel.trim() || null;
    }
    for (const key of changedOpenAiFields(next)) {
      if (next.fields[key].readOnly) continue;
      patch[key] = next[key].trim() || null;
    }
    return patch as SpeechSitePatch;
  }

  function publish(next: SpeechProviderFormState): void {
    if (closed) return;
    state = derive(next);
    for (const listener of listeners) listener();
  }

  function edit(change: Partial<SpeechProviderFormState>): void {
    if (state.saving) return;
    publish({ ...state, ...change });
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close() {
      closed = true;
      listeners.clear();
    },
    setProvider: (provider) => {
      if (!state.fields.provider.readOnly) edit({ provider });
    },
    setLocalModel: (localModel) => {
      if (!state.fields.model.readOnly) edit({ localModel });
    },
    setLocalDevice: (localDevice) => {
      if (!state.fields.device.readOnly) edit({ localDevice });
    },
    setApiKey: (apiKey) => {
      const clearApiKey = apiKey.trim().length > 0 ? false : state.clearApiKey;
      edit({ apiKey, clearApiKey });
    },
    setClearApiKey: (clearApiKey) => {
      if (state.hasSavedApiKey) edit({ clearApiKey });
    },
    setBaseUrl: (baseUrl) => {
      baseUrlTouched = true;
      edit({ baseUrl });
    },
    setOpenAiModel: (openAiModel) => {
      if (state.fields.model.readOnly) return;
      const trimmed = openAiModel.trim();
      const defaultForCurrent = resolveOpenAiModel(kind, savedOpenAi?.model, {
        isCustomBaseUrl: state.isCustomBaseUrl,
      });
      selectedOpenAiModel = trimmed === defaultForCurrent ? null : trimmed;
      edit({ openAiModel });
    },
    setLanguage: (language) => edit({ language }),
    setVoice: (voice) => edit({ voice }),
    async save(save) {
      if (!state.canSave) return { status: "skipped" };
      const patch = buildSpeechSitePatch(siteId, buildSitePatch(state));
      publish({ ...state, saving: true });
      try {
        await save(patch);
        return { status: "saved" };
      } catch (error) {
        publish({ ...state, saving: false });
        return { status: "failed", error };
      }
    },
  };
}

function buildFieldSources(
  siteId: SpeechSiteId,
  envOverrides: Record<string, string>,
): Record<SpeechProviderField, SpeechProviderFieldSource> {
  const source = (field: SpeechProviderField): SpeechProviderFieldSource => {
    const envVar = envOverrides[speechSiteFieldPath(siteId, field)] ?? null;
    return { envVar, readOnly: envVar !== null && !FALLBACK_FIELDS.has(field) };
  };
  return {
    provider: source("provider"),
    model: source("model"),
    device: source("device"),
    apiKey: source("apiKey"),
    baseUrl: source("baseUrl"),
    language: source("language"),
    voice: source("voice"),
  };
}

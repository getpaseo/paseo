import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  Text,
  View,
  type GestureResponderEvent,
  type PressableStateCallbackType,
} from "react-native";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Check from "lucide-react-native/icons/check";
import Download from "lucide-react-native/icons/download";
import Languages from "lucide-react-native/icons/languages";
import Trash2 from "lucide-react-native/icons/trash";
import type { LocalSpeechModel, SpeechSettingsPatch } from "@getpaseo/protocol/speech/rpc-schemas";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import {
  SettingsCard,
  SettingsInfoTip,
  SettingsInput,
  SettingsRow,
  SettingsSelect,
} from "@/components/settings";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { controlHeightForLayout } from "@/components/ui/control-geometry";
import { useContainedControlSize } from "@/components/ui/control-size";
import { foregroundIconColorMapping } from "@/components/ui/icon-color";
import { PressHighlight } from "@/components/ui/press-highlight";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { StatusBadge } from "@/components/ui/status-badge";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useToast } from "@/contexts/toast-api-context";
import { ICON_SIZE } from "@/styles/theme";
import { confirmDialog } from "@/utils/confirm-dialog";
import type { LocalSpeechModels } from "./use-local-speech-models";
import {
  openSpeechProviderForm,
  type SpeechProviderFieldSource,
  type SpeechProviderFormModel,
  type SpeechProviderFormSnapshot,
  type SpeechProviderFormState,
} from "./speech-provider-form";
import {
  LOCAL_SPEECH_DEVICES,
  SPEECH_PROVIDERS,
  buildOpenAiModelOptions,
  buildOpenAiVoiceOptions,
  formatLanguages,
  formatModelSize,
  getLocalModelState,
  resolveLocalModel,
  type LocalModelState,
  type LocalSpeechDevice,
  type SpeechProvider,
} from "./voice-settings";

const ThemedCheck = withUnistyles(Check);

export interface SpeechProviderSheetProps extends SpeechProviderFormSnapshot {
  title: string;
  localModels: LocalSpeechModels;
  isOffline?: boolean;
  visible: boolean;
  onClose: () => void;
  onDismiss: () => void;
  save: (patch: SpeechSettingsPatch) => Promise<unknown>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// The form opens from the props of the first render; later config changes do not reset input.
function useSpeechProviderForm(snapshot: SpeechProviderFormSnapshot): SpeechProviderFormModel {
  const [model] = useState(() => openSpeechProviderForm(snapshot));
  useEffect(() => () => model.close(), [model]);
  return model;
}

/** One speech site's provider and that provider's settings. Mount it fresh for each open. */
export function SpeechProviderSheet({
  title,
  siteId,
  site,
  envOverrides,
  localModels,
  isOffline = false,
  visible,
  onClose,
  onDismiss,
  save,
}: SpeechProviderSheetProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const model = useSpeechProviderForm({ siteId, site, envOverrides });
  const state = useSyncExternalStore(model.subscribe, model.getState, model.getState);

  const submit = useCallback(() => {
    if (isOffline) return;
    void model.save(save).then((result) => {
      if (result.status === "saved") onClose();
      if (result.status === "failed") {
        toast.error(`${t("settings.voice.saveError")}: ${errorMessage(result.error)}`);
      }
      return undefined;
    });
  }, [isOffline, model, onClose, save, t, toast]);

  const header = useMemo<SheetHeader>(() => ({ title }), [title]);
  const footer = useMemo(
    () => (
      <View style={styles.footer}>
        <Button
          style={styles.footerButton}
          variant="secondary"
          onPress={onClose}
          disabled={state.saving}
        >
          {t("settings.voice.cancel")}
        </Button>
        <Button
          style={styles.footerButton}
          variant="default"
          onPress={submit}
          disabled={isOffline || !state.canSave}
          loading={state.saving}
          testID="voice-provider-save"
        >
          {t("settings.voice.save")}
        </Button>
      </View>
    ),
    [isOffline, onClose, state.canSave, state.saving, submit, t],
  );

  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      onDismiss={onDismiss}
      footer={footer}
      testID="voice-provider-sheet"
    >
      {isOffline ? (
        <Alert
          size="sm"
          variant="warning"
          title={t("settings.voice.offline")}
          testID="voice-provider-offline-alert"
        />
      ) : null}
      <SettingsCard>
        <ProviderRow state={state} model={model} />
      </SettingsCard>
      <ProviderFields state={state} model={model} localModels={localModels} isOffline={isOffline} />
    </AdaptiveModalSheet>
  );
}

interface FormProps {
  state: SpeechProviderFormState;
  model: SpeechProviderFormModel;
}

/** The compute device only applies to transcribe.cpp models. */
function usesTranscribeCpp(
  state: SpeechProviderFormState,
  localModels: LocalSpeechModels,
): boolean {
  const selected = resolveLocalModel({
    kind: "stt",
    model: state.localModel ?? state.savedLocalModel,
    localModels: localModels.models,
  });
  return selected?.runtime === "transcribe-cpp";
}

function ProviderFields({
  state,
  model,
  localModels,
  isOffline,
}: FormProps & { localModels: LocalSpeechModels; isOffline: boolean }) {
  const { t } = useTranslation();
  if (state.provider === "local") {
    return (
      <>
        {state.kind === "stt" ? (
          <SettingsCard>
            {usesTranscribeCpp(state, localModels) ? (
              <LocalDeviceRow state={state} model={model} />
            ) : null}
            <LanguageField state={state} model={model} />
          </SettingsCard>
        ) : null}
        <LocalModelList
          state={state}
          model={model}
          localModels={localModels}
          isOffline={isOffline}
        />
      </>
    );
  }
  if (state.provider === "openai") {
    return <OpenAiFields state={state} model={model} />;
  }
  return (
    <Alert
      size="md"
      variant="info"
      title={t("settings.voice.unknownProvider", {
        provider: state.unknownProviderId ?? "",
      })}
      testID="voice-unknown-provider-alert"
    />
  );
}

function setByHint(t: TFunction, source: SpeechProviderFieldSource): string | undefined {
  return source.envVar ? t("settings.voice.setBy", { name: source.envVar }) : undefined;
}

function ProviderRow({ state, model }: FormProps) {
  const { t } = useTranslation();
  const source = state.fields.provider;
  const options = useMemo(
    () =>
      SPEECH_PROVIDERS.map((provider) => ({
        value: provider,
        label:
          provider === "openai" && state.kind === "tts"
            ? t("settings.voice.providers.openaiCompatible")
            : t(`settings.voice.providers.${provider}`),
        disabled: source.readOnly,
      })),
    [source.readOnly, state.kind, t],
  );
  return (
    <SettingsRow label={t("settings.voice.provider")} hint={setByHint(t, source)}>
      <SegmentedControl<SpeechProvider>
        options={options}
        value={state.provider === "unknown" ? null : state.provider}
        onValueChange={model.setProvider}
        testID="voice-provider-picker"
      />
    </SettingsRow>
  );
}

function LocalDeviceRow({ state, model }: FormProps) {
  const { t } = useTranslation();
  const source = state.fields.device;
  const options = useMemo(
    () =>
      LOCAL_SPEECH_DEVICES.map((device) => ({
        value: device,
        label: t(`settings.voice.device.${device}`),
        disabled: source.readOnly,
      })),
    [source.readOnly, t],
  );
  return (
    <SettingsRow
      label={t("settings.voice.device.label")}
      hint={setByHint(t, source) ?? t("settings.voice.device.hint")}
    >
      <SegmentedControl<LocalSpeechDevice>
        options={options}
        value={state.localDevice}
        onValueChange={model.setLocalDevice}
        testID="voice-local-device-picker"
      />
    </SettingsRow>
  );
}

function LanguageField({ state, model }: FormProps) {
  const { t } = useTranslation();
  return (
    <SettingsInput
      label={t("settings.voice.language")}
      hint={setByHint(t, state.fields.language)}
      initialValue={state.language}
      onChangeText={model.setLanguage}
      placeholder={t("settings.voice.languagePlaceholder")}
      disabled={state.fields.language.readOnly}
    />
  );
}

// ---------------------------------------------------------------------------
// OpenAI
// ---------------------------------------------------------------------------

function apiKeyPlaceholder(t: TFunction, state: SpeechProviderFormState): string {
  if (state.hasSavedApiKey && !state.willClearApiKey) {
    return t("settings.voice.openai.savedKeyPlaceholder");
  }
  if (state.kind === "tts" || state.isCustomBaseUrl) {
    return t("settings.voice.openai.optionalKeyPlaceholder");
  }
  return t("settings.voice.openai.keyPlaceholder");
}

function apiKeyHint(t: TFunction, state: SpeechProviderFormState): string | undefined {
  if (state.clearApiKey && state.apiKey.trim().length === 0) {
    return t("settings.voice.openai.keyWillBeCleared");
  }
  if (state.apiKeyClearedByHostChange) {
    return t("settings.voice.openai.keyClearedForNewHost");
  }
  return setByHint(t, state.fields.apiKey);
}

function ttsBaseUrlErrorMessage(t: TFunction, state: SpeechProviderFormState): string | undefined {
  if (!state.showBaseUrlError) return undefined;
  if (state.baseUrlError === "required") return t("settings.voice.openai.ttsBaseUrlRequiredError");
  if (state.baseUrlError === "discontinued") {
    return t("settings.voice.openai.ttsBaseUrlDiscontinuedError");
  }
  return t("settings.voice.openai.ttsBaseUrlInvalidError");
}

function OpenAiFields({ state, model }: FormProps) {
  const { t } = useTranslation();
  const isTts = state.kind === "tts";
  const apiKeyOptional = isTts || state.isCustomBaseUrl;
  const modelOptions = useMemo(
    () =>
      buildOpenAiModelOptions(state.kind, state.openAiModel, {
        isCustomBaseUrl: state.isCustomBaseUrl,
      }),
    [state.isCustomBaseUrl, state.kind, state.openAiModel],
  );
  const voiceOptions = useMemo(() => buildOpenAiVoiceOptions(state.voice), [state.voice]);
  const apiKeyInfo = useMemo(
    () => (
      <SettingsInfoTip
        title={t("settings.voice.openai.apiKey")}
        info={
          apiKeyOptional
            ? t("settings.voice.openai.apiKeyOptionalHint")
            : t("settings.voice.openai.apiKeyHint")
        }
      />
    ),
    [apiKeyOptional, t],
  );
  const baseUrlInfo = useMemo(
    () => (
      <SettingsInfoTip
        title={t("settings.voice.openai.baseUrl")}
        info={
          isTts ? t("settings.voice.openai.ttsBaseUrlHint") : t("settings.voice.openai.baseUrlHint")
        }
      />
    ),
    [isTts, t],
  );
  const handleToggleClearApiKey = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation();
      model.setClearApiKey(!state.clearApiKey);
    },
    [model, state.clearApiKey],
  );
  const canToggleClearApiKey =
    state.hasSavedApiKey && state.apiKey.trim().length === 0 && !state.apiKeyClearedByHostChange;
  const clearKeyLabel = state.clearApiKey
    ? t("settings.voice.openai.keepKey")
    : t("settings.voice.openai.clearKey");
  const clearKeyAction = useMemo(
    () =>
      canToggleClearApiKey ? (
        <Button
          variant="ghost"
          size="sm"
          onPress={handleToggleClearApiKey}
          accessibilityLabel={clearKeyLabel}
          style={styles.inlineTextAction}
          testID="voice-api-key-clear"
        >
          {clearKeyLabel}
        </Button>
      ) : undefined,
    [canToggleClearApiKey, clearKeyLabel, handleToggleClearApiKey],
  );
  const baseUrlError = ttsBaseUrlErrorMessage(t, state);
  const baseUrlHint =
    setByHint(t, state.fields.baseUrl) ??
    (isTts && !baseUrlError ? t("settings.voice.openai.ttsBaseUrlRequiredHint") : undefined);

  return (
    <View style={styles.openAiSection}>
      {state.isDiscontinuedTts ? (
        <Alert
          size="md"
          variant="warning"
          title={t("settings.voice.openai.ttsDiscontinued")}
          testID="voice-tts-discontinued-banner"
        />
      ) : null}
      <SettingsCard>
        <SettingsInput
          label={t("settings.voice.openai.apiKey")}
          labelAccessory={apiKeyInfo}
          hint={apiKeyHint(t, state)}
          initialValue={state.apiKey}
          onChangeText={model.setApiKey}
          secureTextEntry
          placeholder={apiKeyPlaceholder(t, state)}
          trailing={clearKeyAction}
        />
        <SettingsInput
          label={t("settings.voice.openai.baseUrl")}
          labelAccessory={baseUrlInfo}
          hint={baseUrlHint}
          error={baseUrlError}
          initialValue={state.baseUrl}
          onChangeText={model.setBaseUrl}
          placeholder={isTts ? "https://your-server/v1" : "https://api.openai.com/v1"}
        />
        <SettingsSelect
          label={t("settings.voice.model")}
          hint={setByHint(t, state.fields.model)}
          value={state.openAiModel}
          options={modelOptions}
          onValueChange={model.setOpenAiModel}
          onCustomValue={model.setOpenAiModel}
          disabled={state.fields.model.readOnly}
          searchable
          searchPlaceholder={t("settings.voice.openai.modelSearchPlaceholder")}
          allowCustomValue
          customValuePrefix={t("settings.voice.openai.customValuePrefix")}
        />
        {state.kind === "stt" ? (
          <LanguageField state={state} model={model} />
        ) : (
          <SettingsSelect
            label={t("settings.voice.voice")}
            hint={setByHint(t, state.fields.voice)}
            value={state.voice}
            options={voiceOptions}
            onValueChange={model.setVoice}
            onCustomValue={model.setVoice}
            disabled={state.fields.voice.readOnly}
            searchable
            searchPlaceholder={t("settings.voice.openai.voiceSearchPlaceholder")}
            allowCustomValue
            customValuePrefix={t("settings.voice.openai.customValuePrefix")}
          />
        )}
      </SettingsCard>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Local: the catalog, with the selected model checked
// ---------------------------------------------------------------------------

function LocalModelList({
  state,
  model,
  localModels,
  isOffline,
}: FormProps & { localModels: LocalSpeechModels; isOffline: boolean }) {
  const { t } = useTranslation();
  const { models, isLoading, error, refresh, download, remove } = localModels;
  const kindModels = useMemo(
    () => models.filter((entry) => entry.kind === state.kind),
    [models, state.kind],
  );
  const selectedId =
    state.localModel ??
    resolveLocalModel({ kind: state.kind, model: state.savedLocalModel, localModels: models })?.id;
  const source = state.fields.model;

  if (kindModels.length === 0) {
    if (error) {
      return (
        <SettingsCard>
          <SettingsRow label={t("settings.voice.models.loadError")} hint={error.message}>
            <Button variant="outline" onPress={refresh} disabled={isOffline}>
              {t("settings.voice.retry")}
            </Button>
          </SettingsRow>
        </SettingsCard>
      );
    }
    return (
      <SettingsCard>
        <SettingsRow
          label={isLoading ? t("settings.voice.models.loading") : t("settings.voice.models.none")}
        />
      </SettingsCard>
    );
  }
  return (
    <SettingsCard testID="voice-local-models">
      {kindModels.map((entry) => (
        <LocalModelRow
          key={entry.id}
          model={entry}
          selected={entry.id === selectedId}
          selectionLocked={source.readOnly}
          isOffline={isOffline}
          hint={entry.id === selectedId ? setByHint(t, source) : undefined}
          onSelect={model.setLocalModel}
          onDownload={download}
          onDelete={remove}
        />
      ))}
    </SettingsCard>
  );
}

function progressLabel(
  t: TFunction,
  state: Extract<LocalModelState, { kind: "downloading" | "extracting" }>,
): string {
  if (state.kind === "extracting") return t("settings.voice.models.extracting");
  if (state.percent === null) return t("settings.voice.models.downloading");
  return t("settings.voice.models.downloadingPercent", { percent: state.percent });
}

type HoverState = PressableStateCallbackType & { hovered?: boolean };

function LocalModelRow({
  model,
  selected,
  selectionLocked,
  isOffline,
  hint,
  onSelect,
  onDownload,
  onDelete,
}: {
  model: LocalSpeechModel;
  selected: boolean;
  selectionLocked: boolean;
  isOffline: boolean;
  /** Why the selection is fixed, shown on the selected row. */
  hint: string | undefined;
  onSelect: (modelId: string) => void;
  onDownload: (modelId: string) => Promise<void>;
  onDelete: (modelId: string) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const state = getLocalModelState(model);
  const [actionError, setActionError] = useState<string | null>(null);

  const select = useCallback(() => onSelect(model.id), [model.id, onSelect]);
  const download = useCallback(() => {
    setActionError(null);
    onDownload(model.id).catch((error: unknown) => setActionError(errorMessage(error)));
  }, [model.id, onDownload]);
  const remove = useCallback(() => {
    void confirmDialog({
      title: t("settings.voice.models.deleteTitle", { label: model.label }),
      message: t("settings.voice.models.deleteMessage", {
        size: formatModelSize(model.downloadSizeBytes),
      }),
      confirmLabel: t("settings.voice.models.delete"),
      destructive: true,
    })
      .then((confirmed) => {
        if (!confirmed) return undefined;
        setActionError(null);
        return onDelete(model.id);
      })
      .catch((error: unknown) => setActionError(errorMessage(error)));
  }, [model.downloadSizeBytes, model.id, model.label, onDelete, t]);

  const languages = formatLanguages({
    languages: model.languages,
    locale: i18n.language,
    formatMore: (listed, count) =>
      t("settings.voice.models.moreLanguages", { languages: listed, count }),
  });
  const details = useMemo(
    () => (
      <View style={styles.details}>
        <SettingsInfoTip
          title={model.label}
          info={model.description}
          testID={`voice-model-${model.id}-description`}
        />
        <SettingsInfoTip
          title={model.label}
          info={languages}
          icon={Languages}
          accessibilityLabel={t("settings.voice.models.languages", { label: model.label })}
          testID={`voice-model-${model.id}-languages`}
        />
        <Text style={styles.metaText}>{formatModelSize(model.downloadSizeBytes)}</Text>
        {state.kind === "installed" ? (
          <StatusBadge
            size="xs"
            variant="success"
            label={
              model.inUse ? t("settings.voice.models.inUse") : t("settings.voice.models.downloaded")
            }
          />
        ) : null}
        {hint ? <Text style={styles.metaText}>{hint}</Text> : null}
      </View>
    ),
    [
      hint,
      languages,
      model.description,
      model.downloadSizeBytes,
      model.id,
      model.inUse,
      model.label,
      state.kind,
      t,
    ],
  );

  const recommended = useMemo(
    () =>
      model.isDefault ? (
        <StatusBadge size="xs" label={t("settings.voice.models.recommended")} />
      ) : undefined,
    [model.isDefault, t],
  );

  // Phone rows have no room beside the label for a labelled button, so actions show their icon.
  const compact = useIsCompactFormFactor();
  const downloadLabel =
    state.kind === "failed" ? t("settings.voice.retry") : t("settings.voice.models.download");
  let control = null;
  if (state.kind === "downloading" || state.kind === "extracting") {
    control = (
      <View style={styles.progress}>
        <LoadingSpinner size="small" color={styles.spinnerColor.color} />
        <Text style={styles.metaText}>{progressLabel(t, state)}</Text>
      </View>
    );
  } else if (state.kind === "installed") {
    control = model.inUse ? null : (
      <Button
        variant="ghost"
        leftIcon={Trash2}
        onPress={remove}
        disabled={isOffline}
        accessibilityLabel={t("settings.voice.models.deleteAction", { label: model.label })}
        testID={`voice-model-delete-${model.id}`}
      >
        {compact ? null : t("settings.voice.models.delete")}
      </Button>
    );
  } else {
    control = (
      <Button
        variant="outline"
        leftIcon={Download}
        onPress={download}
        disabled={isOffline}
        accessibilityLabel={t("settings.voice.models.downloadAction", { label: model.label })}
        testID={`voice-model-download-${model.id}`}
      >
        {compact ? null : downloadLabel}
      </Button>
    );
  }

  const rowStyle = useCallback(
    ({ hovered }: HoverState) => [!selectionLocked && hovered && styles.rowHovered],
    [selectionLocked],
  );
  const accessibilityState = useMemo(
    () => ({ checked: selected, disabled: selectionLocked }),
    [selected, selectionLocked],
  );

  return (
    <PressHighlight
      accessibilityRole="radio"
      accessibilityLabel={model.label}
      accessibilityState={accessibilityState}
      aria-checked={selected}
      disabled={selectionLocked}
      onPress={select}
      style={rowStyle}
      highlightStyle={styles.rowPressed}
      testID={`voice-model-${model.id}`}
    >
      <SettingsRow
        label={model.label}
        labelAccessory={recommended}
        hint={details}
        error={actionError ?? (state.kind === "failed" ? state.error : null)}
      >
        <TrailingControls>
          {control}
          <View style={styles.checkSlot}>
            {selected ? (
              <ThemedCheck size={ICON_SIZE.sm} uniProps={foregroundIconColorMapping} />
            ) : null}
          </View>
        </TrailingControls>
      </SettingsRow>
    </PressHighlight>
  );
}

// Every catalog row is as tall as one holding a button, so a row does not shrink when its
// download finishes and the button goes away.
function TrailingControls({ children }: { children: ReactNode }) {
  const size = useContainedControlSize() ?? "md";
  const isCompact = useIsCompactFormFactor();
  const style = useMemo(
    () => [styles.trailing, { minHeight: controlHeightForLayout(size, isCompact) }],
    [size, isCompact],
  );
  return <View style={style}>{children}</View>;
}

const styles = StyleSheet.create((theme) => ({
  openAiSection: {
    gap: theme.spacing[3],
  },
  inlineTextAction: {
    flexShrink: 0,
    marginVertical: -theme.spacing[1],
    marginRight: -theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
  },
  footer: {
    flex: 1,
    flexDirection: "row",
    gap: theme.spacing[3],
  },
  footerButton: {
    flex: 1,
  },
  rowHovered: {
    backgroundColor: theme.colors.surface2,
  },
  rowPressed: {
    backgroundColor: theme.colors.surface3,
  },
  // The model's details sit on the hint line, so every catalog row has the same two lines.
  details: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
    marginTop: theme.spacing[1],
  },
  metaText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontVariant: ["tabular-nums"],
  },
  trailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  checkSlot: {
    width: ICON_SIZE.sm,
    alignItems: "center",
  },
  progress: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  spinnerColor: {
    color: theme.colors.foregroundMuted,
  },
}));

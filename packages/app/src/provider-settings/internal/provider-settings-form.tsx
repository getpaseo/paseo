import type {
  ProviderConfigField,
  ProviderInstanceSettingsSnapshot,
} from "@getpaseo/protocol/provider-config";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@/components/settings";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { ScrollableCodeSurface } from "@/components/ui/scrollable-code-surface";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useToast } from "@/contexts/toast-api-context";
import { copyToClipboard } from "@/utils/copy-to-clipboard";
import { type ProviderSettingsWriter } from "./instance-settings";
import {
  openProviderSettingsForm,
  type DirectoryMode,
  type ProviderSettingsFormHost,
  type ProviderSettingsFormModel,
} from "./settings-form-model";

/** The settings a provider declares, a row each in the order it declares them, and one Save. */
export function ProviderSettingsForm({
  settings,
  values,
  writer,
  onDirtyChange,
}: {
  settings: Omit<ProviderInstanceSettingsSnapshot, "values">;
  values: Record<string, unknown>;
  writer: ProviderSettingsWriter;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t } = useTranslation();
  const { fields, secretStatus, managedDirPath } = settings;
  const host = useMemo<ProviderSettingsFormHost>(
    () => ({ fields, values, secretStatus, managedDirPath }),
    [fields, managedDirPath, secretStatus, values],
  );
  const [model] = useState(() => openProviderSettingsForm(host));
  useEffect(() => model.applyHost(host), [host, model]);
  useEffect(() => () => model.close(), [model]);

  const state = useSyncExternalStore(model.subscribe, model.getState, model.getState);
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  useLayoutEffect(() => void onDirtyChangeRef.current?.(state.isDirty), [state.isDirty]);
  useLayoutEffect(() => () => onDirtyChangeRef.current?.(false), []);

  const handleSave = useCallback(() => void model.save(writer), [model, writer]);

  const shown = state.visibleFields;
  if (shown.length === 0) return null;
  const textState = (field: TextConfigField): TextSettingState => ({
    field,
    text: state.textValues[field.key] ?? "",
    revision: state.revisions[field.key] ?? 0,
    secretStored: state.secretStatus[field.key] === true,
    pendingClear: state.pendingSecretClears[field.key] === true,
    disabled: state.isSaving,
    model,
    onSubmit: handleSave,
  });
  return (
    <SettingsSection title={t("settings.providers.instance.settings")}>
      <SettingsCard testID="provider-settings-form">
        {shown.map((field) => {
          switch (field.type) {
            case "directory":
              return (
                <DirectorySetting
                  key={field.key}
                  field={field}
                  mode={state.directoryModes[field.key] ?? null}
                  path={state.textValues[field.key] ?? ""}
                  revision={state.revisions[field.key] ?? 0}
                  disabled={state.isSaving}
                  model={model}
                  onSubmit={handleSave}
                  managedPath={managedDirPath}
                />
              );
            case "select":
              return (
                <SelectSetting
                  key={field.key}
                  field={field}
                  value={state.effective[field.key]}
                  disabled={state.isSaving}
                  model={model}
                />
              );
            case "toggle":
              return (
                <ToggleSetting
                  key={field.key}
                  field={field}
                  value={state.effective[field.key] === true}
                  disabled={state.isSaving}
                  model={model}
                />
              );
            default:
              return <TextSetting key={field.key} {...textState(field)} />;
          }
        })}
      </SettingsCard>
      <View style={styles.footer}>
        {state.error ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {state.error}
          </Text>
        ) : null}
        <Button
          variant="default"
          disabled={!state.canSave}
          loading={state.isSaving}
          onPress={handleSave}
          testID="provider-settings-save"
        >
          {t("common.actions.save")}
        </Button>
      </View>
    </SettingsSection>
  );
}

type SelectConfigField = Extract<ProviderConfigField, { options: unknown }>;
type ToggleConfigField = Extract<ProviderConfigField, { type: "toggle" }>;
type TextConfigField = Extract<ProviderConfigField, { type: "text" | "secret" }>;

interface TextSettingState {
  field: TextConfigField;
  text: string;
  revision: number;
  secretStored: boolean;
  pendingClear: boolean;
  disabled: boolean;
  model: ProviderSettingsFormModel;
  onSubmit: () => void;
}

function SelectSetting({
  field,
  value,
  disabled,
  model,
}: {
  field: SelectConfigField;
  value: unknown;
  disabled: boolean;
  model: ProviderSettingsFormModel;
}) {
  const { t } = useTranslation();
  const handleSelect = useCallback(
    (next: string) => model.setSelect(field.key, next),
    [field.key, model],
  );
  const selected = typeof value === "string" ? value : undefined;
  const hint = field.options.find((option) => option.value === selected)?.description;
  return (
    <SettingsSelect
      label={field.label}
      hint={hint ?? field.description}
      value={selected}
      disabled={disabled}
      placeholder={t("settings.providers.instance.notSet")}
      options={field.options}
      onValueChange={handleSelect}
    />
  );
}

function ToggleSetting({
  field,
  value,
  disabled,
  model,
}: {
  field: ToggleConfigField;
  value: boolean;
  disabled: boolean;
  model: ProviderSettingsFormModel;
}) {
  const handleToggle = useCallback(
    (next: boolean) => model.setToggle(field.key, next),
    [field.key, model],
  );
  return (
    <SettingsSwitch
      label={field.label}
      hint={field.description}
      value={value}
      disabled={disabled}
      onValueChange={handleToggle}
    />
  );
}

function TextSetting({
  field,
  text,
  revision,
  secretStored,
  pendingClear,
  disabled,
  model,
  onSubmit,
}: TextSettingState) {
  const { t } = useTranslation();
  const secret = field.type === "secret";
  const onChangeText = useCallback(
    (next: string) => {
      if (secret) model.setSecretText(field.key, next);
      else model.setText(field.key, next);
    },
    [field.key, model, secret],
  );
  const onClear = useCallback(() => model.clearSecret(field.key), [field.key, model]);
  const onUndo = useCallback(() => model.undoClearSecret(field.key), [field.key, model]);
  const empty = field.placeholder ?? t("settings.providers.instance.notSet");
  const placeholder = secret && secretStored && !pendingClear ? STORED_SECRET : empty;
  return (
    <SettingsRow label={field.label} hint={field.description} controlLayout="stacked">
      <View style={styles.line}>
        <View style={styles.input}>
          <FormTextInput
            initialValue={text}
            resetKey={revision}
            editable={!disabled}
            onChangeText={onChangeText}
            onSubmitEditing={onSubmit}
            placeholder={placeholder}
            secureTextEntry={secret}
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel={field.label}
          />
        </View>
        {secret ? (
          <View style={styles.actions}>
            <Button
              variant="ghost"
              onPress={pendingClear ? onUndo : onClear}
              disabled={(!pendingClear && !secretStored) || disabled}
              accessibilityLabel={t(
                pendingClear
                  ? "settings.providers.instance.undoClearField"
                  : "settings.providers.instance.clearField",
                { label: field.label },
              )}
            >
              {t(
                pendingClear
                  ? "settings.providers.instance.undo"
                  : "settings.providers.instance.clear",
              )}
            </Button>
          </View>
        ) : null}
      </View>
    </SettingsRow>
  );
}

const STORED_SECRET = "••••••••";

function DirectorySetting({
  field,
  mode,
  path,
  revision,
  disabled,
  model,
  onSubmit,
  managedPath,
}: {
  field: Extract<ProviderConfigField, { type: "directory" }>;
  mode: DirectoryMode | null;
  path: string;
  revision: number;
  disabled: boolean;
  model: ProviderSettingsFormModel;
  onSubmit: () => void;
  managedPath?: string;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const pick = useCallback(
    (next: DirectoryMode) => model.setDirectoryMode(field.key, next),
    [field.key, model],
  );
  const typePath = useCallback(
    (text: string) => model.setDirectoryPath(field.key, text),
    [field.key, model],
  );
  const copyManaged = useCallback(() => {
    if (managedPath) void copyToClipboard(managedPath).then(() => toast.copied(field.label));
  }, [field.label, managedPath, toast]);
  const hint = {
    default: field.description,
    managed: t("settings.providers.instance.managedHint"),
    custom: t("settings.providers.instance.customHint"),
  }[mode ?? "default"];
  return (
    <SettingsRow label={field.label} hint={hint} controlLayout="stacked">
      <SegmentedControl<DirectoryMode>
        fill
        variant="track"
        options={[
          { value: "default", label: t("settings.providers.instance.defaultMode") },
          { value: "managed", label: t("settings.providers.instance.managedMode") },
          { value: "custom", label: t("settings.providers.instance.customMode") },
        ]}
        value={mode}
        onValueChange={pick}
      />
      {mode === "custom" ? (
        <View style={styles.dirPath}>
          <FormTextInput
            initialValue={path}
            resetKey={revision}
            editable={!disabled}
            accessibilityLabel={field.label}
            placeholder={t("settings.providers.instance.folderPath")}
            autoCapitalize="none"
            autoCorrect={false}
            onChangeText={typePath}
            onSubmitEditing={onSubmit}
            style={styles.dirBlock}
          />
        </View>
      ) : null}
      {mode === "managed" && managedPath ? (
        <View style={styles.dirPath}>
          <View style={styles.dirBlock}>
            <ScrollableCodeSurface horizontal={false}>{managedPath}</ScrollableCodeSurface>
          </View>
          <Button
            variant="outline"
            onPress={copyManaged}
            accessibilityLabel={t("settings.providers.instance.copyField", { label: field.label })}
          >
            {t("common.actions.copy")}
          </Button>
        </View>
      ) : null}
    </SettingsRow>
  );
}

const styles = StyleSheet.create((theme) => ({
  footer: {
    // With the section's own gap, the distance Save keeps from the card on the other pages.
    marginTop: theme.spacing[1],
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[3],
  },
  error: {
    // Without a minimum the line is as wide as its longest word, and a URL leaves the page.
    flex: 1,
    minWidth: 0,
    marginLeft: theme.spacing[1],
    color: theme.colors.statusDanger,
    fontSize: theme.fontSize.sm,
  },
  line: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.spacing[2] },
  input: { flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: theme.spacing[24] },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginLeft: "auto",
  },
  dirPath: {
    marginTop: theme.spacing[2],
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  dirBlock: { flex: 1, minWidth: 0 },
}));

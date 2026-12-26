import type {
  ProviderConfigField,
  ProviderInstanceSettingsSnapshot,
} from "@getpaseo/protocol/provider-config";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@/components/settings";
import { Button } from "@/components/ui/button";
import { toErrorMessage } from "@/utils/error-messages";
import { DirectorySetting } from "./directory-setting";
import { DraftTextControls, DraftTextRow, type DraftTextProps } from "./draft-text-row";
import type { ProviderSettingsWriter } from "./instance-settings";
import {
  EMPTY_SETTINGS_DRAFT,
  clearDraftSecretOverride,
  clearSecretsFromDraft,
  clearValuesFromDraft,
  evaluateSettingsDraft,
  markDraftSecretClear,
  setDraftSecretText,
  setDraftValue,
  type DirectoryDraft,
  type ProviderSettingsDraft,
  type SecretDraft,
} from "./settings-draft";

const STORED_SECRET = "••••••••";
const DEFAULT_DIRECTORY_DRAFT: DirectoryDraft = { mode: "default" };

/**
 * The settings a provider declares. All edits stay in a local draft until the card's explicit Save
 * button commits them: secrets first, then non-secret config in one patch.
 */
export function ProviderSettingsForm({
  settings,
  values,
  writer,
  onDirtyChange,
}: {
  /** Its values trail the config, so the form reads config instead. */
  settings: Omit<ProviderInstanceSettingsSnapshot, "values">;
  values: Record<string, unknown>;
  writer: ProviderSettingsWriter;
  /** Called whenever the form transitions between clean and dirty, and with `false` on unmount. */
  onDirtyChange?: (isDirty: boolean) => void;
}) {
  const { t } = useTranslation();
  const { fields, secretStatus, managedDirPath } = settings;
  const [draft, setDraft] = useState<ProviderSettingsDraft>(EMPTY_SETTINGS_DRAFT);
  const [revisions, setRevisions] = useState<Record<string, number>>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const mounted = useRef(false);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const bumpRevisions = useCallback((keys: Iterable<string>) => {
    setRevisions((current) => {
      const next = { ...current };
      let changed = false;
      for (const key of keys) {
        next[key] = (current[key] ?? 0) + 1;
        changed = true;
      }
      return changed ? next : current;
    });
  }, []);

  const evaluated = useMemo(
    () => evaluateSettingsDraft({ fields, savedValues: values, secretStatus, draft }),
    [draft, fields, secretStatus, values],
  );

  // When a clean text or directory field receives a new value from the host (e.g. another client
  // saved), bump its resetKey so FormTextInput displays the updated host value.
  const prevSavedValuesRef = useRef<Record<string, unknown>>(values);
  useLayoutEffect(() => {
    const prev = prevSavedValuesRef.current;
    prevSavedValuesRef.current = values;
    const keysToBump: string[] = [];
    for (const field of fields) {
      if (field.type !== "text" && field.type !== "directory") continue;
      if (Object.hasOwn(draft.values, field.key)) continue;
      if (prev[field.key] !== values[field.key]) keysToBump.push(field.key);
    }
    if (keysToBump.length > 0) bumpRevisions(keysToBump);
  }, [bumpRevisions, draft.values, fields, values]);

  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  useLayoutEffect(() => {
    onDirtyChangeRef.current?.(evaluated.isDirty);
  }, [evaluated.isDirty]);
  useLayoutEffect(() => {
    return () => onDirtyChangeRef.current?.(false);
  }, []);

  const setField = useCallback(
    (key: string, next: string | boolean | DirectoryDraft | undefined) => {
      setSaveError(null);
      setDraft((current) => setDraftValue(current, key, next));
    },
    [],
  );

  const setSecretText = useCallback((key: string, text: string) => {
    setSaveError(null);
    setDraft((current) => setDraftSecretText(current, key, text));
  }, []);

  const clearSecret = useCallback(
    (key: string) => {
      setSaveError(null);
      setDraft((current) => markDraftSecretClear(current, key));
      bumpRevisions([key]);
    },
    [bumpRevisions],
  );

  const undoClearSecret = useCallback(
    (key: string) => {
      setSaveError(null);
      setDraft((current) => clearDraftSecretOverride(current, key));
      bumpRevisions([key]);
    },
    [bumpRevisions],
  );

  const handleSave = useCallback(async () => {
    if (!evaluated.canSave || saving) return;
    const { secretUpdates, configUpdates, submittedSecrets, submittedValues } = evaluated.savePlan;
    setSaving(true);
    setSaveError(null);
    try {
      // Write secrets BEFORE patching non-secret config so switching to API key + pasting a key
      // never triggers a transient missing-secret failure on the daemon.
      if (secretUpdates) {
        await writer.saveSecrets(secretUpdates);
        if (mounted.current) {
          setDraft((current) => clearSecretsFromDraft(current, submittedSecrets));
          bumpRevisions(Object.keys(submittedSecrets));
        }
      }
      if (configUpdates) {
        await writer.saveValues(configUpdates);
        if (mounted.current) {
          setDraft((current) => clearValuesFromDraft(current, submittedValues));
          bumpRevisions(Object.keys(submittedValues));
        }
      }
    } catch (failure) {
      if (mounted.current) {
        setSaveError(toErrorMessage(failure));
      }
    } finally {
      if (mounted.current) {
        setSaving(false);
      }
    }
  }, [bumpRevisions, evaluated.canSave, evaluated.savePlan, saving, writer]);

  if (evaluated.shownFields.length === 0) return null;
  const { rows, lines } = arrangeFields(fields, evaluated.shownFields);
  const textState = (field: TextConfigField): TextSettingState => ({
    field,
    value: evaluated.effectiveValues[field.key],
    secretStored: secretStatus[field.key] === true,
    secretDraft: draft.secrets[field.key],
    resetKey: revisions[field.key] ?? 0,
    disabled: saving,
    onChangeField: setField,
    onChangeSecretText: setSecretText,
    onClearSecret: clearSecret,
    onUndoClearSecret: undoClearSecret,
  });

  return (
    <SettingsSection title={t("settings.providers.instance.settings")}>
      <SettingsCard testID="provider-settings-form">
        {rows.map((field) => {
          switch (field.type) {
            case "directory":
              return (
                <DirectoryRow
                  key={field.key}
                  field={field}
                  value={evaluated.directoryDrafts[field.key] ?? DEFAULT_DIRECTORY_DRAFT}
                  onChangeField={setField}
                  disabled={saving}
                  resetKey={revisions[field.key] ?? 0}
                  managedPath={managedDirPath}
                />
              );
            case "select": {
              const line = lines.get(field.key);
              return (
                <SelectSetting
                  key={field.key}
                  field={field}
                  value={evaluated.effectiveValues[field.key]}
                  disabled={saving}
                  onChangeField={setField}
                  paired={line !== undefined}
                  beside={line?.field ? textState(line.field) : null}
                />
              );
            }
            case "toggle":
              return (
                <ToggleSetting
                  key={field.key}
                  field={field}
                  value={evaluated.effectiveValues[field.key] === true}
                  disabled={saving}
                  onChangeField={setField}
                />
              );
            default:
              return <TextSetting key={field.key} {...textState(field)} />;
          }
        })}
        <View style={styles.footer}>
          {saveError ? (
            <Text style={styles.error} accessibilityRole="alert">
              {saveError}
            </Text>
          ) : null}
          <Button
            variant="default"
            disabled={!evaluated.canSave || saving}
            loading={saving}
            onPress={handleSave}
            testID="provider-settings-save-button"
          >
            {saving ? t("settings.providers.instance.saving") : t("common.actions.save")}
          </Button>
        </View>
      </SettingsCard>
    </SettingsSection>
  );
}

type DirectoryConfigField = Extract<ProviderConfigField, { type: "directory" }>;
type SelectConfigField = Extract<ProviderConfigField, { options: unknown }>;
type ToggleConfigField = Extract<ProviderConfigField, { type: "toggle" }>;
// The protocol declares text and secret as one shape.
type TextConfigField = Extract<ProviderConfigField, { type: "text" | "secret" }>;

type ChangeField = (key: string, next: string | boolean | DirectoryDraft | undefined) => void;

/** A select's line, and the field on it while the chosen option brings one. */
interface SelectLine {
  field?: TextConfigField;
}

/**
 * Splits the shown fields into rows and select lines. A text or secret field that one option of a
 * select brings sits on that select's line, so choosing the option adds no row. The line is kept for
 * every select that has such a field, chosen or not, so the select itself never moves.
 */
function arrangeFields(fields: ProviderConfigField[], shown: ProviderConfigField[]) {
  const lines = new Map<string, SelectLine>();
  for (const field of fields) {
    const select = selectOfOnlyOption(fields, field);
    if (select && shown.some((candidate) => candidate.key === select)) lines.set(select, {});
  }
  const rows = shown.filter((field) => {
    const select = selectOfOnlyOption(fields, field);
    const line = select ? lines.get(select) : undefined;
    if (!line || line.field) return true;
    line.field = field as TextConfigField;
    return false;
  });
  return { rows, lines };
}

/** The select whose one option makes this text or secret field visible, or null. */
function selectOfOnlyOption(
  fields: ProviderConfigField[],
  field: ProviderConfigField,
): string | null {
  if (field.type !== "text" && field.type !== "secret") return null;
  const condition = field.visibleWhen;
  if (!condition || (Array.isArray(condition.equals) && condition.equals.length !== 1)) return null;
  const owner = fields.find((candidate) => candidate.key === condition.key);
  return owner?.type === "select" ? owner.key : null;
}

interface TextSettingState {
  field: TextConfigField;
  value: unknown;
  secretStored: boolean;
  secretDraft: SecretDraft | undefined;
  resetKey: number;
  disabled: boolean;
  onChangeField: ChangeField;
  onChangeSecretText: (key: string, text: string) => void;
  onClearSecret: (key: string) => void;
  onUndoClearSecret: (key: string) => void;
}

function DirectoryRow({
  field,
  value,
  onChangeField,
  disabled,
  resetKey,
  managedPath,
}: {
  field: DirectoryConfigField;
  value: DirectoryDraft;
  onChangeField: ChangeField;
  disabled: boolean;
  resetKey: number;
  managedPath?: string;
}) {
  const handleChange = useCallback(
    (next: DirectoryDraft) => onChangeField(field.key, next),
    [field.key, onChangeField],
  );
  return (
    <DirectorySetting
      field={field}
      value={value}
      onChange={handleChange}
      disabled={disabled}
      resetKey={resetKey}
      managedPath={managedPath}
    />
  );
}

function ToggleSetting({
  field,
  value,
  disabled,
  onChangeField,
}: {
  field: ToggleConfigField;
  value: boolean;
  disabled: boolean;
  onChangeField: ChangeField;
}) {
  const handleChange = useCallback(
    (next: boolean) => onChangeField(field.key, next),
    [field.key, onChangeField],
  );
  return (
    <SettingsSwitch
      label={field.label}
      hint={field.description}
      value={value}
      disabled={disabled}
      onValueChange={handleChange}
    />
  );
}

function SelectSetting({
  field,
  value,
  disabled,
  onChangeField,
  paired,
  beside,
}: {
  field: SelectConfigField;
  value: unknown;
  disabled: boolean;
  onChangeField: ChangeField;
  /** Whether any option brings a field, so the select keeps a line for it. */
  paired: boolean;
  /** The field the chosen option brings. */
  beside: TextSettingState | null;
}) {
  const { t } = useTranslation();
  const handleChange = useCallback(
    (next: string) => onChangeField(field.key, next),
    [field.key, onChangeField],
  );
  const input = useMemo(
    () => (beside ? <TextBeside key={beside.field.key} {...beside} /> : null),
    [beside],
  );
  const selected = typeof value === "string" ? value : undefined;
  const hint = field.options.find((option) => option.value === selected)?.description;
  const clearHint =
    beside?.field.type === "secret" && beside.secretDraft?.action === "clear"
      ? t("settings.providers.instance.willClearOnSave")
      : undefined;
  return (
    <SettingsSelect
      label={field.label}
      hint={clearHint ?? beside?.field.description ?? hint ?? field.description}
      value={selected}
      disabled={disabled}
      placeholder={t("settings.providers.instance.notSet")}
      options={field.options}
      onValueChange={handleChange}
      controlLayout={paired ? "paired" : undefined}
      beside={input}
    />
  );
}

function TextSetting(state: TextSettingState) {
  const text = useTextSetting(state);
  return <DraftTextRow hint={state.field.description} {...text} />;
}

function TextBeside(state: TextSettingState) {
  const text = useTextSetting(state);
  return <DraftTextControls {...text} />;
}

function useTextSetting({
  field,
  value,
  secretStored,
  secretDraft,
  resetKey,
  disabled,
  onChangeField,
  onChangeSecretText,
  onClearSecret,
  onUndoClearSecret,
}: TextSettingState): DraftTextProps {
  const { t } = useTranslation();
  const secret = field.type === "secret";
  const onChangeText = useCallback(
    (text: string) => {
      if (secret) onChangeSecretText(field.key, text);
      else onChangeField(field.key, text);
    },
    [field.key, onChangeField, onChangeSecretText, secret],
  );
  const onClear = useCallback(() => onClearSecret(field.key), [field.key, onClearSecret]);
  const onUndoClear = useCallback(
    () => onUndoClearSecret(field.key),
    [field.key, onUndoClearSecret],
  );
  const empty = field.placeholder ?? t("settings.providers.instance.notSet");
  const clear = useMemo(
    () => ({
      stored: secretStored,
      pendingClear: secretDraft?.action === "clear",
      onClear,
      onUndoClear,
    }),
    [onClear, onUndoClear, secretDraft?.action, secretStored],
  );
  if (!secret) {
    return {
      label: field.label,
      placeholder: empty,
      value: typeof value === "string" ? value : "",
      resetKey,
      disabled,
      onChangeText,
    };
  }
  const pendingClear = secretDraft?.action === "clear";
  const draftValue = secretDraft?.action === "replace" ? secretDraft.value : "";
  return {
    secret: true,
    label: field.label,
    // A stored secret never comes back, so dots stand in for it unless cleared in the draft.
    placeholder: secretStored && !pendingClear ? STORED_SECRET : empty,
    value: draftValue,
    resetKey,
    disabled,
    onChangeText,
    clear,
  };
}

const styles = StyleSheet.create((theme) => ({
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors.border,
  },
  error: {
    flex: 1,
    minWidth: 0,
    fontSize: theme.fontSize.sm,
    color: theme.colors.statusDanger,
  },
}));

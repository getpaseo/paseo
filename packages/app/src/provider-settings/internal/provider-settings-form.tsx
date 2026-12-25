import {
  effectiveProviderSettings,
  visibleProviderConfigFields,
  type ProviderConfigField,
  type ProviderInstanceSettingsSnapshot,
} from "@getpaseo/protocol/provider-config";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@/components/settings";
import { toErrorMessage } from "@/utils/error-messages";
import { DirectorySetting } from "./directory-setting";
import { DraftTextControls, DraftTextRow, type DraftTextProps } from "./draft-text-row";
import { type ProviderSettingsWriter, type SettingValue } from "./instance-settings";

/** The settings a provider declares. A select's text or secret field shares its line. */
export function ProviderSettingsForm({
  settings,
  values,
  writer,
}: {
  /** Its values trail the config, so the form reads config instead. */
  settings: Omit<ProviderInstanceSettingsSnapshot, "values">;
  values: Record<string, unknown>;
  writer: ProviderSettingsWriter;
}) {
  const { t } = useTranslation();
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const previewCustom = useCallback((key: string, path: string | undefined) => {
    setPreviews((current) => {
      if (current[key] === path) return current;
      const next = { ...current };
      if (path === undefined) delete next[key];
      else next[key] = path;
      return next;
    });
  }, []);
  const { fields, secretStatus, managedDirPath } = settings;
  const effective = effectiveProviderSettings(fields, values);
  const preview = { ...values };
  for (const [key, path] of Object.entries(previews)) preview[key] = { mode: "custom", path };
  const shown = visibleProviderConfigFields(fields, preview);
  if (shown.length === 0) return null;
  const { rows, lines } = arrangeFields(fields, shown);
  const textState = (field: TextConfigField) => ({
    field,
    value: effective[field.key],
    secretStored: secretStatus[field.key] === true,
    writer,
  });
  return (
    <SettingsSection title={t("settings.providers.instance.settings")}>
      <SettingsCard testID="provider-settings-form">
        {rows.map((field) => {
          switch (field.type) {
            case "directory":
              return (
                <DirectorySetting
                  key={field.key}
                  field={field}
                  value={values[field.key]}
                  writer={writer}
                  previewCustom={previewCustom}
                  managedPath={managedDirPath}
                />
              );
            case "select": {
              const line = lines.get(field.key);
              return (
                <SelectSetting
                  key={field.key}
                  field={field}
                  value={effective[field.key]}
                  writer={writer}
                  beside={line && (line.field ? textState(line.field) : null)}
                />
              );
            }
            case "toggle":
              return (
                <ToggleSetting
                  key={field.key}
                  field={field}
                  value={effective[field.key] === true}
                  writer={writer}
                />
              );
            default:
              return <TextSetting key={field.key} {...textState(field)} />;
          }
        })}
      </SettingsCard>
    </SettingsSection>
  );
}

type SelectConfigField = Extract<ProviderConfigField, { options: unknown }>;
type ToggleConfigField = Extract<ProviderConfigField, { type: "toggle" }>;
// The protocol declares text and secret as one shape.
type TextConfigField = Extract<ProviderConfigField, { type: "text" | "secret" }>;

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

/** Writes a picked value, keeping the reason on the row when the host refuses it. */
function useValueWrite(key: string, writer: ProviderSettingsWriter) {
  const [error, setError] = useState<string | null>(null);
  const write = useCallback(
    (value: SettingValue) => {
      setError(null);
      void writer.saveValue(key, value).catch((failure: unknown) => {
        setError(toErrorMessage(failure));
      });
    },
    [key, writer],
  );
  return { error, write };
}

interface TextSettingState {
  field: TextConfigField;
  value: unknown;
  secretStored: boolean;
  writer: ProviderSettingsWriter;
}

function SelectSetting({
  field,
  value,
  writer,
  beside,
}: {
  field: SelectConfigField;
  value: unknown;
  writer: ProviderSettingsWriter;
  /** The field on this select's line; `null` while the chosen option brings none. */
  beside?: TextSettingState | null;
}) {
  const { t } = useTranslation();
  const { error, write } = useValueWrite(field.key, writer);
  const [besideError, setBesideError] = useState<{ key: string; message: string } | null>(null);
  const reportBeside = useCallback((key: string, message: string | null) => {
    setBesideError(message === null ? null : { key, message });
  }, []);
  const attached = beside?.field;
  const attachedValue = beside?.value;
  const attachedStored = beside?.secretStored === true;
  const input = useMemo(
    () =>
      attached ? (
        <TextBeside
          key={attached.key}
          field={attached}
          value={attachedValue}
          secretStored={attachedStored}
          writer={writer}
          onError={reportBeside}
        />
      ) : null,
    [attached, attachedStored, attachedValue, reportBeside, writer],
  );
  const selected = typeof value === "string" ? value : undefined;
  const hint = field.options.find((option) => option.value === selected)?.description;
  const fieldError = besideError?.key === attached?.key ? besideError?.message : null;
  return (
    <SettingsSelect
      label={field.label}
      hint={beside?.field.description ?? hint ?? field.description}
      error={error ?? fieldError}
      value={selected}
      placeholder={t("settings.providers.instance.notSet")}
      options={field.options}
      onValueChange={write}
      beside={beside === undefined ? undefined : input}
    />
  );
}

function ToggleSetting({
  field,
  value,
  writer,
}: {
  field: ToggleConfigField;
  value: boolean;
  writer: ProviderSettingsWriter;
}) {
  const { error, write } = useValueWrite(field.key, writer);
  return (
    <SettingsSwitch
      label={field.label}
      hint={field.description}
      error={error}
      value={value}
      onValueChange={write}
    />
  );
}

function TextSetting(state: TextSettingState) {
  const text = useTextSetting(state);
  return <DraftTextRow hint={state.field.description} {...text} />;
}

function TextBeside({
  onError,
  ...state
}: TextSettingState & { onError: (key: string, message: string | null) => void }) {
  const text = useTextSetting(state);
  const { key } = state.field;
  const report = useCallback((message: string | null) => onError(key, message), [key, onError]);
  return <DraftTextControls {...text} onError={report} />;
}

/** How one text or secret field is read and saved, wherever it is drawn. */
function useTextSetting({ field, value, secretStored, writer }: TextSettingState): DraftTextProps {
  const { t } = useTranslation();
  const secret = field.type === "secret";
  const stored = useSecretStored(secretStored);
  const { record } = stored;
  const save = useCallback(
    async (next: string) => {
      if (!secret) {
        // An emptied field is unset, so the provider's own default applies again.
        await writer.saveValue(field.key, next === "" ? undefined : next);
        return;
      }
      await writer.saveSecret(field.key, next);
      record(true);
    },
    [field.key, record, secret, writer],
  );
  const clear = useMemo(
    () => ({
      enabled: stored.value,
      run: async () => {
        await writer.saveSecret(field.key, null);
        record(false);
      },
    }),
    [field.key, record, stored.value, writer],
  );
  const empty = field.placeholder ?? t("settings.providers.instance.notSet");
  if (!secret) {
    return {
      label: field.label,
      placeholder: empty,
      value: typeof value === "string" ? value : "",
      onSave: save,
    };
  }
  return {
    secret,
    label: field.label,
    // A stored secret never comes back, so dots stand in for it.
    placeholder: stored.value ? STORED_SECRET : empty,
    value: "",
    onSave: save,
    clear,
  };
}

const STORED_SECRET = "••••••••";

/**
 * Whether the host holds the secret. The host's answer to a write counts until its next snapshot,
 * which arrives later, says something new.
 */
function useSecretStored(reported: boolean) {
  const [answer, setAnswer] = useState<{ before: boolean; stored: boolean } | null>(null);
  if (answer && answer.before !== reported) setAnswer(null);
  const record = useCallback(
    (stored: boolean) => setAnswer({ before: reported, stored }),
    [reported],
  );
  return { value: answer?.before === reported ? answer.stored : reported, record };
}

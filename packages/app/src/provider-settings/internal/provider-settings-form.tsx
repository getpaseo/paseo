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
import { StatusBadge } from "@/components/ui/status-badge";
import { toErrorMessage } from "@/utils/error-messages";
import { NO_DIRECTORY_EDIT, readDirectory, type DirectoryEdit } from "./directory-edit";
import { DirectorySetting } from "./directory-setting";
import { DraftTextRow } from "./draft-text-row";
import {
  readSettingValues,
  type ProviderSettingsWriter,
  type SettingValue,
} from "./instance-settings";

/** The settings a provider declares, holding what the host's config last accepted. */
export function ProviderSettingsForm({
  settings,
  stored = {},
  writer,
}: {
  /** Its values trail the config, so the form reads `stored` instead. */
  settings: Omit<ProviderInstanceSettingsSnapshot, "values">;
  stored?: Record<string, unknown>;
  writer: ProviderSettingsWriter;
}) {
  const { t } = useTranslation();
  const [directoryEdits, setDirectoryEdits] = useState<Record<string, DirectoryEdit>>({});
  const editDirectory = useCallback(
    (key: string, change: (current: DirectoryEdit) => DirectoryEdit) =>
      setDirectoryEdits((current) => ({
        ...current,
        [key]: change(current[key] ?? NO_DIRECTORY_EDIT),
      })),
    [],
  );
  const { fields, secretStatus, managedDirPath } = settings;
  const values = readSettingValues(fields, stored);
  const effective = effectiveProviderSettings(fields, values);
  // The fields that depend on a directory show for the folder being picked, before it is saved.
  const preview = { ...values };
  for (const { type, key } of fields) {
    if (type !== "directory") continue;
    const edit = directoryEdits[key] ?? NO_DIRECTORY_EDIT;
    preview[key] = readDirectory(edit, { value: values[key], writer }).shown;
  }
  const shown = visibleProviderConfigFields(fields, preview);
  if (shown.length === 0) return null;
  return (
    <SettingsSection title={t("settings.providers.instance.settings")}>
      <SettingsCard testID="provider-settings-form">
        {shown.map((field) =>
          field.type === "directory" ? (
            <DirectorySetting
              key={field.key}
              field={field}
              value={values[field.key]}
              writer={writer}
              edit={directoryEdits[field.key] ?? NO_DIRECTORY_EDIT}
              onEdit={editDirectory}
              managedPath={managedDirPath}
            />
          ) : (
            <SettingField
              key={field.key}
              field={field}
              value={effective[field.key]}
              secretStored={secretStatus[field.key] === true}
              writer={writer}
            />
          ),
        )}
      </SettingsCard>
    </SettingsSection>
  );
}

type SelectConfigField = Extract<ProviderConfigField, { options: unknown }>;
type ToggleConfigField = Extract<ProviderConfigField, { type: "toggle" }>;
// The protocol declares text and secret as one shape.
type TextConfigField = Extract<ProviderConfigField, { type: "text" | "secret" }>;

function SettingField({
  field,
  value,
  secretStored,
  writer,
}: {
  field: Exclude<ProviderConfigField, { type: "directory" }>;
  value: unknown;
  secretStored: boolean;
  writer: ProviderSettingsWriter;
}) {
  switch (field.type) {
    case "select":
      return <SelectSetting field={field} value={value} writer={writer} />;
    case "toggle":
      return <ToggleSetting field={field} value={value === true} writer={writer} />;
    case "text":
      return <TextSetting field={field} value={value} writer={writer} />;
    case "secret":
      return <SecretSetting field={field} stored={secretStored} writer={writer} />;
  }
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

function SelectSetting({
  field,
  value,
  writer,
}: {
  field: SelectConfigField;
  value: unknown;
  writer: ProviderSettingsWriter;
}) {
  const { t } = useTranslation();
  const { error, write } = useValueWrite(field.key, writer);
  const selected = typeof value === "string" ? value : undefined;
  const hint = field.options.find((option) => option.value === selected)?.description;
  return (
    <SettingsSelect
      label={field.label}
      hint={hint ?? field.description}
      error={error}
      value={selected}
      placeholder={t("settings.providers.instance.notSet")}
      options={field.options}
      onValueChange={write}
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

function TextSetting({
  field,
  value,
  writer,
}: {
  field: TextConfigField;
  value: unknown;
  writer: ProviderSettingsWriter;
}) {
  const save = useCallback(
    // An emptied field is unset, so the provider's own default applies again.
    (next: string) => writer.saveValue(field.key, next === "" ? undefined : next),
    [field.key, writer],
  );
  return (
    <DraftTextRow
      label={field.label}
      hint={field.description}
      placeholder={field.placeholder}
      value={typeof value === "string" ? value : ""}
      onSave={save}
    />
  );
}

function SecretSetting({
  field,
  stored,
  writer,
}: {
  field: TextConfigField;
  stored: boolean;
  writer: ProviderSettingsWriter;
}) {
  const { t } = useTranslation();
  const save = useCallback(
    (next: string) => writer.saveSecret(field.key, next),
    [field.key, writer],
  );
  const clear = useMemo(
    () => ({ enabled: stored, run: () => writer.saveSecret(field.key, null) }),
    [field.key, stored, writer],
  );
  const status = useMemo(
    () => (
      <StatusBadge
        size="xs"
        variant={stored ? "success" : "muted"}
        label={
          stored
            ? t("settings.providers.instance.secretSaved")
            : t("settings.providers.instance.notSet")
        }
      />
    ),
    [stored, t],
  );
  return (
    <DraftTextRow
      secret
      label={field.label}
      labelAccessory={status}
      hint={field.description}
      placeholder={field.placeholder}
      value=""
      onSave={save}
      clear={clear}
    />
  );
}

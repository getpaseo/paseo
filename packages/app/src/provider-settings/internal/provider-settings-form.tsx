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
import { DraftTextRow } from "./draft-text-row";
import type { ProviderSettingsWriter, SettingValue } from "./instance-settings";

import { DirectorySetting, directoryView, type DirectoryEdit } from "./directory-setting";
// Keep pending writes in the same render that reads accepted daemon config.
export function useSettingsForm(
  writer: ProviderSettingsWriter,
  settings: Omit<ProviderInstanceSettingsSnapshot, "values">,
  stored: Record<string, unknown> = {},
) {
  const [session, setSession] = useState<{
    writer: ProviderSettingsWriter;
    key: number;
    edits: Record<string, DirectoryEdit>;
  }>({ writer, key: 0, edits: {} });
  if (session.writer !== writer) setSession({ writer, key: session.key + 1, edits: {} });
  const { fields } = settings;
  const values = Object.fromEntries(
    fields
      .filter((field) => field.type !== "secret" && Object.hasOwn(stored, field.key))
      .map(({ key }) => [key, stored[key]]),
  );
  const preview = { ...values };
  const directories = new Map<string, ReturnType<typeof directoryView>>();
  for (const field of fields) {
    if (field.type !== "directory") continue;
    const key = field.key;
    const view = directoryView(
      values[key],
      session.edits[key],
      (change) => {
        setSession((current) =>
          current.key !== session.key
            ? current
            : { ...current, edits: { ...current.edits, [key]: change(current.edits[key] ?? {}) } },
        );
      },
      writer,
      key,
    );
    directories.set(key, view);
    preview[key] = view.shown;
  }
  return {
    sessionKey: session.key,
    settings,
    writer,
    directories,
    shown: visibleProviderConfigFields(fields, preview),
    effective: effectiveProviderSettings(fields, values),
  };
}

export function ProviderSettingsForm({ form }: { form: ReturnType<typeof useSettingsForm> }) {
  const { t } = useTranslation();
  const { settings, writer, directories, shown, effective } = form;
  const { secretStatus } = settings;
  if (shown.length === 0) return null;
  return (
    <SettingsSection title={t("settings.providers.instance.settings")}>
      <SettingsCard key={form.sessionKey} testID="provider-settings-form">
        {shown.map((field) =>
          field.type === "directory" ? (
            <DirectorySetting
              key={field.key}
              field={field}
              view={directories.get(field.key)!}
              path={settings.managedDirPath}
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

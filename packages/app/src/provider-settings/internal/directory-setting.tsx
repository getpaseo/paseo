import { useState, useCallback } from "react";
import {
  DirectoryFieldValueSchema,
  type DirectoryFieldValue,
  type ProviderConfigField,
} from "@getpaseo/protocol/provider-config";
import { useTranslation } from "react-i18next";
import { DraftTextRow } from "./draft-text-row";
import { useOptionalToast } from "@/contexts/toast-api-context";
import { SettingsRow } from "@/components/settings";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { WrappedCode } from "./wrapped-code";
import { Button } from "@/components/ui/button";
import { copyToClipboard } from "@/utils/copy-to-clipboard";
import { toErrorMessage } from "@/utils/error-messages";
import type { ProviderSettingsWriter } from "./instance-settings";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";

type DirectoryMode = "default" | "managed" | "custom";
interface Edit {
  preview?: boolean;
  pending?: { target: DirectoryFieldValue | undefined };
  error?: string;
}

export function useDirectoryEdits(writer: ProviderSettingsWriter) {
  const [state, set] = useState<{
    writer: ProviderSettingsWriter;
    epoch: number;
    edits: Record<string, Edit>;
  }>({ writer, epoch: 0, edits: {} });
  if (state.writer !== writer) set({ writer, epoch: state.epoch + 1, edits: {} });
  function update(key: string, change: (edit: Edit) => Edit) {
    set((current) =>
      current.epoch !== state.epoch
        ? current
        : { ...current, edits: { ...current.edits, [key]: change(current.edits[key] ?? {}) } },
    );
  }
  async function write(key: string, target: DirectoryFieldValue | undefined) {
    const pending = { target };
    update(key, () => ({ pending }));
    try {
      await writer.saveValue(key, target);
      update(key, (edit) => (edit.pending === pending ? { preview: edit.preview } : edit));
    } catch (error) {
      const custom = target?.mode === "custom";
      update(key, (edit) =>
        edit.pending === pending
          ? { preview: custom || edit.preview, error: custom ? undefined : toErrorMessage(error) }
          : edit,
      );
      if (custom) throw error;
    }
  }
  return {
    epoch: state.epoch,
    edits: state.edits,
    write,
    choose(key: string, mode: DirectoryMode, saved: DirectoryMode) {
      if (mode === "custom") {
        update(key, (edit) => ({ ...edit, preview: true }));
        return;
      }
      if (!state.edits[key]?.pending && saved === mode) {
        update(key, () => ({}));
        return;
      }
      void write(key, mode === "managed" ? { mode } : undefined);
    },
  };
}
type Directories = ReturnType<typeof useDirectoryEdits>;
export function previewValues(values: Record<string, unknown>, directories: Directories) {
  const shown = { ...values };
  for (const [key, edit] of Object.entries(directories.edits)) {
    if (edit.preview) shown[key] = { mode: "custom" };
    else if (edit.pending) shown[key] = edit.pending.target;
  }
  return shown;
}
export function DirectorySetting({
  field,
  value,
  path,
  directories,
}: {
  field: Extract<ProviderConfigField, { type: "directory" }>;
  value: unknown;
  path?: string;
  directories: Directories;
}) {
  const { t } = useTranslation();
  const toast = useOptionalToast();
  const saved = DirectoryFieldValueSchema.safeParse(value).data;
  const edit = directories.edits[field.key];
  const current = edit?.pending ? edit.pending.target : saved;
  const mode = edit?.preview ? "custom" : (current?.mode ?? "default");
  const copy = useCallback(() => {
    if (path) void copyToClipboard(path).then(() => toast?.copied(field.label));
  }, [path, toast, field.label]);
  const choose = useCallback(
    (next: DirectoryMode) => directories.choose(field.key, next, saved?.mode ?? "default"),
    [directories, field.key, saved],
  );
  const save = useCallback(
    (next: string) => directories.write(field.key, { mode: "custom", path: next }),
    [directories, field.key],
  );
  const control = (
    <SegmentedControl<DirectoryMode>
      fill
      variant="track"
      options={[
        {
          value: "default",
          label: field.defaultLabel ?? t("settings.providers.instance.defaultMode"),
        },
        { value: "managed", label: t("settings.providers.instance.managedMode") },
        { value: "custom", label: t("settings.providers.instance.customMode") },
      ]}
      value={mode}
      onValueChange={choose}
    />
  );
  if (mode === "custom")
    return (
      <DraftTextRow
        error={edit?.error}
        label={field.label}
        hint={t("settings.providers.instance.customHint")}
        value={saved?.mode === "custom" ? saved.path : ""}
        placeholder={t("settings.providers.instance.folderPath")}
        required
        onSave={save}
      >
        {control}
      </DraftTextRow>
    );
  const hint =
    mode === "managed" ? t("settings.providers.instance.managedHint") : field.description;
  return (
    <SettingsRow label={field.label} hint={hint} error={edit?.error} controlLayout="stacked">
      {control}
      {mode === "managed" && path ? (
        <View style={styles.path}>
          <View style={styles.block}>
            <WrappedCode>{path}</WrappedCode>
          </View>
          <Button
            variant="outline"
            onPress={copy}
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
  path: {
    marginTop: theme.spacing[2],
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  block: { flex: 1, minWidth: 0 },
}));

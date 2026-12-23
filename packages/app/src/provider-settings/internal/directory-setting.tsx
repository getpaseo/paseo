import type { ProviderConfigField } from "@getpaseo/protocol/provider-config";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useToast } from "@/contexts/toast-api-context";
import { copyToClipboard } from "@/utils/copy-to-clipboard";
import {
  directoryCommands,
  readDirectory,
  type DirectoryEdit,
  type DirectoryMode,
} from "./directory-edit";
import { DraftTextEditor } from "./draft-text-row";
import type { ProviderSettingsWriter } from "./instance-settings";
import { WrappedCode } from "./wrapped-code";

export function DirectorySetting({
  field,
  value,
  writer,
  edit,
  onEdit,
  managedPath,
}: {
  field: Extract<ProviderConfigField, { type: "directory" }>;
  /** What the host's config last accepted. */
  value: unknown;
  writer: ProviderSettingsWriter;
  /** Held by the form: a conditional row can leave and return while its write is out. */
  edit: DirectoryEdit;
  onEdit: (key: string, change: (current: DirectoryEdit) => DirectoryEdit) => void;
  managedPath?: string;
}) {
  const { t } = useTranslation();
  const host = { value, writer };
  const { shown, draft, saving, error } = readDirectory(edit, host);
  const commands = directoryCommands({
    fieldKey: field.key,
    edit,
    host,
    update: (change) => onEdit(field.key, change),
  });
  const mode = shown?.mode ?? "default";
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
      onValueChange={commands.pick}
    />
  );
  if (mode === "custom") {
    return (
      <DraftTextEditor
        required
        label={field.label}
        hint={t("settings.providers.instance.customHint")}
        placeholder={t("settings.providers.instance.folderPath")}
        draft={draft}
        busy={saving ? "save" : null}
        error={error}
        onType={commands.type}
        onSave={commands.savePath}
      >
        {control}
      </DraftTextEditor>
    );
  }
  const hint =
    mode === "managed" ? t("settings.providers.instance.managedHint") : field.description;
  return (
    <SettingsRow label={field.label} hint={hint} error={error} controlLayout="stacked">
      {control}
      {mode === "managed" && managedPath ? (
        <ManagedPath label={field.label} path={managedPath} />
      ) : null}
    </SettingsRow>
  );
}

function ManagedPath({ label, path }: { label: string; path: string }) {
  const { t } = useTranslation();
  const toast = useToast();
  const copy = useCallback(() => {
    void copyToClipboard(path).then(() => toast.copied(label));
  }, [label, path, toast]);
  return (
    <View style={styles.path}>
      <View style={styles.block}>
        <WrappedCode>{path}</WrappedCode>
      </View>
      <Button
        variant="outline"
        onPress={copy}
        accessibilityLabel={t("settings.providers.instance.copyField", { label })}
      >
        {t("common.actions.copy")}
      </Button>
    </View>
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

import { useCallback } from "react";
import {
  DirectoryFieldValueSchema,
  type DirectoryFieldValue,
  type ProviderConfigField,
} from "@getpaseo/protocol/provider-config";
import { useTranslation } from "react-i18next";
import { openTextDraft, followHostValue, type TextDraft } from "./text-draft";
import { DraftTextEditor } from "./draft-text-row";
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
export interface DirectoryEdit {
  draft?: TextDraft;
  pending?: { target: DirectoryFieldValue | undefined };
  error?: string;
}
type Change = (edit: DirectoryEdit) => DirectoryEdit;

export function directoryView(
  value: unknown,
  edit: DirectoryEdit = {},
  update: (change: Change) => void,
  writer: ProviderSettingsWriter,
  key: string,
) {
  const saved = DirectoryFieldValueSchema.safeParse(value).data;
  const hostPath = saved?.mode === "custom" ? saved.path : "";
  const draft = edit.draft ?? openTextDraft(hostPath);
  if (draft.hostValue !== hostPath) {
    const next = followHostValue(draft, hostPath);
    update((current) => ({
      ...current,
      draft: next.edited || saved?.mode === "custom" || current.pending ? next : undefined,
    }));
  }
  const targetValue = edit.pending ? edit.pending.target : saved;
  const shown = edit.draft ? { mode: "custom" as const, path: draft.text.trim() } : targetValue;

  async function write(target: DirectoryFieldValue | undefined) {
    const pending = { target };
    const custom = target?.mode === "custom";
    update(() => ({ pending, draft: custom ? draft : undefined }));
    try {
      await writer.saveValue(key, target);
      update((current) => (current.pending === pending ? { draft: current.draft } : current));
    } catch (error) {
      update((current) =>
        current.pending === pending
          ? { draft: current.draft, error: custom ? undefined : toErrorMessage(error) }
          : current,
      );
      if (custom) throw error;
    }
  }
  return {
    shown,
    draft,
    error: edit.error,
    setDraft(change: (current: TextDraft) => TextDraft) {
      update((current) => ({ ...current, draft: change(current.draft ?? draft) }));
    },
    choose(mode: DirectoryMode) {
      if (mode === "custom") {
        update((current) => ({ ...current, draft: openTextDraft(hostPath) }));
        return;
      }
      if (!edit.pending && (saved?.mode ?? "default") === mode) {
        update(() => ({}));
        return;
      }
      void write(mode === "managed" ? { mode } : undefined);
    },
    save: (next: string) => write({ mode: "custom", path: next }),
  };
}

export function DirectorySetting({
  field,
  view,
  path,
}: {
  field: Extract<ProviderConfigField, { type: "directory" }>;
  view: ReturnType<typeof directoryView>;
  path?: string;
}) {
  const { t } = useTranslation();
  const toast = useOptionalToast();
  const mode = view.shown?.mode ?? "default";
  const copy = useCallback(() => {
    if (path) void copyToClipboard(path).then(() => toast?.copied(field.label));
  }, [path, toast, field.label]);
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
      onValueChange={view.choose}
    />
  );
  if (mode === "custom")
    return (
      <DraftTextEditor
        error={view.error}
        label={field.label}
        hint={t("settings.providers.instance.customHint")}
        value={view.draft.hostValue}
        draft={view.draft}
        setDraft={view.setDraft}
        placeholder={t("settings.providers.instance.folderPath")}
        required
        onSave={view.save}
      >
        {control}
      </DraftTextEditor>
    );
  const hint =
    mode === "managed" ? t("settings.providers.instance.managedHint") : field.description;
  return (
    <SettingsRow label={field.label} hint={hint} error={view.error} controlLayout="stacked">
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

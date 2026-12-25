import {
  DirectoryFieldValueSchema,
  type DirectoryFieldValue,
  type ProviderConfigField,
} from "@getpaseo/protocol/provider-config";
import { useCallback, useState, useRef, useLayoutEffect } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useToast } from "@/contexts/toast-api-context";
import { copyToClipboard } from "@/utils/copy-to-clipboard";
import { FormTextInput } from "@/components/ui/form-field";
import { toErrorMessage } from "@/utils/error-messages";
import { openTextDraft, resetTextDraft, typeText, followHostValue } from "./text-draft";
import type { ProviderSettingsWriter } from "./instance-settings";
import { ScrollableCodeSurface } from "@/components/ui/scrollable-code-surface";

type DirectoryMode = "default" | DirectoryFieldValue["mode"];

export function DirectorySetting({
  field,
  value,
  writer,
  previewCustom,
  managedPath,
}: {
  field: Extract<ProviderConfigField, { type: "directory" }>;
  /** The host's value, or a pick on its way there. */
  value: unknown;
  writer: ProviderSettingsWriter;
  previewCustom: (key: string, path: string | undefined) => void;
  managedPath?: string;
}) {
  const { t } = useTranslation();
  const saved = DirectoryFieldValueSchema.safeParse(value).data;
  const savedMode = saved?.mode ?? (value === undefined ? "default" : null);
  const savedPath = saved?.mode === "custom" ? saved.path : "";
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [customOpen, setCustomOpen] = useState(false);
  const [draft, setDraft] = useState(() => openTextDraft(savedPath));
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      previewCustom(field.key, undefined);
    };
  }, [field.key, previewCustom]);
  useLayoutEffect(() => {
    setDraft((current) =>
      current.hostValue === savedPath ? current : followHostValue(current, savedPath),
    );
  }, [savedPath]);
  const trimmed = draft.text.trim();
  useLayoutEffect(() => {
    if (savedMode === "custom" && trimmed === savedPath) setCustomOpen(false);
  }, [savedMode, savedPath, trimmed]);
  const mode = customOpen ? "custom" : savedMode;
  useLayoutEffect(() => {
    previewCustom(field.key, customOpen ? trimmed : undefined);
  }, [field.key, customOpen, trimmed, previewCustom]);
  const canSave = !saving && trimmed !== "" && (savedMode !== "custom" || trimmed !== savedPath);
  const pick = useCallback(
    (next: DirectoryMode) => {
      setError(null);
      if (next === "custom") {
        setCustomOpen(true);
        return;
      }
      setCustomOpen(false);
      setDraft((current) => resetTextDraft(current, savedPath));
      if (next === savedMode) return;
      // The control already shows the pick, so nothing waits here for the host.
      void writer
        .saveValue(field.key, next === "managed" ? { mode: "managed" } : undefined)
        .catch((failure: unknown) => setError(toErrorMessage(failure)));
    },
    [field.key, savedMode, savedPath, writer],
  );
  const control = (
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
  );
  const hint = {
    default: field.description,
    managed: t("settings.providers.instance.managedHint"),
    custom: t("settings.providers.instance.customHint"),
  }[mode ?? "default"];
  const typePath = useCallback(
    (text: string) => {
      setCustomOpen(savedMode !== "custom" || text !== savedPath);
      setDraft((current) => typeText(current, text));
    },
    [savedMode, savedPath],
  );
  /** A typed path is written on Save, and stays in its input if the host refuses it. */
  const savePath = useCallback(async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      await writer.saveValue(field.key, { mode: "custom", path: trimmed });
      if (!mounted.current) return;
      setCustomOpen(false);
      setDraft((current) => resetTextDraft(current, trimmed));
    } catch (failure) {
      if (mounted.current) setError(toErrorMessage(failure));
    } finally {
      if (mounted.current) setSaving(false);
    }
  }, [canSave, field.key, trimmed, writer]);
  return (
    <SettingsRow label={field.label} hint={hint} error={error} controlLayout="stacked">
      {control}
      {mode === "custom" ? (
        <View style={styles.path}>
          <View style={styles.block}>
            <FormTextInput
              initialValue={draft.text}
              resetKey={draft.revision}
              editable={!saving}
              accessibilityLabel={field.label}
              placeholder={t("settings.providers.instance.folderPath")}
              autoCapitalize="none"
              autoCorrect={false}
              onChangeText={typePath}
              onSubmitEditing={savePath}
            />
          </View>
          <Button
            variant="outline"
            accessibilityLabel={t("settings.providers.instance.saveField", { label: field.label })}
            disabled={!canSave}
            loading={saving}
            onPress={savePath}
          >
            {t("common.actions.save")}
          </Button>
        </View>
      ) : null}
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
        <ScrollableCodeSurface horizontal={false}>{path}</ScrollableCodeSurface>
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

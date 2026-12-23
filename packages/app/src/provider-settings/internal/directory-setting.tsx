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
import { openTextDraft, typeText, followHostValue } from "./text-draft";
import type { ProviderSettingsWriter } from "./instance-settings";
import { ScrollableCodeSurface } from "@/components/ui/scrollable-code-surface";
import { isWeb } from "@/constants/platform";

type DirectoryMode = "default" | DirectoryFieldValue["mode"];

export function DirectorySetting({
  field,
  value,
  writer,
  previewCustom,
  managedPath,
}: {
  field: Extract<ProviderConfigField, { type: "directory" }>;
  /** What the host's config last accepted. */
  value: unknown;
  writer: ProviderSettingsWriter;
  previewCustom: (key: string, path: string | undefined) => void;
  managedPath?: string;
}) {
  const { t } = useTranslation();
  const saved = DirectoryFieldValueSchema.safeParse(value).data;
  const savedMode = saved?.mode ?? "default";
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
    previewCustom(field.key, mode === "custom" && savedMode !== "custom" ? trimmed : undefined);
  }, [field.key, mode, savedMode, trimmed, previewCustom]);
  const canSave = !saving && trimmed !== "" && (savedMode !== "custom" || trimmed !== savedPath);
  const save = useCallback(
    async (next: DirectoryFieldValue | undefined) => {
      if (saving) return;
      setSaving(true);
      setError(null);
      try {
        await writer.saveValue(field.key, next);
        if (!mounted.current) return;
        setCustomOpen(false);
        const path = next?.mode === "custom" ? next.path : "";
        setDraft((current) => ({ ...openTextDraft(path), revision: current.revision + 1 }));
      } catch (failure) {
        if (mounted.current) setError(toErrorMessage(failure));
      } finally {
        if (mounted.current) setSaving(false);
      }
    },
    [saving, field.key, writer],
  );
  const pick = useCallback(
    (next: DirectoryMode) => {
      if (saving) return;
      setError(null);
      if (next === "custom") {
        setCustomOpen(true);
      } else if (next === savedMode) {
        setCustomOpen(false);
        setDraft(openTextDraft(savedPath));
      } else {
        void save(next === "managed" ? { mode: "managed" } : undefined);
      }
    },
    [saving, savedMode, savedPath, save],
  );
  const control = (
    <SegmentedControl<DirectoryMode>
      fill
      variant="track"
      options={[
        {
          disabled: saving,
          value: "default",
          label: field.defaultLabel ?? t("settings.providers.instance.defaultMode"),
        },
        { disabled: saving, value: "managed", label: t("settings.providers.instance.managedMode") },
        { disabled: saving, value: "custom", label: t("settings.providers.instance.customMode") },
      ]}
      value={mode}
      onValueChange={pick}
    />
  );
  const hint = {
    default: field.description,
    managed: t("settings.providers.instance.managedHint"),
    custom: t("settings.providers.instance.customHint"),
  }[mode];
  const typePath = useCallback(
    (text: string) => {
      setCustomOpen(savedMode !== "custom" || text !== savedPath);
      setDraft((current) => typeText(current, text));
    },
    [savedMode, savedPath],
  );
  const savePath = useCallback(() => {
    if (canSave) void save({ mode: "custom", path: trimmed });
  }, [canSave, save, trimmed]);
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
        <ScrollableCodeSurface horizontal={false} textStyle={styles.text}>
          {path}
        </ScrollableCodeSurface>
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
  text: {
    lineHeight: 18,
    ...(isWeb ? { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } : null),
  },
  path: {
    marginTop: theme.spacing[2],
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  block: { flex: 1, minWidth: 0 },
}));

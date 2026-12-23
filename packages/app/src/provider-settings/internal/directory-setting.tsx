import { useCallback } from "react";
import type { ProviderConfigField } from "@getpaseo/protocol/provider-config";
import { useTranslation } from "react-i18next";
import { FormTextInput } from "@/components/ui/form-field";
import { useToast } from "@/contexts/toast-api-context";
import type { DirectoryFieldView, DirectorySettingsModel } from "./directory-settings-model";
import { SettingsRow } from "@/components/settings";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { WrappedCode } from "./wrapped-code";
import { Button } from "@/components/ui/button";
import { copyToClipboard } from "@/utils/copy-to-clipboard";

import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
type DirectoryMode = "default" | "managed" | "custom";
export function DirectorySetting({
  field,
  model,
  view,
}: {
  field: Extract<ProviderConfigField, { type: "directory" }>;
  model: DirectorySettingsModel;
  view: DirectoryFieldView | undefined;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const path = view?.managedPath;
  const mode = view?.mode;
  const copy = useCallback(() => {
    if (path) void copyToClipboard(path).then(() => toast.copied(field.label));
  }, [path, toast, field.label]);
  const save = useCallback(() => {
    void model.saveCustomPath(field.key);
  }, [model, field.key]);
  const choose = useCallback(
    (next: DirectoryMode) => {
      if (next !== mode) void model.chooseMode(field.key, next);
    },
    [mode, model, field.key],
  );
  const type = useCallback(
    (text: string) => model.typeCustomPath(field.key, text),
    [model, field.key],
  );
  if (!view || !mode) return null;
  const { draft } = view;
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
      onValueChange={choose}
    />
  );
  const defaultHint = field.defaultLabel
    ? t("settings.providers.instance.uses", { label: field.defaultLabel })
    : t("settings.providers.instance.usesDefault");
  const hint = {
    default: defaultHint,
    custom: t("settings.providers.instance.customHint"),
    managed: t("settings.providers.instance.managedHint"),
  }[mode];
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
      {mode === "custom" ? (
        <View style={styles.path}>
          <View style={styles.block}>
            <FormTextInput
              initialValue={draft.text}
              resetKey={draft.revision}
              onChangeText={type}
              onSubmitEditing={save}
              placeholder={field.defaultLabel ?? t("settings.providers.instance.folderPath")}
              autoCapitalize="none"
              autoCorrect={false}
              accessibilityLabel={field.label}
            />
          </View>
          <Button
            variant="outline"
            onPress={save}
            disabled={!view.canSave}
            loading={view.saving}
            accessibilityLabel={t("settings.providers.instance.saveField", { label: field.label })}
          >
            {t("common.actions.save")}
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

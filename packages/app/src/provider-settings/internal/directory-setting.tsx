import type { ProviderConfigField } from "@getpaseo/protocol/provider-config";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { ScrollableCodeSurface } from "@/components/ui/scrollable-code-surface";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useToast } from "@/contexts/toast-api-context";
import { copyToClipboard } from "@/utils/copy-to-clipboard";
import type { DirectoryDraft } from "./settings-draft";

type DirectoryMode = DirectoryDraft["mode"];

export function DirectorySetting({
  field,
  value,
  onChange,
  disabled = false,
  resetKey,
  managedPath,
}: {
  field: Extract<ProviderConfigField, { type: "directory" }>;
  value: DirectoryDraft;
  onChange: (next: DirectoryDraft) => void;
  disabled?: boolean;
  resetKey: number;
  managedPath?: string;
}) {
  const { t } = useTranslation();
  const mode = value.mode;
  const pick = useCallback(
    (next: DirectoryMode) => {
      if (disabled) return;
      if (next === "custom") {
        if (value.mode === "custom") return;
        onChange({ mode: "custom", text: "" });
        return;
      }
      onChange({ mode: next });
    },
    [disabled, onChange, value.mode],
  );
  const typePath = useCallback(
    (text: string) => {
      onChange({ mode: "custom", text });
    },
    [onChange],
  );
  const control = (
    <SegmentedControl<DirectoryMode>
      fill
      variant="track"
      options={[
        { value: "default", label: t("settings.providers.instance.defaultMode"), disabled },
        { value: "managed", label: t("settings.providers.instance.managedMode"), disabled },
        { value: "custom", label: t("settings.providers.instance.customMode"), disabled },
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
  return (
    <SettingsRow label={field.label} hint={hint} controlLayout="stacked">
      {control}
      {value.mode === "custom" ? (
        <View style={styles.path}>
          <View style={styles.block}>
            <FormTextInput
              initialValue={value.text}
              resetKey={resetKey}
              editable={!disabled}
              accessibilityLabel={field.label}
              placeholder={t("settings.providers.instance.folderPath")}
              autoCapitalize="none"
              autoCorrect={false}
              onChangeText={typePath}
            />
          </View>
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

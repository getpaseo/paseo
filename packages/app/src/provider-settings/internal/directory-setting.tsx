import {
  DirectoryFieldValueSchema,
  type ProviderConfigField,
} from "@getpaseo/protocol/provider-config";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { toErrorMessage } from "@/utils/error-messages";
import { DraftTextRow } from "./draft-text-row";
import type { ProviderSettingsWriter } from "./instance-settings";
import { SettingsRow } from "@/components/settings";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { ScrollableCodeSurface } from "@/components/ui/scrollable-code-surface";
import { Button } from "@/components/ui/button";
import { copyToClipboard } from "@/utils/copy-to-clipboard";
import { isWeb } from "@/constants/platform";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
export type DirectoryMode = "default" | "managed" | "custom";
export function DirectorySetting({
  field,
  path,
  writer,
  value,
  pending,
  select,
}: {
  field: Extract<ProviderConfigField, { type: "directory" }>;
  path?: string;
  writer: ProviderSettingsWriter;
  value: unknown;
  pending?: DirectoryMode;
  select: (key: string, mode?: DirectoryMode) => void;
}) {
  const { t } = useTranslation();
  const stored = DirectoryFieldValueSchema.safeParse(value).data;
  const mode = pending ?? stored?.mode ?? "default";
  const [error, setError] = useState<string | null>(null);
  const choose = useCallback(
    (next: DirectoryMode) => {
      if (next === mode) return;
      setError(null);
      select(field.key, next);
      if (next !== "custom")
        void writer
          .saveValue(field.key, next === "managed" ? { mode: "managed" } : undefined)
          .catch((reason: unknown) => {
            select(field.key);
            setError(toErrorMessage(reason));
          });
    },
    [field.key, mode, select, writer],
  );
  const save = useCallback(
    (customPath: string) => writer.saveValue(field.key, { mode: "custom", path: customPath }),
    [writer, field.key],
  );
  const copy = useCallback(() => {
    if (path) void copyToClipboard(path);
  }, [path]);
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
  if (mode === "custom")
    return (
      <DraftTextRow
        label={field.label}
        externalError={error}
        hint={t("settings.providers.instance.customHint")}
        required
        value={stored?.mode === "custom" ? stored.path : ""}
        placeholder={field.defaultLabel ?? "/path/to/folder"}
        onSave={save}
      >
        <View style={styles.selector}>{control}</View>
      </DraftTextRow>
    );
  const defaultHint = field.defaultLabel
    ? t("settings.providers.instance.uses", { label: field.defaultLabel })
    : t("settings.providers.instance.usesDefault");
  const hint = mode === "managed" ? t("settings.providers.instance.managedHint") : defaultHint;
  return (
    <SettingsRow label={field.label} hint={hint} error={error} controlLayout="stacked">
      {control}
      {mode === "managed" && path ? (
        <View style={styles.path}>
          <View style={styles.block}>
            <ScrollableCodeSurface horizontal={false} textStyle={styles.text}>
              {path}
            </ScrollableCodeSurface>
          </View>
          <Button variant="outline" onPress={copy}>
            {t("common.actions.copy")}
          </Button>
        </View>
      ) : null}
    </SettingsRow>
  );
}
const styles = StyleSheet.create((theme) => ({
  selector: { marginBottom: theme.spacing[2] },
  path: {
    marginTop: theme.spacing[2],
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  block: { flex: 1, minWidth: 0 },
  text: {
    lineHeight: 18,
    ...(isWeb ? { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } : null),
  },
}));

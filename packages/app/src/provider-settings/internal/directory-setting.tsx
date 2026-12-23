import {
  DirectoryFieldValueSchema,
  type ProviderConfigField,
  type ProviderInstanceSettingsSnapshot,
  type DirectoryFieldValue,
} from "@getpaseo/protocol/provider-config";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { toErrorMessage } from "@/utils/error-messages";
import { DraftTextRow } from "./draft-text-row";
import type { ProviderSettingsWriter } from "./instance-settings";
import { SettingsRow } from "@/components/settings";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { WrappedCode } from "./wrapped-code";
import { Button } from "@/components/ui/button";
import { copyToClipboard } from "@/utils/copy-to-clipboard";

import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
type DirectoryMode = "default" | "managed" | "custom";
type Selection = { mode: DirectoryMode } | { error: string };

// Preview the selection until the host reports it. Custom can remain a local draft
// indefinitely. A failed write only owns the selection it started with.
export function useDirectorySettings(
  { fields, values }: ProviderInstanceSettingsSnapshot,
  writer: ProviderSettingsWriter,
) {
  const [selections, setSelections] = useState<ReadonlyMap<string, Selection>>(() => new Map());
  const select = useCallback(
    (key: string, mode: DirectoryMode) => {
      const selection = { mode };
      setSelections((current) => new Map(current).set(key, selection));
      if (mode === "custom") return;
      void writer
        .saveValue(key, mode === "managed" ? { mode: "managed" } : undefined)
        .catch((reason: unknown) => {
          const error = toErrorMessage(reason);
          setSelections((current) =>
            current.get(key) === selection ? new Map(current).set(key, { error }) : current,
          );
        });
    },
    [writer],
  );
  const preview = { ...values };
  const directories = new Map<string, DirectoryState>();
  for (const field of fields) {
    if (field.type !== "directory") continue;
    const key = field.key;
    const stored = DirectoryFieldValueSchema.safeParse(values[key]).data;
    const selection = selections.get(key);
    const savedMode = stored?.mode ?? "default";
    const mode = selection && "mode" in selection ? selection.mode : savedMode;
    if (selection && "mode" in selection && mode === savedMode) {
      setSelections((current) => {
        const next = new Map(current);
        next.delete(key);
        return next;
      });
    } else if (mode !== savedMode) {
      if (mode === "default") delete preview[key];
      else preview[key] = { mode };
    }
    directories.set(key, {
      stored,
      mode,
      error: selection && "error" in selection ? selection.error : null,
    });
  }
  return { preview, select, directories };
}

interface DirectoryState {
  stored?: DirectoryFieldValue;
  mode: DirectoryMode;
  error: string | null;
}
export function DirectorySetting({
  field,
  path,
  writer,
  state,
  select,
}: {
  field: Extract<ProviderConfigField, { type: "directory" }>;
  path?: string;
  writer: ProviderSettingsWriter;
  state: DirectoryState;
  select: (key: string, mode: DirectoryMode) => void;
}) {
  const { t } = useTranslation();
  const { stored, mode, error } = state;
  const choose = useCallback(
    (next: DirectoryMode) => {
      if (next !== mode) select(field.key, next);
    },
    [field.key, mode, select],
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
            <WrappedCode>{path}</WrappedCode>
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
}));

import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import {
  EXTERNAL_MCP_PERMISSION_PRESET_ORDER,
  type ExternalMcpPermissionPreset,
} from "@getpaseo/protocol/messages";
import { Field } from "@/components/ui/form-field";
import { Button } from "@/components/ui/button";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { useToast } from "@/contexts/toast-context";
import { CODE_SURFACE_DATASET } from "@/styles/code-surface";
import { copyToClipboard } from "@/utils/copy-to-clipboard";

export const DEFAULT_PRESET: ExternalMcpPermissionPreset = "read";

/** Read-only, Orchestrate, or Full, with a line on what the chosen one allows. */
export function PresetPicker({
  value,
  onChange,
  testID,
}: {
  value: ExternalMcpPermissionPreset;
  onChange(preset: ExternalMcpPermissionPreset): void;
  testID?: string;
}) {
  const { t } = useTranslation();
  const options = useMemo<SegmentedControlOption<ExternalMcpPermissionPreset>[]>(
    () =>
      EXTERNAL_MCP_PERMISSION_PRESET_ORDER.map((preset) => ({
        value: preset,
        label: t(`externalMcp.presets.${preset}`),
        testID: `${testID}-${preset}`,
      })),
    [t, testID],
  );
  return (
    <Field label={t("externalMcp.presets.label")} hint={t(`externalMcp.presets.${value}Hint`)}>
      <SegmentedControl
        options={options}
        value={value}
        onValueChange={onChange}
        fill
        testID={testID}
      />
    </Field>
  );
}

export function useCopy() {
  const { t } = useTranslation();
  const toast = useToast();
  return useCallback(
    (text: string) => {
      void copyToClipboard(text)
        .then(() => toast.copied())
        .catch(() => toast.error(t("common.errors.unableToCopy")));
    },
    [t, toast],
  );
}

/** A token, code, or config shown in full with a Copy button. */
export function CopyBlock({
  label,
  value,
  large = false,
  testID,
}: {
  label: string;
  value: string;
  large?: boolean;
  testID?: string;
}) {
  const { t } = useTranslation();
  const copy = useCopy();
  const onCopy = useCallback(() => copy(value), [copy, value]);
  const copyButton = useMemo(
    () => (
      <Button variant="outline" size="sm" onPress={onCopy} testID={testID && `${testID}-copy`}>
        {t("common.actions.copy")}
      </Button>
    ),
    [onCopy, t, testID],
  );
  return (
    <Field label={label} trailing={copyButton}>
      <View style={styles.block} dataSet={CODE_SURFACE_DATASET}>
        <Text selectable style={large ? styles.large : styles.mono} testID={testID}>
          {value}
        </Text>
      </View>
    </Field>
  );
}

/** Numbered steps from one translated string, one step per line. */
export function Steps({ text }: { text: string }) {
  const steps = text.split("\n").filter((line) => line.trim().length > 0);
  return (
    <View style={styles.steps}>
      {steps.map((step, index) => (
        <View key={step} style={styles.step}>
          <Text style={styles.stepNumber}>{index + 1}.</Text>
          <Text style={styles.stepText}>{step}</Text>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  block: {
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  },
  mono: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
  },
  large: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.xl,
    letterSpacing: 1,
    textAlign: "center",
  },
  steps: { gap: theme.spacing[2] },
  step: { flexDirection: "row", gap: theme.spacing[2] },
  stepNumber: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    minWidth: theme.spacing[4],
  },
  stepText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    flexShrink: 1,
  },
}));

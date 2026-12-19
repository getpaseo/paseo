import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { AgentProfile, BotLaunchField, BotQuickPrompt } from "@getpaseo/client";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { Pill } from "@/components/ui/pill";
import { SelectField, type SelectFieldOption } from "@/components/ui/select-field";
import { Switch } from "@/components/ui/switch";
import { openBotLaunchInputModel, type BotLaunchInputModel } from "./bot-launch-inputs";

function QuickPromptChip({
  prompt,
  disabled,
  onQuickPrompt,
}: {
  prompt: BotQuickPrompt;
  disabled?: boolean;
  onQuickPrompt: (prompt: string) => void;
}): ReactElement {
  const press = useCallback(() => onQuickPrompt(prompt.prompt), [onQuickPrompt, prompt.prompt]);
  return (
    <Pill
      label={prompt.label}
      disabled={disabled}
      onPress={press}
      testID={`bot-quick-prompt-${prompt.id}`}
    />
  );
}

export interface BotLaunchSubmission {
  text: string;
  missingRequired: readonly BotLaunchField[];
}

export function useBotLaunchSubmission(profile: AgentProfile | null | undefined) {
  const [model] = useState<BotLaunchInputModel>(() => openBotLaunchInputModel(profile));
  const state = useSyncExternalStore(model.subscribe, model.getState, model.getState);
  useEffect(() => {
    model.applyProfile(profile);
  }, [model, profile]);
  useEffect(() => () => model.close(), [model]);
  return {
    fields: profile?.launchFields ?? [],
    values: state.values,
    setValue: model.setValue,
    missingRequired: state.missingRequired,
    format: model.format,
  };
}

export function BotLaunchBar({
  profile,
  launch,
  disabled,
  onQuickPrompt,
}: {
  profile: AgentProfile | null | undefined;
  launch: ReturnType<typeof useBotLaunchSubmission>;
  disabled?: boolean;
  onQuickPrompt: (prompt: string) => void;
}): ReactElement | null {
  const { t } = useTranslation();
  const quickPrompts = profile?.quickPrompts ?? [];
  if (!profile || (launch.fields.length === 0 && quickPrompts.length === 0)) return null;
  return (
    <View style={styles.container} testID="bot-launch-bar">
      {quickPrompts.length > 0 ? (
        <View style={styles.prompts}>
          {quickPrompts.map((prompt) => (
            <QuickPromptChip
              key={prompt.id}
              prompt={prompt}
              disabled={disabled}
              onQuickPrompt={onQuickPrompt}
            />
          ))}
        </View>
      ) : null}
      {launch.fields.length > 0 ? (
        <View style={styles.fields}>
          {launch.fields.map((field) => (
            <LaunchField
              key={field.id}
              field={field}
              value={launch.values[field.id]}
              resetKey={`${profile.id}:${field.id}`}
              disabled={disabled}
              setValue={launch.setValue}
            />
          ))}
        </View>
      ) : null}
      {launch.missingRequired.length > 0 ? (
        <Text style={styles.error}>{t("botEnhancements.launch.required")}</Text>
      ) : null}
    </View>
  );
}

function LaunchField({
  field,
  value,
  resetKey,
  disabled,
  setValue,
}: {
  field: BotLaunchField;
  value: string | boolean | undefined;
  resetKey: string;
  disabled?: boolean;
  setValue: (id: string, value: string | boolean) => void;
}): ReactElement {
  const onChange = useCallback(
    (next: string | boolean) => setValue(field.id, next),
    [field.id, setValue],
  );
  const options = useMemo<SelectFieldOption<string>[]>(
    () =>
      (field.options ?? []).map((option) => ({
        id: option,
        value: option,
        label: option,
      })),
    [field.options],
  );
  const selected = String(value ?? "");
  const selectedDisplay = useMemo(() => (selected ? { label: selected } : null), [selected]);
  if (field.type === "toggle") {
    return (
      <View style={styles.toggleRow}>
        <Text style={styles.label}>{field.label}</Text>
        <Switch
          value={value === true}
          onValueChange={onChange}
          disabled={disabled}
          accessibilityLabel={field.label}
        />
      </View>
    );
  }
  if (field.type === "select") {
    return (
      <SelectField
        label={field.label}
        value={selected}
        selectedDisplay={selectedDisplay}
        options={options}
        onChange={onChange}
        placeholder={field.placeholder ?? field.label}
        emptyText={field.placeholder ?? field.label}
        disabled={disabled}
        field={false}
      />
    );
  }
  return (
    <Field label={field.label}>
      <FormTextInput
        initialValue={String(value ?? "")}
        resetKey={resetKey}
        onChangeText={onChange}
        placeholder={field.placeholder ?? field.label}
        editable={!disabled}
        accessibilityLabel={field.label}
      />
    </Field>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: { gap: theme.spacing[2], paddingBottom: theme.spacing[2] },
  prompts: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  fields: { gap: theme.spacing[2] },
  toggleRow: {
    minHeight: 32,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
  },
  label: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
}));

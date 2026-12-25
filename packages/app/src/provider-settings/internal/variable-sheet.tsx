import { useMutation } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { useSelectOnOpen } from "@/hooks/use-select-on-open";
import { toErrorMessage } from "@/utils/error-messages";
import {
  isVariableNameTaken,
  type EnvironmentChange,
  type EnvironmentVariables,
} from "./environment";

export interface VariableSheetState {
  visible: boolean;
  /** How many times the sheet has been opened. */
  opening: number;
  /** The variable being edited, or null to add one. */
  from: string | null;
}

interface VariableSheetProps {
  sheet: VariableSheetState;
  variables: EnvironmentVariables;
  write: (change: EnvironmentChange) => Promise<void>;
  onClose: () => void;
}

/** One variable's name and value, saved together. */
export function VariableSheet({ sheet, ...props }: VariableSheetProps) {
  // Each opening is a new form, so a dismissed edit never comes back, and a closed one stays
  // mounted to fade out.
  if (sheet.opening === 0) return null;
  return <VariableForm key={sheet.opening} visible={sheet.visible} from={sheet.from} {...props} />;
}

function VariableForm({
  visible,
  from,
  variables,
  write,
  onClose,
}: Omit<VariableSheetProps, "sheet"> & { visible: boolean; from: string | null }) {
  const { t } = useTranslation();
  // What the host held when the sheet opened.
  const [opened] = useState(() => ({
    name: from ?? "",
    value: from === null ? "" : (variables[from] ?? ""),
  }));
  const [name, setName] = useState(opened.name);
  const [value, setValue] = useState(opened.value);
  // Adding starts at the name; editing starts at the value, selected to be typed over.
  const adding = from === null;
  const focus = useSelectOnOpen(visible, adding ? opened.name : opened.value);
  // A name left alone is written as it was, even one config.json holds with spaces around it.
  const nextName = name === opened.name ? opened.name : name.trim();

  const save = useMutation({
    mutationFn: () => write({ from, to: { name: nextName, value } }),
    onSuccess: onClose,
  });
  const saving = save.isPending;
  // The write reaches the config before the sheet closes, when its own name would read as taken.
  const taken = !saving && !save.isSuccess && isVariableNameTaken(variables, nextName, from);
  const changed = adding || nextName !== opened.name || value !== opened.value;
  const canSave = nextName !== "" && !taken && changed && !saving;

  const { mutate } = save;
  const submit = useCallback(() => {
    if (canSave) mutate();
  }, [canSave, mutate]);
  const close = useCallback(() => {
    if (!saving) onClose();
  }, [onClose, saving]);

  const header = useMemo<SheetHeader>(
    () => ({
      title: adding
        ? t("settings.providers.instance.variables.add")
        : t("settings.providers.instance.variables.edit"),
    }),
    [adding, t],
  );
  const footer = useMemo(
    () => (
      <View style={styles.footer}>
        <Button style={styles.footerButton} variant="secondary" onPress={close} disabled={saving}>
          {t("common.actions.cancel")}
        </Button>
        <Button
          style={styles.footerButton}
          variant="default"
          onPress={submit}
          disabled={!canSave}
          loading={saving}
          testID="provider-variable-save"
        >
          {t("common.actions.save")}
        </Button>
      </View>
    ),
    [canSave, close, saving, submit, t],
  );

  let error: string | null = null;
  if (taken) error = t("settings.providers.instance.variables.nameTaken");
  else if (save.error) error = toErrorMessage(save.error);

  return (
    <AdaptiveModalSheet
      header={header}
      footer={footer}
      visible={visible}
      onClose={close}
      dismissible={!saving}
      testID="provider-variable-sheet"
    >
      <Field label={t("settings.providers.instance.name")} error={error}>
        <FormTextInput
          {...(adding ? focus : null)}
          accessibilityLabel={t("settings.providers.instance.name")}
          initialValue={opened.name}
          onChangeText={setName}
          onSubmitEditing={submit}
          editable={!saving}
          autoCapitalize="none"
          autoCorrect={false}
        />
      </Field>
      <Field label={t("settings.providers.instance.variables.value")}>
        <FormTextInput
          {...(adding ? null : focus)}
          accessibilityLabel={t("settings.providers.instance.variables.value")}
          initialValue={opened.value}
          onChangeText={setValue}
          onSubmitEditing={submit}
          editable={!saving}
          autoCapitalize="none"
          autoCorrect={false}
          // A value can be long, or several lines written by hand. Enter saves, as in the name.
          multiline
          submitBehavior="submit"
          blurOnSubmit
        />
      </Field>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  footer: {
    flex: 1,
    flexDirection: "row",
    gap: theme.spacing[3],
  },
  footerButton: {
    flex: 1,
  },
}));

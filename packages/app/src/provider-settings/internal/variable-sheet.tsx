import { useMutation } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { useSelectOnOpen } from "@/hooks/use-select-on-open";
import { toErrorMessage } from "@/utils/error-messages";
import {
  openVariableDraft,
  readVariableDraft,
  type EnvironmentChange,
  type EnvironmentVariables,
} from "./environment";
import { FormFooter } from "./form-footer";

interface VariableSheetProps {
  visible: boolean;
  /** How many times the sheet has been opened. */
  opening: number;
  /** The variable being edited, or null to add one. */
  from: string | null;
  variables: EnvironmentVariables;
  write: (change: EnvironmentChange) => Promise<void>;
  onClose: () => void;
}

/** One variable's name and value, saved together. */
export function VariableSheet(props: VariableSheetProps) {
  if (props.opening === 0) return null;
  return <VariableForm key={props.opening} {...props} />;
}

function VariableForm({
  visible,
  from,
  variables,
  write,
  onClose,
}: Omit<VariableSheetProps, "opening">) {
  const { t } = useTranslation();
  // What the host held when the sheet opened.
  const [opened] = useState(() => openVariableDraft(variables, from));
  const [name, setName] = useState(opened.name);
  const [value, setValue] = useState(opened.value);
  // Adding starts at the name; editing starts at the value, selected to be typed over.
  const adding = from === null;
  const focus = useSelectOnOpen(visible, adding ? opened.name : opened.value);

  const save = useMutation({ mutationFn: write, onSuccess: onClose });
  const saving = save.isPending;
  const { change, nameError } = readVariableDraft({
    variables,
    from,
    opened,
    draft: { name, value },
    submitted: saving || save.isSuccess,
  });
  const canSave = change !== null && !saving;

  const { mutate } = save;
  const submit = useCallback(() => {
    if (change && !saving) mutate(change);
  }, [change, mutate, saving]);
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
      <FormFooter
        submitLabel={t("common.actions.save")}
        onCancel={close}
        onSubmit={submit}
        canSubmit={canSave}
        submitting={saving}
        cancelDisabled={saving}
        submitTestID="provider-variable-save"
      />
    ),
    [canSave, close, saving, submit, t],
  );

  const refusals = {
    taken: t("settings.providers.instance.variables.nameTaken"),
    equals: t("settings.providers.instance.variables.nameHasEquals"),
  };
  let error: string | null = null;
  if (nameError) error = refusals[nameError];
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

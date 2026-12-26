import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { useSelectOnOpen } from "@/hooks/use-select-on-open";
import {
  openVariableDraft,
  readVariableDraft,
  type EnvironmentChange,
  type EnvironmentVariables,
} from "./environment";
import { ProviderEditSheet, useProviderEdit } from "./provider-edit-sheet";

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
  const edit = useProviderEdit({
    open: () => openVariableDraft(variables, from),
    write,
    onClose,
  });
  const { opened, draft, type, save } = edit;
  // Adding starts at the name; editing starts at the value, selected to be typed over.
  const adding = from === null;
  const focus = useSelectOnOpen(visible, adding ? opened.name : opened.value);

  const { change, nameError } = readVariableDraft({
    variables,
    from,
    opened,
    draft,
    submitted: edit.saving || edit.saved,
  });
  const changeName = useCallback((name: string) => type({ name }), [type]);
  const changeValue = useCallback((value: string) => type({ value }), [type]);
  const submit = useCallback(() => {
    if (change) save(change);
  }, [change, save]);

  const refusals = {
    taken: t("settings.providers.instance.variables.nameTaken"),
    equals: t("settings.providers.instance.variables.nameHasEquals"),
  };

  return (
    <ProviderEditSheet
      edit={edit}
      title={
        adding
          ? t("settings.providers.instance.variables.add")
          : t("settings.providers.instance.variables.edit")
      }
      testID="provider-variable"
      visible={visible}
      canSave={change !== null}
      onSave={submit}
    >
      <Field
        label={t("settings.providers.instance.name")}
        error={nameError ? refusals[nameError] : edit.error}
      >
        <FormTextInput
          {...(adding ? focus : null)}
          accessibilityLabel={t("settings.providers.instance.name")}
          initialValue={opened.name}
          onChangeText={changeName}
          onSubmitEditing={submit}
          editable={!edit.saving}
          autoCapitalize="none"
          autoCorrect={false}
        />
      </Field>
      <Field label={t("settings.providers.instance.variables.value")}>
        <FormTextInput
          {...(adding ? null : focus)}
          accessibilityLabel={t("settings.providers.instance.variables.value")}
          initialValue={opened.value}
          onChangeText={changeValue}
          onSubmitEditing={submit}
          editable={!edit.saving}
          autoCapitalize="none"
          autoCorrect={false}
          // A value can be long, or several lines written by hand. Enter saves, as in the name.
          multiline
          submitBehavior="submit"
          blurOnSubmit
        />
      </Field>
    </ProviderEditSheet>
  );
}

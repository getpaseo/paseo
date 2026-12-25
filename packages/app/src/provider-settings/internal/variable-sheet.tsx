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
import { FormPerOpening, type SheetOpening } from "./sheet-opening";

interface VariableSheetProps {
  /** Its subject is the variable being edited, or null to add one. */
  sheet: SheetOpening<string | null>;
  variables: EnvironmentVariables;
  write: (change: EnvironmentChange) => Promise<void>;
  onClose: () => void;
}

/** One variable's name and value, saved together. */
export function VariableSheet({ sheet, ...props }: VariableSheetProps) {
  return (
    <FormPerOpening opening={sheet.opening}>
      <VariableForm visible={sheet.visible} from={sheet.subject} {...props} />
    </FormPerOpening>
  );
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
  const [opened] = useState(() => openVariableDraft(variables, from));
  const [name, setName] = useState(opened.name);
  const [value, setValue] = useState(opened.value);
  // Adding starts at the name; editing starts at the value, selected to be typed over.
  const adding = from === null;
  const focus = useSelectOnOpen(visible, adding ? opened.name : opened.value);

  const save = useMutation({ mutationFn: write, onSuccess: onClose });
  const saving = save.isPending;
  const { change, nameTaken } = readVariableDraft({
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

  let error: string | null = null;
  if (nameTaken) error = t("settings.providers.instance.variables.nameTaken");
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

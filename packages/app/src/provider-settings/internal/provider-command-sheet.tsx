import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useSelectOnOpen } from "@/hooks/use-select-on-open";
import { formatCommandLine, submitCommand, typeCommand } from "./command-line";
import { readCustomCommand } from "./custom-command";
import { useProviderCommandWriter } from "./provider-config";
import { ProviderEditSheet, useProviderEdit } from "./provider-edit-sheet";

interface ProviderCommandSheetProps {
  serverId: string;
  providerId: string;
  visible: boolean;
  /** How many times the sheet has been opened. */
  opening: number;
  onClose: () => void;
}

/** The launch command of a custom command provider. It can be replaced, never cleared. */
export function ProviderCommandSheet({
  serverId,
  providerId,
  visible,
  opening,
  onClose,
}: ProviderCommandSheetProps) {
  const { config } = useDaemonConfig(serverId);
  const command = readCustomCommand(providerId, config?.providers);
  if (opening === 0 || !command) return null;
  return (
    <CommandForm
      key={opening}
      serverId={serverId}
      providerId={providerId}
      savedCommand={command}
      visible={visible}
      onClose={onClose}
    />
  );
}

function CommandForm({
  serverId,
  providerId,
  savedCommand,
  visible,
  onClose,
}: {
  serverId: string;
  providerId: string;
  savedCommand: string[];
  visible: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const edit = useProviderEdit({
    open: () => typeCommand(formatCommandLine(savedCommand)),
    write: useProviderCommandWriter(serverId, providerId),
    onClose,
  });
  const { opened, draft, type, save } = edit;
  const select = useSelectOnOpen(visible, opened.text);
  const typed = draft.text.trim();
  const canSave = typed !== "" && typed !== opened.text;

  const change = useCallback((text: string) => type(typeCommand(text)), [type]);
  const submit = useCallback(() => {
    if (!canSave) return;
    const { field, argv } = submitCommand(draft);
    if (argv) save(argv);
    else type(field);
  }, [canSave, draft, save, type]);
  const label = t("settings.providers.instance.launchCommand");

  return (
    <ProviderEditSheet
      edit={edit}
      title={t("settings.providers.actions.editCommand")}
      testID="provider-command"
      visible={visible}
      canSave={canSave}
      onSave={submit}
    >
      {/* The error takes the hint's line, so nothing moves when it shows. */}
      <Field
        label={label}
        hint={t("settings.providers.customCommand.commandHint")}
        error={
          draft.problem
            ? t(`settings.providers.customCommand.problems.${draft.problem}`)
            : edit.error
        }
      >
        <FormTextInput
          {...select}
          accessibilityLabel={label}
          initialValue={opened.text}
          onChangeText={change}
          onSubmitEditing={submit}
          editable={!edit.saving}
          autoCapitalize="none"
          autoCorrect={false}
          // A command can be longer than one line. Enter saves.
          multiline
          submitBehavior="submit"
          blurOnSubmit
        />
      </Field>
    </ProviderEditSheet>
  );
}

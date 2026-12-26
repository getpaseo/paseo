import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { askProviderInstallationAgain } from "@/data/provider-installation";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useSelectOnOpen } from "@/hooks/use-select-on-open";
import { formatCommandLine, readLaunchCommand, type LaunchCommandProblem } from "./command-line";
import { readCustomCommand } from "./custom-command";
import { useProviderPatch } from "./provider-config";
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
  const queryClient = useQueryClient();
  const patch = useProviderPatch(serverId, providerId);
  const write = useCallback(
    async (command: string[]) => {
      await patch({ command });
      // Another program may run now, and no published setting shows it.
      askProviderInstallationAgain(queryClient, serverId, providerId);
    },
    [patch, providerId, queryClient, serverId],
  );
  const edit = useProviderEdit({
    open: () => ({ command: formatCommandLine(savedCommand) }),
    write,
    onClose,
  });
  const { opened, draft, type, save } = edit;
  const select = useSelectOnOpen(visible, opened.command);
  // Why the command was refused, once the user has tried to save it.
  const [problem, setProblem] = useState<LaunchCommandProblem | null>(null);
  const typed = draft.command.trim();
  const canSave = typed !== "" && typed !== opened.command;

  const change = useCallback(
    (command: string) => {
      setProblem(null);
      type({ command });
    },
    [type],
  );
  const submit = useCallback(() => {
    if (!canSave) return;
    // The same reading Add provider gives a command.
    const launch = readLaunchCommand(draft.command);
    if (launch.status === "invalid") setProblem(launch.problem);
    if (launch.status === "ready") save(launch.argv);
  }, [canSave, draft.command, save]);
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
        error={problem ? t(`settings.providers.customCommand.problems.${problem}`) : edit.error}
      >
        <FormTextInput
          {...select}
          accessibilityLabel={label}
          initialValue={opened.command}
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

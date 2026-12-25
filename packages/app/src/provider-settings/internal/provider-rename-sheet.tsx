import { useMutation } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useSelectOnOpen } from "@/hooks/use-select-on-open";
import { toErrorMessage } from "@/utils/error-messages";
import { FormFooter } from "./form-footer";
import type { ProviderEntry } from "./provider-config";
import { FormPerOpening } from "./sheet-opening";

interface ProviderRenameSheetProps {
  serverId: string;
  entry: ProviderEntry;
  visible: boolean;
  /** How many times the sheet has been opened. */
  opening: number;
  onClose: () => void;
}

/**
 * A duplicate's name and its description for agents, edited together and saved once. Renaming
 * keeps its models and its running agents.
 */
export function ProviderRenameSheet({
  serverId,
  entry,
  visible,
  opening,
  onClose,
}: ProviderRenameSheetProps) {
  const { config } = useDaemonConfig(serverId);
  // The fields start from what the host holds.
  if (!config) return null;
  return (
    <FormPerOpening opening={opening}>
      <RenameForm
        serverId={serverId}
        providerId={entry.provider}
        savedName={entry.label ?? entry.provider}
        savedDescription={config.providers?.[entry.provider]?.description ?? ""}
        visible={visible}
        onClose={onClose}
      />
    </FormPerOpening>
  );
}

function RenameForm({
  serverId,
  providerId,
  savedName,
  savedDescription,
  visible,
  onClose,
}: {
  serverId: string;
  providerId: string;
  savedName: string;
  savedDescription: string;
  visible: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { patchConfig } = useDaemonConfig(serverId);
  // What the host held when the sheet opened. Only what the user changed from it is written.
  const [opened] = useState(() => ({ name: savedName, description: savedDescription }));
  const [name, setName] = useState(opened.name);
  const [description, setDescription] = useState(opened.description);
  const selectName = useSelectOnOpen(visible, opened.name);
  const nextName = name.trim();
  const nextDescription = description.trim();
  const renamed = nextName !== opened.name;
  const described = nextDescription !== opened.description;

  const save = useMutation({
    mutationFn: async () => {
      const saved = await patchConfig({
        providers: {
          [providerId]: {
            ...(renamed ? { label: nextName } : {}),
            ...(described ? { description: nextDescription } : {}),
          },
        },
      });
      // Nothing was written without a connection to the host.
      if (!saved) throw new Error(t("workspace.terminal.hostDisconnected"));
    },
    onSuccess: onClose,
  });
  const saving = save.isPending;
  const canSave = nextName !== "" && (renamed || described) && !saving;

  const { mutate } = save;
  const submit = useCallback(() => {
    if (canSave) mutate();
  }, [canSave, mutate]);
  const close = useCallback(() => {
    if (!saving) onClose();
  }, [onClose, saving]);

  const header = useMemo<SheetHeader>(
    () => ({ title: t("settings.providers.instance.renameProvider") }),
    [t],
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
        cancelTestID="provider-rename-cancel"
        submitTestID="provider-rename-save"
      />
    ),
    [canSave, close, saving, submit, t],
  );

  return (
    <AdaptiveModalSheet
      header={header}
      footer={footer}
      visible={visible}
      onClose={close}
      dismissible={!saving}
      testID="provider-rename-sheet"
    >
      <Field
        label={t("settings.providers.instance.name")}
        error={save.error ? toErrorMessage(save.error) : null}
      >
        <FormTextInput
          {...selectName}
          accessibilityLabel={t("settings.providers.instance.name")}
          initialValue={opened.name}
          onChangeText={setName}
          onSubmitEditing={submit}
          editable={!saving}
          autoCapitalize="none"
          autoCorrect={false}
        />
      </Field>
      <Field label={t("settings.providers.instance.description")}>
        <FormTextInput
          accessibilityLabel={t("settings.providers.instance.description")}
          initialValue={opened.description}
          placeholder={t("settings.providers.instance.optional")}
          onChangeText={setDescription}
          onSubmitEditing={submit}
          editable={!saving}
        />
      </Field>
    </AdaptiveModalSheet>
  );
}

import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useSelectOnOpen } from "@/hooks/use-select-on-open";
import { useProviderNaming, type ProviderEntry } from "./provider-config";
import { ProviderEditSheet, useProviderEdit } from "./provider-edit-sheet";

interface ProviderRenameSheetProps {
  serverId: string;
  entry: ProviderEntry;
  visible: boolean;
  /** How many times the sheet has been opened. */
  opening: number;
  onClose: () => void;
}

/**
 * A provider's name and its description for agents, edited together and saved once. Renaming keeps
 * its models and its running agents.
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
  if (!config || opening === 0) return null;
  return (
    <RenameForm
      key={opening}
      serverId={serverId}
      providerId={entry.provider}
      savedName={entry.label ?? entry.provider}
      savedDescription={config.providers?.[entry.provider]?.description ?? ""}
      visible={visible}
      onClose={onClose}
    />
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
  const edit = useProviderEdit({
    open: () => ({ name: savedName, description: savedDescription }),
    write: useProviderNaming(serverId, providerId),
    onClose,
  });
  // Only what the user changed from what the host held is written.
  const { opened, draft, type, save } = edit;
  const selectName = useSelectOnOpen(visible, opened.name);
  const nextName = draft.name.trim();
  const nextDescription = draft.description.trim();
  const renamed = nextName !== opened.name;
  const described = nextDescription !== opened.description;
  const canSave = nextName !== "" && (renamed || described);

  const changeName = useCallback((name: string) => type({ name }), [type]);
  const changeDescription = useCallback((description: string) => type({ description }), [type]);
  const submit = useCallback(() => {
    if (!canSave) return;
    save({
      ...(renamed ? { label: nextName } : {}),
      ...(described ? { description: nextDescription } : {}),
    });
  }, [canSave, described, nextDescription, nextName, renamed, save]);

  return (
    <ProviderEditSheet
      edit={edit}
      title={t("settings.providers.instance.renameProvider")}
      testID="provider-rename"
      visible={visible}
      canSave={canSave}
      onSave={submit}
    >
      <Field label={t("settings.providers.instance.name")} error={edit.error}>
        <FormTextInput
          {...selectName}
          accessibilityLabel={t("settings.providers.instance.name")}
          initialValue={opened.name}
          onChangeText={changeName}
          onSubmitEditing={submit}
          editable={!edit.saving}
          autoCapitalize="none"
          autoCorrect={false}
        />
      </Field>
      <Field label={t("settings.providers.instance.description")}>
        <FormTextInput
          accessibilityLabel={t("settings.providers.instance.description")}
          initialValue={opened.description}
          placeholder={t("settings.providers.instance.optional")}
          onChangeText={changeDescription}
          onSubmitEditing={submit}
          editable={!edit.saving}
        />
      </Field>
    </ProviderEditSheet>
  );
}

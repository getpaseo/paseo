import { useMutation } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { isWeb } from "@/constants/platform";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { toErrorMessage } from "@/utils/error-messages";
import type { ProviderEntry } from "./provider-config";

interface ProviderRenameSheetProps {
  serverId: string;
  entry: ProviderEntry;
  visible: boolean;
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
  onClose,
}: ProviderRenameSheetProps) {
  const { config } = useDaemonConfig(serverId);
  // Each opening is a new form, so a dismissed edit never comes back. A closed one stays mounted
  // to fade out.
  const [session, setSession] = useState({ visible: false, opening: 0 });
  if (session.visible !== visible) {
    setSession({ visible, opening: session.opening + (visible ? 1 : 0) });
  }
  // The fields start from what the host holds, so there is nothing to edit until it has loaded.
  if (session.opening === 0 || !config) return null;
  return (
    <RenameForm
      key={session.opening}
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
  const { patchConfig } = useDaemonConfig(serverId);
  // What the host held when the sheet opened. Only what the user changed from it is written.
  const [opened] = useState(() => ({ name: savedName, description: savedDescription }));
  const [name, setName] = useState(opened.name);
  const [description, setDescription] = useState(opened.description);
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
      <View style={styles.footer}>
        <Button
          style={styles.footerButton}
          variant="secondary"
          onPress={close}
          disabled={saving}
          testID="provider-rename-cancel"
        >
          {t("common.actions.cancel")}
        </Button>
        <Button
          style={styles.footerButton}
          variant="default"
          onPress={submit}
          disabled={!canSave}
          loading={saving}
          testID="provider-rename-save"
        >
          {t("common.actions.save")}
        </Button>
      </View>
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
          accessibilityLabel={t("settings.providers.instance.name")}
          initialValue={opened.name}
          onChangeText={setName}
          onSubmitEditing={submit}
          editable={!saving}
          autoFocus={isWeb}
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

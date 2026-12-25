import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import Pencil from "lucide-react-native/icons/pencil";
import Trash2 from "lucide-react-native/icons/trash";
import { withUnistyles } from "react-native-unistyles";
import {
  SettingsAddRow,
  SettingsRow,
  SettingsRowChildren,
  SettingsRowMenu,
} from "@/components/settings";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { confirmDialog } from "@/utils/confirm-dialog";
import { toErrorMessage } from "@/utils/error-messages";
import { createEnvironmentWriter, type EnvironmentVariables } from "./environment";
import { VariableSheet, type VariableSheetState } from "./variable-sheet";

/** The variables an agent on this provider starts with, by name and value. */
export function EnvironmentVariableRows({
  serverId,
  provider,
  variables,
}: {
  serverId: string;
  provider: string;
  variables: EnvironmentVariables;
}) {
  const { t } = useTranslation();
  const write = useEnvironmentWriter(serverId, provider);
  const [sheet, setSheet] = useState<VariableSheetState>({
    visible: false,
    opening: 0,
    from: null,
  });
  const open = useCallback(
    (from: string | null) =>
      setSheet(({ opening }) => ({ visible: true, opening: opening + 1, from })),
    [],
  );
  const add = useCallback(() => open(null), [open]);
  const close = useCallback(() => setSheet((shown) => ({ ...shown, visible: false })), []);

  return (
    <View>
      <SettingsRow label={t("settings.providers.instance.environment")} />
      <SettingsRowChildren>
        {Object.entries(variables).map(([name, value]) => (
          <VariableRow key={name} name={name} value={value} write={write} onEdit={open} />
        ))}
        <SettingsAddRow
          key="add"
          label={t("settings.providers.instance.variables.add")}
          onPress={add}
          testID="provider-variable-add"
        />
      </SettingsRowChildren>
      <VariableSheet sheet={sheet} variables={variables} write={write} onClose={close} />
    </View>
  );
}

function useEnvironmentWriter(serverId: string, providerId: string) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const client = useHostRuntimeClient(serverId);
  return useMemo(
    () =>
      createEnvironmentWriter({
        serverId,
        providerId,
        queryClient,
        client,
        unavailableMessage: t("workspace.terminal.hostDisconnected"),
      }),
    [client, providerId, queryClient, serverId, t],
  );
}

function VariableRow({
  name,
  value,
  write,
  onEdit,
}: {
  name: string;
  value: string;
  write: ReturnType<typeof createEnvironmentWriter>;
  onEdit: (name: string) => void;
}) {
  const { t } = useTranslation();
  const remove = useMutation({ mutationFn: () => write({ from: name, to: null }) });
  const { mutate } = remove;
  const edit = useCallback(() => onEdit(name), [name, onEdit]);
  const confirmRemove = useCallback(async () => {
    const confirmed = await confirmDialog({
      title: t("settings.providers.remove.confirmTitle", { name }),
      message: t("settings.providers.instance.variables.removeMessage"),
      confirmLabel: t("settings.providers.remove.confirm"),
      destructive: true,
    });
    if (confirmed) mutate();
  }, [mutate, name, t]);

  return (
    <SettingsRow
      label={name}
      hint={value || t("settings.providers.instance.variables.empty")}
      error={remove.error ? toErrorMessage(remove.error) : undefined}
      testID={`provider-variable-row-${name}`}
    >
      <SettingsRowMenu
        label={t("settings.providers.actions.menu", { name })}
        disabled={remove.isPending}
      >
        <DropdownMenuItem leading={editIcon} onSelect={edit}>
          {t("settings.providers.instance.variables.editItem")}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem leading={removeIcon} destructive onSelect={confirmRemove}>
          {t("settings.providers.remove.confirm")}
        </DropdownMenuItem>
      </SettingsRowMenu>
    </SettingsRow>
  );
}

const destructiveIconColorMapping = (theme: Theme) => ({ color: theme.colors.destructive });
const ThemedPencil = withUnistyles(Pencil);
const ThemedTrash2 = withUnistyles(Trash2);
const editIcon = <ThemedPencil size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />;
const removeIcon = <ThemedTrash2 size={ICON_SIZE.sm} uniProps={destructiveIconColorMapping} />;

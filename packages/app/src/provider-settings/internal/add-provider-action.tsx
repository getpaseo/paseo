import Plus from "lucide-react-native/icons/plus";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import type { SettingsListAction } from "@/components/settings/list-and-item";
import { foregroundIconColorMapping } from "@/components/ui/icon-color";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { ICON_SIZE } from "@/styles/theme";

const ThemedPlus = withUnistyles(Plus);
const plusIcon = <ThemedPlus size={ICON_SIZE.sm} uniProps={foregroundIconColorMapping} />;

/** Whether the Add provider sheet is open. ProviderList draws the sheet; every button opens it. */
export interface AddProvider {
  opened: boolean;
  open: () => void;
  close: () => void;
}

/** Held by the screen that shows the list, so its buttons share one sheet and what runs in it. */
export function useAddProvider(): AddProvider {
  const [opened, setOpened] = useState(false);
  const open = useCallback(() => setOpened(true), []);
  const close = useCallback(() => setOpened(false), []);
  return useMemo(() => ({ opened, open, close }), [opened, open, close]);
}

/** A provider can only be added while the host is there to write it. */
export function useCanAddProvider(serverId: string): boolean {
  return useHostRuntimeIsConnected(serverId) && serverId.length > 0;
}

/** Add provider as the action of the Settings providers list. */
export function useAddProviderAction(
  serverId: string,
  addProvider: AddProvider,
): SettingsListAction | undefined {
  const { t } = useTranslation();
  const canAdd = useCanAddProvider(serverId);
  const { open } = addProvider;
  const label = t("settings.providers.addProvider");
  return useMemo(
    () =>
      canAdd ? { label, icon: plusIcon, onPress: open, testID: "provider-list-add" } : undefined,
    [canAdd, label, open],
  );
}

import { isIOS } from "@/constants/platform";
import Plus from "lucide-react-native/icons/plus";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
  SettingsListAndItem,
  type SettingsListAndItemProps,
} from "@/components/settings/list-and-item";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSheetOpening } from "./sheet-opening";

/** Whether the Add provider sheet is open. ProviderList draws the sheet; every button opens it. */
export interface AddProvider {
  opened: boolean;
  /** How many times the sheet has been opened. */
  opening: number;
  open: () => void;
  close: () => void;
}

/** Held by the screen that shows the list, so its buttons share one sheet and what runs in it. */
export function useAddProvider(): AddProvider {
  const { visible, opening, open, close } = useSheetOpening();
  return useMemo(
    () => ({ opened: visible, opening, open, close }),
    [visible, opening, open, close],
  );
}

/** A provider can only be added while the host is there to write it. */
export function useCanAddProvider(serverId: string): boolean {
  return useHostRuntimeIsConnected(serverId) && serverId.length > 0;
}

/** The Settings providers list and page, with Add provider as the list's action. */
export function ProvidersListAndItem({
  serverId,
  addProvider,
  ...layout
}: Omit<SettingsListAndItemProps, "action"> & { serverId: string; addProvider: AddProvider }) {
  const { t } = useTranslation();
  const canAdd = useCanAddProvider(serverId);
  const { open } = addProvider;
  const label = t("settings.providers.addProvider");
  const action = useMemo(
    () => (canAdd ? { label, icon: Plus, onPress: open, testID: "provider-list-add" } : undefined),
    [canAdd, label, open],
  );
  // The iOS list already has an Add provider row. Keep the title bar free for navigation.
  return <SettingsListAndItem {...layout} action={isIOS ? undefined : action} />;
}

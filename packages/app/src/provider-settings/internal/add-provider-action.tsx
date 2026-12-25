import Plus from "lucide-react-native/icons/plus";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { foregroundIconColorMapping } from "@/components/ui/icon-color";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { ICON_SIZE } from "@/styles/theme";
import { useSheetOpening } from "./sheet-opening";

const ThemedPlus = withUnistyles(Plus);
const plusIcon = <ThemedPlus size={ICON_SIZE.sm} uniProps={foregroundIconColorMapping} />;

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

/** Add provider as a page header action. */
export function AddProviderHeaderAction({
  serverId,
  addProvider,
}: {
  serverId: string;
  addProvider: AddProvider;
}) {
  const { t } = useTranslation();
  const canAdd = useCanAddProvider(serverId);
  if (!canAdd) return null;
  return (
    <Button
      variant="secondary"
      leftIcon={plusIcon}
      onPress={addProvider.open}
      testID="provider-list-add"
    >
      {t("settings.providers.addProvider")}
    </Button>
  );
}

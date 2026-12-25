import Plus from "lucide-react-native/icons/plus";
import { useCallback, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { foregroundIconColorMapping } from "@/components/ui/icon-color";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { ICON_SIZE } from "@/styles/theme";
import { AddProviderSheet } from "./add-provider-sheet";
import type { ProviderSheetFrame } from "./sheet-frame";

const ThemedPlus = withUnistyles(Plus);
const plusIcon = <ThemedPlus size={ICON_SIZE.sm} uniProps={foregroundIconColorMapping} />;

interface AddProviderInput {
  serverId: string;
  /** Opens the added provider's detail. */
  onOpenProvider: (providerId: string) => void;
  sheetFrame?: ProviderSheetFrame;
}

/** The Add provider action: what opens it, and its sheet. No sheet while the host is away. */
export function useAddProvider({ serverId, onOpenProvider, sheetFrame }: AddProviderInput): {
  available: boolean;
  open: () => void;
  sheet: ReactNode;
} {
  const available = useHostRuntimeIsConnected(serverId) && serverId.length > 0;
  const [adding, setAdding] = useState(false);
  const open = useCallback(() => setAdding(true), []);
  const close = useCallback(() => setAdding(false), []);
  const handleAdded = useCallback(
    (providerId: string) => {
      setAdding(false);
      onOpenProvider(providerId);
    },
    [onOpenProvider],
  );
  return {
    available,
    open,
    sheet: available ? (
      <AddProviderSheet
        serverId={serverId}
        visible={adding}
        onClose={close}
        onAdded={handleAdded}
        frame={sheetFrame}
      />
    ) : null,
  };
}

/** Add provider as a page header action. */
export function AddProviderHeaderAction({
  serverId,
  onOpenProvider,
}: {
  serverId: string;
  onOpenProvider: (providerId: string) => void;
}) {
  const { t } = useTranslation();
  const { available, open, sheet } = useAddProvider({ serverId, onOpenProvider });
  if (!available) return null;
  return (
    <>
      <Button variant="secondary" leftIcon={plusIcon} onPress={open} testID="provider-list-add">
        {t("settings.providers.addProvider")}
      </Button>
      {sheet}
    </>
  );
}

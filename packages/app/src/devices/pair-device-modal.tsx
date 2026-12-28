import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { PairDeviceSection } from "@/devices/pair-device-section";
import { useSetPasswordStep } from "@/devices/daemon-password-sheet";

export interface PairDeviceModalProps {
  serverId: string;
  visible: boolean;
  onClose: () => void;
  testID?: string;
}

const SNAP_POINTS: string[] = ["80%", "92%"];

export function PairDeviceModal({ serverId, visible, onClose, testID }: PairDeviceModalProps) {
  const { t } = useTranslation();
  const password = useSetPasswordStep(serverId, visible);

  const relayHeader = useMemo<SheetHeader>(
    () => ({ title: t("settings.host.pairDevices.rowTitle") }),
    [t],
  );

  return (
    <AdaptiveModalSheet
      header={password.shown?.header ?? relayHeader}
      footer={password.shown?.footer}
      visible={visible}
      onClose={onClose}
      onDismiss={password.close}
      dismissible={password.dismissible}
      snapPoints={SNAP_POINTS}
      desktopMaxWidth={480}
      testID={testID}
    >
      {password.shown?.content ?? (
        <PairDeviceSection serverId={serverId} onClose={onClose} onOpenPassword={password.open} />
      )}
    </AdaptiveModalSheet>
  );
}

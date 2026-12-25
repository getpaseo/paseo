import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { PairDeviceSection } from "@/devices/pair-device-section";
import { SetDaemonPasswordForm } from "@/devices/daemon-password-sheet";
import { useLiveClients } from "@/devices/use-live-clients";
import { usePasswordHost } from "@/devices/use-password-host";

export interface PairDeviceModalProps {
  serverId: string;
  visible: boolean;
  onClose: () => void;
  testID?: string;
}

const SNAP_POINTS: string[] = ["80%", "92%"];

export function PairDeviceModal({ serverId, visible, onClose, testID }: PairDeviceModalProps) {
  const { t } = useTranslation();
  // Read from the moment the sheet opens, so the password step has it all on its first frame.
  const passwordHost = usePasswordHost(serverId, useLiveClients(serverId, visible), visible);
  const [step, setStep] = useState<"relay" | "password">("relay");

  const handleOpenPassword = useCallback(() => setStep("password"), []);
  const handleBackToRelay = useCallback(() => setStep("relay"), []);
  const handleDismiss = useCallback(() => setStep("relay"), []);

  const header = useMemo<SheetHeader>(
    () =>
      step === "password"
        ? {
            title: t("devices.password.setTitle"),
            back: {
              onPress: handleBackToRelay,
              label: t("common.actions.back"),
            },
          }
        : { title: t("settings.host.pairDevices.rowTitle") },
    [handleBackToRelay, step, t],
  );

  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      onDismiss={handleDismiss}
      snapPoints={SNAP_POINTS}
      desktopMaxWidth={480}
      testID={testID}
    >
      {step === "password" ? (
        <SetDaemonPasswordForm
          key={`${serverId}:modal-password`}
          serverId={serverId}
          host={passwordHost}
          onDone={handleBackToRelay}
        />
      ) : (
        <PairDeviceSection
          serverId={serverId}
          onClose={onClose}
          onOpenPassword={handleOpenPassword}
        />
      )}
    </AdaptiveModalSheet>
  );
}

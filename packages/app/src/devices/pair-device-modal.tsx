import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { PairDeviceSection } from "@/devices/pair-device-section";
import { DaemonPasswordFormContent } from "@/devices/daemon-password-sheet";
import { SET_PASSWORD } from "@/devices/daemon-password-form-model";

export interface PairDeviceModalProps {
  serverId: string;
  visible: boolean;
  onClose: () => void;
  testID?: string;
}

const SNAP_POINTS: string[] = ["80%", "92%"];

export function PairDeviceModal({ serverId, visible, onClose, testID }: PairDeviceModalProps) {
  const { t } = useTranslation();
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
        <DaemonPasswordFormContent
          key={`${serverId}:modal-password`}
          serverId={serverId}
          operation={SET_PASSWORD}
          onCancel={handleBackToRelay}
          onCompleted={handleBackToRelay}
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

import { useCallback, useMemo, useState } from "react";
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
  const [step, setStep] = useState<"relay" | "password">("relay");

  const showRelay = useCallback(() => setStep("relay"), []);
  const password = useSetPasswordStep({ serverId, sheetVisible: visible, onDone: showRelay });
  const { begin: beginPassword } = password;
  const handleOpenPassword = useCallback(() => {
    beginPassword();
    setStep("password");
  }, [beginPassword]);

  const relayHeader = useMemo<SheetHeader>(
    () => ({ title: t("settings.host.pairDevices.rowTitle") }),
    [t],
  );

  return (
    <AdaptiveModalSheet
      header={step === "password" ? password.header : relayHeader}
      visible={visible}
      onClose={onClose}
      onDismiss={showRelay}
      dismissible={password.dismissible}
      snapPoints={SNAP_POINTS}
      desktopMaxWidth={480}
      testID={testID}
    >
      {step === "password" ? (
        password.content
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

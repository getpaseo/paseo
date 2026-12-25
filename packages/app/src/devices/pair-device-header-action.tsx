import { useCallback, useMemo, useState } from "react";
import Plus from "lucide-react-native/icons/plus";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { PairOrInviteModal } from "@/devices/access";
import { useSessionStore } from "@/stores/session-store";
import type { Theme } from "@/styles/theme";
import { canManageAccess } from "./can-manage-access";
import { PairDeviceSection } from "./pair-device-section";
import { SetDaemonPasswordForm } from "./daemon-password-sheet";
import { useLiveClients } from "./use-live-clients";
import { usePasswordHost } from "./use-password-host";
import { WaysToConnect } from "./ways-to-connect";

const SNAP_POINTS: string[] = ["80%", "92%"];
const ThemedPlus = withUnistyles(Plus);
const iconProps = (theme: Theme) => ({
  size: theme.iconSize.sm,
  color: theme.colors.foreground,
});
const plusIcon = <ThemedPlus uniProps={iconProps} />;

type PairStep = "ways" | "relay" | "password";

/**
 * The Devices header action. A host with accounts offers `Pair or invite` to whoever may manage
 * access and nothing to anyone else; an older host keeps `Pair a device`.
 */
export function PairDeviceHeaderAction({ serverId }: { serverId: string }) {
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  if (serverInfo?.features?.daemonAccounts !== true) {
    return <LegacyPairDeviceAction serverId={serverId} />;
  }
  return canManageAccess(serverInfo.permissions) ? (
    <PairOrInviteAction serverId={serverId} />
  ) : null;
}

function PairOrInviteAction({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(false);
  const handleOpen = useCallback(() => setVisible(true), []);
  const handleClose = useCallback(() => setVisible(false), []);
  return (
    <>
      <Button
        variant="secondary"
        leftIcon={plusIcon}
        onPress={handleOpen}
        testID="devices-pair-button"
      >
        {t("devices.invite.title")}
      </Button>
      <PairOrInviteModal serverId={serverId} visible={visible} onClose={handleClose} />
    </>
  );
}

function LegacyPairDeviceAction({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(false);
  const [step, setStep] = useState<PairStep>("ways");
  // Read from the moment the sheet opens, so the password step has it all on its first frame.
  const passwordHost = usePasswordHost(serverId, useLiveClients(serverId, visible), visible);

  const handleOpen = useCallback(() => {
    setStep("ways");
    setVisible(true);
  }, []);
  const handleClose = useCallback(() => {
    setVisible(false);
  }, []);
  const handleDismiss = useCallback(() => {
    setStep("ways");
  }, []);
  const handleOpenRelay = useCallback(() => setStep("relay"), []);
  const handleBackToWays = useCallback(() => setStep("ways"), []);
  const handleOpenPassword = useCallback(() => setStep("password"), []);
  const handleBackToRelay = useCallback(() => setStep("relay"), []);

  const header = useMemo<SheetHeader>(() => {
    if (step === "password") {
      return {
        title: t("devices.password.setTitle"),
        back: {
          onPress: handleBackToRelay,
          label: t("common.actions.back"),
        },
      };
    }
    if (step === "relay") {
      return {
        title: t("devices.relay.title"),
        back: {
          onPress: handleBackToWays,
          label: t("common.actions.back"),
        },
      };
    }
    return {
      title: t("settings.host.pairDevices.rowTitle"),
    };
  }, [handleBackToRelay, handleBackToWays, step, t]);

  let sheetTestID = "devices-pair-sheet";
  if (step === "relay") sheetTestID = "devices-relay-pairing";
  else if (step === "password") sheetTestID = "devices-pair-password-step";

  let sheetContent: React.ReactNode;
  if (step === "password") {
    sheetContent = (
      <SetDaemonPasswordForm
        key={`${serverId}:pair-password`}
        serverId={serverId}
        host={passwordHost}
        onDone={handleBackToRelay}
      />
    );
  } else if (step === "relay") {
    sheetContent = (
      <PairDeviceSection
        serverId={serverId}
        onClose={handleClose}
        onOpenPassword={handleOpenPassword}
      />
    );
  } else {
    sheetContent = <WaysToConnect serverId={serverId} onOpenRelay={handleOpenRelay} />;
  }

  return (
    <>
      <Button
        variant="secondary"
        leftIcon={plusIcon}
        onPress={handleOpen}
        testID="devices-pair-button"
      >
        {t("settings.host.pairDevices.rowTitle")}
      </Button>
      <AdaptiveModalSheet
        header={header}
        visible={visible}
        onClose={handleClose}
        onDismiss={handleDismiss}
        snapPoints={SNAP_POINTS}
        desktopMaxWidth={480}
        desktopHeight={560}
        testID={sheetTestID}
      >
        {sheetContent}
      </AdaptiveModalSheet>
    </>
  );
}

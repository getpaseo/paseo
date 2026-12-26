import { useCallback, useMemo, useState } from "react";
import Plus from "lucide-react-native/icons/plus";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { PairOrInviteModal } from "@/devices/access";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { Theme } from "@/styles/theme";
import { canManageAccess } from "./can-manage-access";
import { PairDeviceSection } from "./pair-device-section";
import { useSetPasswordStep } from "./daemon-password-sheet";
import { WaysToConnect } from "./ways-to-connect";

const SNAP_POINTS: string[] = ["80%", "92%"];
const ThemedPlus = withUnistyles(Plus);
const iconProps = (theme: Theme) => ({
  size: theme.iconSize.sm,
  color: theme.colors.foreground,
});
const plusIcon = <ThemedPlus uniProps={iconProps} />;

type PairStep = "ways" | "relay";

/**
 * The Devices header action. A host with accounts offers `Pair or invite` to whoever may manage
 * access and nothing to anyone else; an older host keeps `Pair a device`.
 */
export function PairDeviceHeaderAction({ serverId }: { serverId: string }) {
  const isOnline = useHostRuntimeIsConnected(serverId);
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  if (serverInfo === null) {
    return null;
  }
  if (serverInfo.features?.daemonAccounts !== true) {
    return <LegacyPairDeviceAction key={serverId} serverId={serverId} disabled={!isOnline} />;
  }
  return canManageAccess(serverInfo.permissions) ? (
    <PairOrInviteAction key={serverId} serverId={serverId} disabled={!isOnline} />
  ) : null;
}

function PairOrInviteAction({ serverId, disabled }: { serverId: string; disabled: boolean }) {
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
        disabled={disabled}
        testID="devices-pair-button"
      >
        {t("devices.invite.title")}
      </Button>
      <PairOrInviteModal serverId={serverId} visible={visible} onClose={handleClose} />
    </>
  );
}

function LegacyPairDeviceAction({ serverId, disabled }: { serverId: string; disabled: boolean }) {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(false);
  const [step, setStep] = useState<PairStep>("ways");
  const password = useSetPasswordStep(serverId, visible);
  const { close: closePassword } = password;

  const handleOpen = useCallback(() => {
    setStep("ways");
    setVisible(true);
  }, []);
  const handleClose = useCallback(() => {
    setVisible(false);
  }, []);
  const handleDismiss = useCallback(() => {
    setStep("ways");
    closePassword();
  }, [closePassword]);
  const handleOpenRelay = useCallback(() => setStep("relay"), []);
  const handleBackToWays = useCallback(() => setStep("ways"), []);

  const header = useMemo<SheetHeader>(() => {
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
  }, [handleBackToWays, step, t]);

  let sheetTestID = "devices-pair-sheet";
  if (password.shown) sheetTestID = "devices-pair-password-step";
  else if (step === "relay") sheetTestID = "devices-relay-pairing";

  let sheetContent: React.ReactNode;
  if (password.shown) {
    sheetContent = password.shown.content;
  } else if (step === "relay") {
    sheetContent = (
      <PairDeviceSection serverId={serverId} onClose={handleClose} onOpenPassword={password.open} />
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
        disabled={disabled}
        testID="devices-pair-button"
      >
        {t("settings.host.pairDevices.rowTitle")}
      </Button>
      <AdaptiveModalSheet
        header={password.shown?.header ?? header}
        footer={password.shown?.footer}
        visible={visible}
        onClose={handleClose}
        onDismiss={handleDismiss}
        dismissible={password.dismissible}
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

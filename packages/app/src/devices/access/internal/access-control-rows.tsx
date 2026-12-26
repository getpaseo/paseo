import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { SettingsSwitch } from "@/components/settings";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { AccessControlSetting } from "./model";

const HINTS: Record<AccessControlSetting["effect"], string> = {
  requires_sign_in: "devices.access.enableHint",
  adds_invites: "devices.access.enableWithPasswordHint",
  held_on_by_password: "devices.access.enableLockedHint",
};

/** A change is confirmed by a surface the caller owns, so this only asks to open it. */
export function AccessControlSwitchRow({
  setting,
  disabled = false,
  onRequestEnable,
  onRequestDisable,
}: {
  setting: AccessControlSetting;
  disabled?: boolean;
  onRequestEnable: () => void;
  onRequestDisable: () => void;
}) {
  const { t } = useTranslation();
  const handleToggle = useCallback(
    (next: boolean) => {
      if (next) onRequestEnable();
      else onRequestDisable();
    },
    [onRequestDisable, onRequestEnable],
  );
  return (
    <SettingsSwitch
      label={t("devices.access.enableLabel")}
      hint={t(HINTS[setting.effect])}
      value={setting.on}
      onValueChange={handleToggle}
      disabled={disabled || setting.effect === "held_on_by_password"}
      testID="devices-access-control-row"
    />
  );
}

/** Requiring an invite over the relay is one-way, so this goes away for good once it is done. */
export function RelayInvitesCallout({
  disabled = false,
  onRequest,
}: {
  disabled?: boolean;
  onRequest: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Alert
      size="sm"
      variant="info"
      description={t("devices.access.relayUpgradeLabel")}
      testID="devices-relay-callout"
    >
      <Button size="sm" variant="outline" disabled={disabled} onPress={onRequest}>
        {t("devices.access.relayUpgradeAction")}
      </Button>
    </Alert>
  );
}

import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { SettingsSwitch } from "@/components/settings";
import type { AccessActions } from "./use-access-actions";

/**
 * Protection and relay switches for the Access card. Turning protection on goes through the sheet
 * that names who gets disconnected, so the switch only asks to open it.
 */
export function ProtectionRows({
  protectionOn,
  relayRequiresAuth,
  actions,
  onRequestTurnOn,
}: {
  protectionOn: boolean;
  /** Null hides the relay row, which only matters while protection is off. */
  relayRequiresAuth: boolean | null;
  actions: Pick<AccessActions, "turnOffProtection" | "setRelayRequiresAuth">;
  onRequestTurnOn: () => void;
}) {
  const { t } = useTranslation();
  const { turnOffProtection, setRelayRequiresAuth } = actions;
  const handleProtection = useCallback(
    (next: boolean) => {
      if (next) onRequestTurnOn();
      else void turnOffProtection();
    },
    [onRequestTurnOn, turnOffProtection],
  );
  const handleRelay = useCallback(
    (next: boolean) => {
      void setRelayRequiresAuth(next);
    },
    [setRelayRequiresAuth],
  );
  return (
    <>
      <SettingsSwitch
        label={t("devices.access.protectionLabel")}
        hint={t("devices.access.protectionHint")}
        value={protectionOn}
        onValueChange={handleProtection}
        testID="devices-protection-row"
      />
      {relayRequiresAuth !== null ? (
        <SettingsSwitch
          label={t("devices.access.relayOnlyLabel")}
          hint={t("devices.access.relayOnlyHint")}
          value={relayRequiresAuth}
          onValueChange={handleRelay}
          testID="devices-relay-requires-auth-row"
        />
      ) : null}
    </>
  );
}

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
  passwordConfigured,
  actions,
  onRequestTurnOn,
}: {
  protectionOn: boolean;
  /** Only switchable while protection is off. It also decides what turning protection off leaves on. */
  relayRequiresAuth: boolean;
  /** A configured password admits connections whatever the protection says. */
  passwordConfigured: boolean;
  actions: Pick<AccessActions, "turnOffProtection" | "setRelayRequiresAuth">;
  onRequestTurnOn: () => void;
}) {
  const { t } = useTranslation();
  const { turnOffProtection, setRelayRequiresAuth } = actions;
  const handleProtection = useCallback(
    (next: boolean) => {
      if (next) onRequestTurnOn();
      else void turnOffProtection({ passwordConfigured, relayRequiresAuth });
    },
    [onRequestTurnOn, passwordConfigured, relayRequiresAuth, turnOffProtection],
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
        hint={t(
          passwordConfigured
            ? "devices.access.protectionHintPassword"
            : "devices.access.protectionHint",
        )}
        value={protectionOn}
        onValueChange={handleProtection}
        testID="devices-protection-row"
      />
      {protectionOn ? null : (
        <SettingsSwitch
          label={t("devices.access.relayOnlyLabel")}
          hint={t(
            passwordConfigured
              ? "devices.access.relayOnlyHintPassword"
              : "devices.access.relayOnlyHint",
          )}
          value={relayRequiresAuth}
          onValueChange={handleRelay}
          testID="devices-relay-requires-auth-row"
        />
      )}
    </>
  );
}

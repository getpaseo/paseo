import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { SettingsAction, SettingsSwitch } from "@/components/settings";

// Each row is its own component, not one fragment, so the card around them can divide them.

/** The change is confirmed by a surface the caller owns, so this only asks to open it. */
function enableHintKey(input: { managedByEnv: boolean; passwordConfigured: boolean }) {
  if (input.managedByEnv) return "devices.access.enableEnvHint";
  return input.passwordConfigured
    ? "devices.access.enableHintPassword"
    : "devices.access.enableHint";
}

export function AccessControlSwitchRow({
  enabled,
  managedByEnv,
  passwordConfigured,
  onRequestEnable,
  onRequestDisable,
}: {
  enabled: boolean;
  /** `PASEO_PASSWORD` holds access control on, which only hosts from before the two parted do. */
  managedByEnv: boolean;
  passwordConfigured: boolean;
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
      hint={t(enableHintKey({ managedByEnv, passwordConfigured }))}
      value={enabled}
      onValueChange={handleToggle}
      disabled={managedByEnv}
      testID="devices-access-control-row"
    />
  );
}

/** Shown while old relay links still connect without an invite. Requiring one is one-way. */
export function RelayUpgradeRow({ onRequest }: { onRequest: () => void }) {
  const { t } = useTranslation();
  return (
    <SettingsAction
      label={t("devices.access.relayUpgradeLabel")}
      actionLabel={t("devices.access.relayUpgradeAction")}
      onPress={onRequest}
      testID="devices-relay-upgrade-row"
    />
  );
}

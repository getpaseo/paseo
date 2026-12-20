import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { SettingsAction, SettingsSwitch } from "@/components/settings";

/**
 * The rows that change who may connect. Each change is confirmed by a surface its caller owns, so
 * these only ask to open it.
 */
export function AccessControlRows({
  enabled,
  managedByEnv,
  onRequestEnable,
  onRequestDisable,
  onRequestRelayInvites,
}: {
  enabled: boolean;
  /** `PASEO_PASSWORD` holds access control on. */
  managedByEnv: boolean;
  onRequestEnable: () => void;
  onRequestDisable: () => void;
  /** Set while old relay links still connect without an invite. Requiring one is one-way. */
  onRequestRelayInvites: (() => void) | null;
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
    <>
      <SettingsSwitch
        label={t("devices.access.enableLabel")}
        hint={t(managedByEnv ? "devices.access.enableEnvHint" : "devices.access.enableHint")}
        value={enabled}
        onValueChange={handleToggle}
        disabled={managedByEnv}
        testID="devices-access-control-row"
      />
      {onRequestRelayInvites ? (
        <SettingsAction
          label={t("devices.access.relayUpgradeLabel")}
          actionLabel={t("devices.access.relayUpgradeAction")}
          onPress={onRequestRelayInvites}
          testID="devices-relay-upgrade-row"
        />
      ) : null}
    </>
  );
}

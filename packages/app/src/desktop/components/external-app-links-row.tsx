import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFocusEffect } from "expo-router/react-navigation";
import { SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { useToast } from "@/contexts/toast-context";
import {
  type ExternalProtocolApprovalsHandle,
  getExternalProtocolApprovalsHandle,
} from "@/external-protocol";

export interface ExternalAppLinksRowProps {
  /** Optional handle override for callers/tests; defaults to the current platform handle. */
  getApprovalsHandle?: () => ExternalProtocolApprovalsHandle | null;
}

export function ExternalAppLinksRow({
  getApprovalsHandle = getExternalProtocolApprovalsHandle,
}: ExternalAppLinksRowProps = {}) {
  const { t } = useTranslation();
  const toast = useToast();
  const approvals = getApprovalsHandle();
  const listAllowedProtocols = approvals?.listAllowedProtocols;
  const resetAllowedProtocols = approvals?.resetAllowedProtocols;
  const [protocols, setProtocols] = useState<string[] | null>(null);
  const [isResetting, setIsResetting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!listAllowedProtocols) return;
    try {
      const next = await listAllowedProtocols();
      if (!mountedRef.current) return;
      setProtocols(next);
      setError(null);
    } catch {
      if (!mountedRef.current) return;
      setError(t("settings.general.externalAppLinks.loadFailed"));
    }
  }, [listAllowedProtocols, t]);

  useFocusEffect(
    useCallback(() => {
      void refresh();
      return undefined;
    }, [refresh]),
  );

  const handleReset = useCallback(async () => {
    if (!resetAllowedProtocols || isResetting) return;
    setIsResetting(true);
    setError(null);
    try {
      await resetAllowedProtocols();
      if (!mountedRef.current) return;
      setProtocols([]);
      toast.show(t("settings.general.externalAppLinks.resetSuccess"), { variant: "success" });
    } catch {
      if (!mountedRef.current) return;
      setError(t("settings.general.externalAppLinks.resetFailed"));
    } finally {
      if (mountedRef.current) {
        setIsResetting(false);
      }
    }
  }, [isResetting, resetAllowedProtocols, t, toast]);

  if (!listAllowedProtocols || !resetAllowedProtocols) {
    return null;
  }

  const hint =
    protocols && protocols.length > 0
      ? t("settings.general.externalAppLinks.allowed", { schemes: protocols.join(", ") })
      : t("settings.general.externalAppLinks.empty");

  return (
    <SettingsRow
      label={t("settings.general.externalAppLinks.label")}
      hint={hint}
      error={error ?? undefined}
      testID="settings-external-app-links-row"
    >
      <Button
        variant="secondary"
        onPress={handleReset}
        disabled={protocols === null || protocols.length === 0 || isResetting}
        testID="settings-external-app-links-reset"
      >
        {t("settings.general.externalAppLinks.reset")}
      </Button>
    </SettingsRow>
  );
}

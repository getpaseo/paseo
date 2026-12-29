import { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { DismissToast } from "@/components/toast-host";
import { ActionToast } from "@/components/ui/action-toast";
import { useToast } from "@/contexts/toast-api-context";
import { getNotificationPermissionStatus } from "@/desktop/permissions/desktop-permissions";
import { useAppSettings } from "@/hooks/use-settings";

export function NotificationPermissionNotice() {
  const { settings, isLoading } = useAppSettings();
  const enabled = !isLoading && settings.notifications.enabled;
  const toast = useToast();
  const { t } = useTranslation();

  const dismiss = useRef<DismissToast | null>(null);
  const dismissNotice = useCallback(() => dismiss.current?.(), []);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    async function checkPermission() {
      const { state } = await getNotificationPermissionStatus();
      if (cancelled || state !== "denied") return;
      dismiss.current = toast.show(
        <ActionToast
          message={t("desktop.permissions.notifications.macDenied")}
          actionLabel={t("common.actions.dismiss")}
          onAction={dismissNotice}
        />,
        { variant: "warning", layout: "action", durationMs: 10000 },
      );
    }
    void checkPermission();
    return () => {
      cancelled = true;
      dismiss.current?.();
      dismiss.current = null;
    };
  }, [dismissNotice, enabled, t, toast]);
  return null;
}

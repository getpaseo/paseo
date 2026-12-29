import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  getDesktopPermissionSnapshot,
  requestDesktopPermission,
  shouldShowDesktopPermissionSection,
  type DesktopPermissionKind,
  type DesktopPermissionSnapshot,
} from "@/desktop/permissions/desktop-permissions";
import { useToast } from "@/contexts/toast-api-context";
import { getDesktopHost } from "@/desktop/host";
import { sendOsNotification } from "@/utils/os-notifications";

export interface UseDesktopPermissionsReturn {
  isDesktopApp: boolean;
  snapshot: DesktopPermissionSnapshot | null;
  isRefreshing: boolean;
  requestingPermission: DesktopPermissionKind | null;
  testNotificationState: TestNotificationState;
  refreshPermissions: () => Promise<void>;
  requestPermission: (kind: DesktopPermissionKind) => Promise<void>;
  sendTestNotification: () => Promise<void>;
}

export type TestNotificationState =
  | { status: "idle" }
  | { status: "sending" }
  | { status: "success" }
  | { status: "error"; message: string };

export function useDesktopPermissions(): UseDesktopPermissionsReturn {
  const { t } = useTranslation();
  const toast = useToast();
  const isDesktopApp = shouldShowDesktopPermissionSection();
  const isMountedRef = useRef(true);
  const [snapshot, setSnapshot] = useState<DesktopPermissionSnapshot | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [requestingPermission, setRequestingPermission] = useState<DesktopPermissionKind | null>(
    null,
  );
  const [testNotificationState, setTestNotificationState] = useState<TestNotificationState>({
    status: "idle",
  });

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const refreshId = useRef(0);
  const refreshPermissions = useCallback(
    async (silent = false) => {
      if (!isDesktopApp) {
        return;
      }

      const id = ++refreshId.current;
      if (!silent) setIsRefreshing(true);
      setTestNotificationState({ status: "idle" });
      try {
        const nextSnapshot = await getDesktopPermissionSnapshot();
        if (!isMountedRef.current || id !== refreshId.current) {
          return;
        }
        setSnapshot(nextSnapshot);
      } catch (error) {
        console.error("[Settings] Failed to load desktop permission status", error);
      } finally {
        if (isMountedRef.current && id === refreshId.current) {
          setIsRefreshing(false);
        }
      }
    },
    [isDesktopApp],
  );

  const requestPermission = useCallback(
    async (kind: DesktopPermissionKind) => {
      if (!isDesktopApp) {
        return;
      }

      setRequestingPermission(kind);
      try {
        const status = await requestDesktopPermission({ kind });
        if (!isMountedRef.current) {
          return;
        }

        setSnapshot((previous) => {
          const base: DesktopPermissionSnapshot = previous ?? {
            checkedAt: Date.now(),
            notifications: {
              state: "unknown",
              detail: t("desktop.permissions.empty.notifications"),
            },
            microphone: {
              state: "unknown",
              detail: t("desktop.permissions.empty.microphone"),
            },
          };

          if (kind === "notifications") {
            return {
              ...base,
              checkedAt: Date.now(),
              notifications: status,
            };
          }

          return {
            ...base,
            checkedAt: Date.now(),
            microphone: status,
          };
        });
      } catch (error) {
        if (kind === "notifications" && getDesktopHost()?.platform === "darwin") {
          toast.error(t("desktop.permissions.notifications.macUnknown"));
        }
        console.error(`[Settings] Failed to request ${kind} permission`, error);
      } finally {
        if (isMountedRef.current) {
          setRequestingPermission(null);
        }
        await refreshPermissions();
      }
    },
    [isDesktopApp, refreshPermissions, t, toast],
  );

  const sendTestNotification = useCallback(async () => {
    if (!isDesktopApp) {
      return;
    }

    setTestNotificationState({ status: "sending" });
    try {
      const sent = await sendOsNotification({
        title: t("desktop.permissions.testNotification.title"),
        body: t("desktop.permissions.testNotification.body"),
      });
      if (!isMountedRef.current) {
        return;
      }
      setTestNotificationState(
        sent
          ? { status: "success" }
          : {
              status: "error",
              message: t("desktop.permissions.testNotification.notDelivered"),
            },
      );
    } catch {
      if (isMountedRef.current) {
        setTestNotificationState({
          status: "error",
          message: t("desktop.permissions.testNotification.failed"),
        });
      }
    }
  }, [isDesktopApp, t]);

  useEffect(() => {
    if (!isDesktopApp) {
      return;
    }

    void refreshPermissions();
    if (getDesktopHost()?.platform !== "darwin") return;
    const onFocus = () => void refreshPermissions(true);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [isDesktopApp, refreshPermissions]);

  return {
    isDesktopApp,
    snapshot,
    isRefreshing,
    requestingPermission,
    testNotificationState,
    refreshPermissions,
    requestPermission,
    sendTestNotification,
  };
}

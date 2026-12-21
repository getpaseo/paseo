import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/contexts/toast-context";
import { confirmDialog } from "@/utils/confirm-dialog";
import type { AccountView, DeviceView, InvitationView } from "./model";
import {
  createChangeLock,
  removePasswordAndDisable,
  runConfirmed,
  runFromSheet,
  type SheetOutcome,
} from "./change-lock";
import type { DisableAccessControl } from "@/devices/daemon-password-form-model";
import { messageOf } from "@/utils/message-of";
import type { DaemonAccess } from "./use-daemon-access";

export interface AccessActions {
  /** The sheet that asked renders the outcome; a refusal is never a toast. */
  enableAccessControl(): Promise<SheetOutcome>;
  /** One-way: the host keeps requiring invites over the relay from then on. */
  requireRelayInvites(): Promise<SheetOutcome>;
  disableAccessControl(effect: { relayRequiresAuth: boolean }): Promise<void>;
  disableAccessControlRemovingPassword: DisableAccessControl;
  revokeDevice(device: DeviceView): Promise<void>;
  revokeAccount(account: AccountView): Promise<void>;
  revokeInvitation(invitation: InvitationView, name: string): Promise<void>;
}

/**
 * What an owner can do on the Devices screen. Every destructive action asks first, one change runs
 * at a time, and a failure reaches the owner as a toast naming what did not happen.
 */
export function useAccessActions(
  access: Pick<
    DaemonAccess,
    "setPolicy" | "revokeCredential" | "revokeAccount" | "revokeInvitation"
  >,
  { passwordConfigured }: { passwordConfigured: boolean },
): AccessActions {
  const { t } = useTranslation();
  const toast = useToast();
  const { setPolicy, revokeCredential, revokeAccount, revokeInvitation } = access;
  // A second tap while a confirmation or a request is open would stack a dialog or repeat the call.
  const lock = useMemo(createChangeLock, []);

  return useMemo<AccessActions>(() => {
    async function attempt(failure: string, work: () => Promise<unknown>): Promise<void> {
      try {
        await work();
      } catch (error) {
        toast.error(`${failure}: ${messageOf(error)}`);
      }
    }
    const confirmed = (title: string, message: string, confirmLabel: string) =>
      confirmDialog({
        title,
        message,
        confirmLabel,
        cancelLabel: t("common.actions.cancel"),
        destructive: true,
      });
    const revokeWithConfirmation = (
      title: string,
      message: string,
      confirmLabel: string,
      work: () => Promise<unknown>,
    ) =>
      runConfirmed(
        lock,
        () => confirmed(title, message, confirmLabel),
        () => attempt(t("devices.access.revokeError"), work),
      );

    // Revoking a device or account does not change the host password, which still admits anyone who has it.
    const revokeMessage = (message: string) =>
      passwordConfigured ? `${message} ${t("devices.access.revokePasswordNote")}` : message;

    return {
      enableAccessControl: () => runFromSheet(lock, () => setPolicy({ mode: "protected" })),
      requireRelayInvites: () => runFromSheet(lock, () => setPolicy({ relayRequiresAuth: true })),
      disableAccessControl: ({ relayRequiresAuth }) =>
        runConfirmed(
          lock,
          () =>
            confirmed(
              t("devices.access.disableTitle"),
              relayRequiresAuth
                ? `${t("devices.access.disableMessage")} ${t("devices.access.disableRelayNote")}`
                : t("devices.access.disableMessage"),
              t("devices.access.disableConfirm"),
            ),
          () => attempt(t("devices.access.changeError"), () => setPolicy({ mode: "open" })),
        ),
      disableAccessControlRemovingPassword: (password) =>
        removePasswordAndDisable(lock, password, () => setPolicy({ mode: "open" })),
      revokeDevice: (device) =>
        revokeWithConfirmation(
          t("devices.access.revokeDeviceTitle", { name: device.label }),
          revokeMessage(t("devices.access.revokeDeviceMessage")),
          t("devices.access.revoke"),
          () => revokeCredential(device.credentialId),
        ),
      revokeAccount: (account) =>
        revokeWithConfirmation(
          t("devices.access.revokeAccountTitle", { name: account.label }),
          revokeMessage(t("devices.access.revokeAccountMessage")),
          t("devices.access.revokeAccess"),
          () => revokeAccount(account.id),
        ),
      revokeInvitation: (invitation, name) =>
        revokeWithConfirmation(
          t("devices.access.revokeInviteTitle", { name }),
          t("devices.access.revokeInviteMessage"),
          t("devices.access.revoke"),
          () => revokeInvitation(invitation.id),
        ),
    };
  }, [
    lock,
    passwordConfigured,
    revokeAccount,
    revokeCredential,
    revokeInvitation,
    setPolicy,
    t,
    toast,
  ]);
}

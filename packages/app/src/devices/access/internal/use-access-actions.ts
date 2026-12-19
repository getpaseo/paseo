import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useToast } from "@/contexts/toast-context";
import { confirmDialog } from "@/utils/confirm-dialog";
import type { AccountView, DeviceView, InvitationView } from "./model";
import {
  createChangeLock,
  runConfirmed,
  turnOnProtection,
  type TurnOnOutcome,
} from "./change-lock";
import { messageOf } from "@/utils/message-of";
import type { DaemonAccess } from "./use-daemon-access";

/** What turning protection off leaves in place, which the confirmation names. */
export interface TurnOffProtectionEffect {
  passwordConfigured: boolean;
  relayRequiresAuth: boolean;
}

export interface AccessActions {
  /** The sheet that asked renders the outcome; a refusal is never a toast. */
  turnOnProtection(): Promise<TurnOnOutcome>;
  turnOffProtection(effect: TurnOffProtectionEffect): Promise<void>;
  setRelayRequiresAuth(value: boolean): Promise<void>;
  revokeDevice(device: DeviceView): Promise<void>;
  revokeAccount(account: AccountView): Promise<void>;
  revokeInvitation(invitation: InvitationView, name: string): Promise<void>;
}

function turnOffProtectionMessage(effect: TurnOffProtectionEffect, t: TFunction): string {
  const message = effect.passwordConfigured
    ? t("devices.access.turnOffProtectionMessagePassword")
    : t("devices.access.turnOffProtectionMessage");
  return effect.relayRequiresAuth
    ? `${message} ${t("devices.access.turnOffProtectionRelayNote")}`
    : message;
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
    // Toast-driven actions ignore a second tap; turning protection on reports it to its sheet.
    const exclusive = async (work: () => Promise<void>) => {
      await lock(work);
    };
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
      turnOnProtection: () => turnOnProtection(lock, () => setPolicy({ mode: "protected" })),
      turnOffProtection: (effect) =>
        runConfirmed(
          lock,
          () =>
            confirmed(
              t("devices.access.turnOffProtectionTitle"),
              turnOffProtectionMessage(effect, t),
              t("devices.access.turnOffProtectionConfirm"),
            ),
          () => attempt(t("devices.access.protectionError"), () => setPolicy({ mode: "open" })),
        ),
      setRelayRequiresAuth: (value) =>
        exclusive(() =>
          attempt(t("devices.access.protectionError"), () =>
            setPolicy({ relayRequiresAuth: value }),
          ),
        ),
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

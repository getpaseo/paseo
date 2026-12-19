import { useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useToast } from "@/contexts/toast-context";
import { confirmDialog } from "@/utils/confirm-dialog";
import type { AccountView, DeviceView, InvitationView } from "./model";
import { messageOf, type DaemonAccess } from "./use-daemon-access";

/** What turning protection off leaves in place, which the confirmation names. */
export interface TurnOffProtectionEffect {
  passwordConfigured: boolean;
  relayRequiresAuth: boolean;
}

export interface AccessActions {
  /** Rejects with the host's message so the sheet that asked can show it. */
  turnOnProtection(): Promise<void>;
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
  const busy = useRef(false);

  return useMemo<AccessActions>(() => {
    async function exclusive(work: () => Promise<void>, whenBusy?: () => Error): Promise<void> {
      if (busy.current) {
        if (whenBusy) throw whenBusy();
        return;
      }
      busy.current = true;
      try {
        await work();
      } finally {
        busy.current = false;
      }
    }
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
      exclusive(async () => {
        if (!(await confirmed(title, message, confirmLabel))) return;
        await attempt(t("devices.access.revokeError"), work);
      });

    // Revoking a device or account does not change the host password, which still admits anyone who has it.
    const revokeMessage = (message: string) =>
      passwordConfigured ? `${message} ${t("devices.access.revokePasswordNote")}` : message;

    return {
      // The sheet that asked stays open and shows why nothing changed when another change is running.
      turnOnProtection: () =>
        exclusive(
          async () => {
            try {
              await setPolicy({ mode: "protected" });
            } catch (error) {
              throw new Error(messageOf(error), { cause: error });
            }
          },
          () => new Error(t("devices.access.protectionError")),
        ),
      turnOffProtection: (effect) =>
        exclusive(async () => {
          const proceed = await confirmed(
            t("devices.access.turnOffProtectionTitle"),
            turnOffProtectionMessage(effect, t),
            t("devices.access.turnOffProtectionConfirm"),
          );
          if (!proceed) return;
          await attempt(t("devices.access.protectionError"), () => setPolicy({ mode: "open" }));
        }),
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
  }, [passwordConfigured, revokeAccount, revokeCredential, revokeInvitation, setPolicy, t, toast]);
}

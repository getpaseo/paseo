import { useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { DaemonRpcError } from "@getpaseo/client";
import { useToast } from "@/contexts/toast-context";
import { confirmDialog } from "@/utils/confirm-dialog";
import type { AccountView, DeviceView, InvitationView } from "./model";
import type { DaemonAccess } from "./use-daemon-access";

/** What turning protection off leaves in place, which the confirmation names. */
export interface TurnOffProtectionEffect {
  passwordConfigured: boolean;
  relayRequiresAuth: boolean;
}

export interface AccessActions {
  /** Rejects with the daemon's message so a sheet can show it. */
  turnOnProtection(): Promise<void>;
  turnOffProtection(effect: TurnOffProtectionEffect): Promise<void>;
  setRelayRequiresAuth(value: boolean): Promise<void>;
  revokeDevice(account: AccountView, device: DeviceView): Promise<void>;
  revokeAccount(account: AccountView): Promise<void>;
  revokeInvitation(invitation: InvitationView, name: string): Promise<void>;
}

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof DaemonRpcError) return error.userMessage || error.message;
  if (error instanceof Error) return error.message || fallback;
  return fallback;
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
 * What the owner can do on the Devices screen. Every destructive action asks first; a failure
 * reaches the owner as a toast naming what did not happen.
 */
export function useAccessActions(access: DaemonAccess): AccessActions {
  const { t } = useTranslation();
  const toast = useToast();
  const { setPolicy, revokeCredential, revokeAccount, revokeInvitation } = access;

  // A second tap while a confirmation or a request is open would stack a second dialog or repeat
  // the request, so one change runs at a time.
  const busy = useRef(false);

  return useMemo<AccessActions>(() => {
    async function exclusive(work: () => Promise<void>): Promise<void> {
      if (busy.current) return;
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
        toast.error(`${failure}: ${messageOf(error, failure)}`);
      }
    }
    const confirmRevoke = (title: string, message: string, confirmLabel: string) =>
      confirmDialog({
        title,
        message,
        confirmLabel,
        cancelLabel: t("common.actions.cancel"),
        destructive: true,
      });

    return {
      async turnOnProtection() {
        try {
          await setPolicy({ mode: "protected" });
        } catch (error) {
          throw new Error(messageOf(error, t("devices.access.protectionError")), { cause: error });
        }
      },
      turnOffProtection: (effect) =>
        exclusive(async () => {
          const confirmed = await confirmRevoke(
            t("devices.access.turnOffProtectionTitle"),
            turnOffProtectionMessage(effect, t),
            t("devices.access.turnOffProtectionConfirm"),
          );
          if (!confirmed) return;
          await attempt(t("devices.access.protectionError"), () => setPolicy({ mode: "open" }));
        }),
      setRelayRequiresAuth: (value) =>
        exclusive(() =>
          attempt(t("devices.access.protectionError"), () =>
            setPolicy({ relayRequiresAuth: value }),
          ),
        ),
      revokeDevice: (_account, device) =>
        exclusive(async () => {
          const confirmed = await confirmRevoke(
            t("devices.access.revokeDeviceTitle", { name: device.label }),
            t("devices.access.revokeDeviceMessage"),
            t("devices.access.revoke"),
          );
          if (!confirmed) return;
          await attempt(t("devices.access.revokeError"), () =>
            revokeCredential(device.credentialId),
          );
        }),
      revokeAccount: (account) =>
        exclusive(async () => {
          const confirmed = await confirmRevoke(
            t("devices.access.revokeAccountTitle", { name: account.label }),
            t("devices.access.revokeAccountMessage"),
            t("devices.access.revokeAccess"),
          );
          if (!confirmed) return;
          await attempt(t("devices.access.revokeError"), () => revokeAccount(account.id));
        }),
      revokeInvitation: (invitation, name) =>
        exclusive(async () => {
          const confirmed = await confirmRevoke(
            t("devices.access.revokeInviteTitle", { name }),
            t("devices.access.revokeInviteMessage"),
            t("devices.access.revoke"),
          );
          if (!confirmed) return;
          await attempt(t("devices.access.revokeError"), () => revokeInvitation(invitation.id));
        }),
    };
  }, [revokeAccount, revokeCredential, revokeInvitation, setPolicy, t, toast]);
}

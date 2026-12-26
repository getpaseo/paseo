import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/contexts/toast-context";
import { confirmDialog } from "@/utils/confirm-dialog";
import type { InvitationView } from "./model";
import { createChangeLock, runConfirmed, runFromSheet, type SheetOutcome } from "./change-lock";
import type { DaemonAccess } from "./use-daemon-access";
import { toErrorMessage } from "@/utils/error-messages";

export interface AccessActions {
  /** The sheet that asked renders the outcome; a refusal is never a toast. */
  enableAccessControl(): Promise<SheetOutcome>;
  disableAccessControl(): Promise<SheetOutcome>;
  /** One-way: the host keeps requiring invites over the relay from then on. */
  requireRelayInvites(): Promise<SheetOutcome>;
  /** Removes the saved sign-in of one device. */
  signOutDevice(credentialId: string): Promise<SheetOutcome>;
  /** Removes a person and the saved sign-ins of all their devices. */
  removeAccount(accountId: string): Promise<SheetOutcome>;
  revokeInvitation(invitation: InvitationView, name: string): Promise<void>;
}

/**
 * What can be changed on the Devices screen. Every destructive action asks first and one change runs
 * at a time. A change asked for in a sheet shows its failure there. Revoking an invite is asked for
 * in a dialog, so its failure is a toast.
 */
export function useAccessActions(
  access: Pick<
    DaemonAccess,
    "setPolicy" | "revokeCredential" | "revokeAccount" | "revokeInvitation"
  >,
): AccessActions {
  const { t } = useTranslation();
  const toast = useToast();
  const { setPolicy, revokeCredential, revokeAccount, revokeInvitation } = access;
  // A second tap while a confirmation or a request is open would stack a dialog or repeat the call.
  const lock = useMemo(createChangeLock, []);

  return useMemo<AccessActions>(() => {
    return {
      enableAccessControl: () => runFromSheet(lock, () => setPolicy({ mode: "protected" })),
      disableAccessControl: () => runFromSheet(lock, () => setPolicy({ mode: "open" })),
      requireRelayInvites: () => runFromSheet(lock, () => setPolicy({ relayRequiresAuth: true })),
      signOutDevice: (credentialId) => runFromSheet(lock, () => revokeCredential(credentialId)),
      removeAccount: (accountId) => runFromSheet(lock, () => revokeAccount(accountId)),
      revokeInvitation: (invitation, name) =>
        runConfirmed(
          lock,
          () =>
            confirmDialog({
              title: t("devices.access.revokeInviteTitle", { name }),
              message: t("devices.access.revokeInviteMessage"),
              confirmLabel: t("devices.access.revoke"),
              cancelLabel: t("common.actions.cancel"),
              destructive: true,
            }),
          async () => {
            try {
              await revokeInvitation(invitation.id);
            } catch (error) {
              toast.error(`${t("devices.access.revokeError")}: ${toErrorMessage(error)}`);
            }
          },
        ),
    };
  }, [lock, revokeAccount, revokeCredential, revokeInvitation, setPolicy, t, toast]);
}

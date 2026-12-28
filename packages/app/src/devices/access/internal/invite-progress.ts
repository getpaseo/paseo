import type { AccessAccountsSnapshot } from "@getpaseo/client";
import type {
  AccessAccountEntry,
  AccessCredentialSummary,
  AccessInvitationSummary,
} from "@getpaseo/protocol/access";

/**
 * What became of one shared invite, read from the accounts directory. The host only lists the
 * invites still waiting, so how one ended is told by what changed when it left that list: redeeming
 * it adds a device, and nothing else does.
 */
export type InviteProgress =
  /** `accountsWhilePending` is null until a directory has listed the invite. */
  | { ending: null; accountsWhilePending: readonly AccessAccountEntry[] | null }
  | { ending: "joined"; deviceLabel: string | null }
  | { ending: "expired" | "inactive" };

/** `inactive` is a link that stopped working before its time without anyone joining through it. */
export type InviteEnding = "joined" | "expired" | "inactive";

export interface InviteSighting {
  invitation: AccessInvitationSummary;
  directory: AccessAccountsSnapshot;
  /** The invite's time had run out when this directory arrived. */
  expired: boolean;
}

export const UNLISTED_INVITE: InviteProgress = { ending: null, accountsWhilePending: null };

export function followInvite(
  progress: InviteProgress,
  { invitation, directory, expired }: InviteSighting,
): InviteProgress {
  // A host withholds invitations from a caller who may no longer manage access.
  if (progress.ending !== null || directory.invitations === undefined) return progress;
  if (directory.invitations.some((pending) => pending.id === invitation.id)) {
    return { ending: null, accountsWhilePending: directory.accounts };
  }
  // Only a directory that listed the invite can be compared with: an earlier answer never held it.
  const before = progress.accountsWhilePending;
  if (before === null) return progress;
  const added = findAddedDevice(invitation, before, directory.accounts);
  if (added) {
    const label = added.label.trim();
    return { ending: "joined", deviceLabel: label.length > 0 ? label : null };
  }
  return { ending: expired ? "expired" : "inactive" };
}

function findAddedDevice(
  invitation: AccessInvitationSummary,
  before: readonly AccessAccountEntry[],
  after: readonly AccessAccountEntry[],
): AccessCredentialSummary | null {
  const knownAccounts = new Set(before.map((account) => account.id));
  const knownDevices = new Set(
    before.flatMap((account) => account.credentials ?? []).map((credential) => credential.id),
  );
  // An invite for someone new names no account: the host creates it, under the name they were
  // invited by, when they redeem it.
  const isInvitee = (account: AccessAccountEntry) =>
    invitation.targetAccountId === null
      ? !knownAccounts.has(account.id) && account.label === invitation.targetLabel
      : account.id === invitation.targetAccountId;
  for (const account of after) {
    if (!isInvitee(account)) continue;
    const added = account.credentials?.find((credential) => !knownDevices.has(credential.id));
    if (added) return added;
  }
  return null;
}

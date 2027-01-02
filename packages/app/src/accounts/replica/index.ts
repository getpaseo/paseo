import equal from "fast-deep-equal";
import type { AccessAccountSummary } from "@getpaseo/protocol/access";
import { useSessionStore } from "@/stores/session-store";

type Accounts = readonly AccessAccountSummary[];

/** Where a host's accounts are saved. The sync read answers `undefined` when only the async one can. */
export interface AccountsStorage {
  readAccountsSync?(serverId: string): Accounts | null | undefined;
  readAccounts(serverId: string): Promise<Accounts | undefined>;
  commitAccounts(serverId: string, accounts: Accounts): void;
}

/**
 * Who is on each host. Every viewer is sent the same names and images, so they belong to the host
 * and outlive the connection that brought them. What a viewer may do and which devices are signed
 * in depend on who asks, and stay with the connection's directory.
 */
export interface AccountsReplica {
  /** Brings back the saved accounts, unless this session already knows them. */
  restore(serverId: string): Promise<void>;
  /** Takes the host's current list, from its answer or from a change notice. */
  replace(serverId: string, accounts: Accounts): void;
}

function knownAccounts(serverId: string): Accounts | null {
  return useSessionStore.getState().sessions[serverId]?.accounts ?? null;
}

export function createAccountsReplica(storage: AccountsStorage): AccountsReplica {
  return {
    async restore(serverId) {
      if (knownAccounts(serverId)) return;
      // Before the first await, so an open native database answers in the caller's own tick.
      let stored = storage.readAccountsSync?.(serverId);
      if (stored === undefined) stored = await storage.readAccounts(serverId);
      // The host may have answered while the saved list was read.
      if (!stored || knownAccounts(serverId)) return;
      useSessionStore.getState().setAccounts(serverId, stored);
    },

    replace(serverId, accounts) {
      const summaries = accounts.map(({ id, service, label, avatarRevision }) => ({
        id,
        service,
        label,
        avatarRevision,
      }));
      storage.commitAccounts(serverId, summaries);
      // Every chat redraws when the list changes identity, and most answers repeat the last one.
      if (equal(knownAccounts(serverId), summaries)) return;
      useSessionStore.getState().setAccounts(serverId, summaries);
    },
  };
}

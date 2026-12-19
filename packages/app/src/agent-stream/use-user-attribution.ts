import { useMemo, useRef } from "react";
import { useAccountDirectory } from "@/accounts";
import { useHostFeature } from "@/runtime/host-features";
import { useSessionStore } from "@/stores/session-store";
import type { StreamItem, UserMessageItem } from "@/types/stream";
import { createUserAttribution, type AuthorPool, type UserAttribution } from "./user-attribution";

/**
 * Who wrote each prompt of a thread, read against the host's account list. Reads nothing from a
 * host without accounts, and shares the list's one stream with every other reader of the host.
 */
export function useUserAttribution(
  serverId: string,
  rows: { tail: readonly StreamItem[]; head: readonly StreamItem[] },
): UserAttribution {
  const daemonAccounts = useHostFeature(serverId, "daemonAccounts");
  const directory = useAccountDirectory(serverId, daemonAccounts);
  const currentAccount = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.currentAccount ?? null,
  );
  const accounts = directory?.snapshot?.accounts ?? null;
  const pool = useRef<AuthorPool>(new Map());
  const { tail, head } = rows;
  return useMemo(() => {
    const messages = [...tail, ...head].filter(
      (item): item is UserMessageItem => item.kind === "user_message",
    );
    return createUserAttribution({
      pool: pool.current,
      messages,
      accounts,
      self: currentAccount
        ? {
            accountId: currentAccount.id,
            label: currentAccount.label,
            avatarRevision: currentAccount.avatarRevision,
          }
        : null,
    });
  }, [accounts, currentAccount, head, tail]);
}

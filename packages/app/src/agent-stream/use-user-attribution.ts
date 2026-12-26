import { useMemo, useState } from "react";
import { useHostAccounts } from "@/accounts";
import { useSessionStore } from "@/stores/session-store";
import type { StreamItem, UserMessageItem } from "@/types/stream";
import { createThreadAttribution, type UserAttribution } from "./user-attribution";

/**
 * Who wrote each prompt of a thread, read against the accounts on its host. They stay known while
 * the host reconnects, so a prompt never loses its author on the way.
 */
export function useUserAttribution(
  serverId: string,
  rows: { tail: readonly StreamItem[]; head: readonly StreamItem[] },
): UserAttribution {
  const accounts = useHostAccounts(serverId);
  const currentAccount = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.currentAccount ?? null,
  );
  const [thread] = useState(createThreadAttribution);
  const { tail, head } = rows;
  return useMemo(() => {
    const messages = [...tail, ...head].filter(
      (item): item is UserMessageItem => item.kind === "user_message",
    );
    return thread.read({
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
  }, [accounts, currentAccount, head, tail, thread]);
}

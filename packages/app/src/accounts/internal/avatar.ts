import type { AccessAccountAvatarGetResponse } from "@getpaseo/client";
import { useFetchQuery } from "@/data/query";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient } from "@/runtime/host-runtime";

/** The part of the host client that serves an account's image. */
export interface AvatarSource {
  getAccessAccountAvatar(accountId: string): Promise<AccessAccountAvatarGetResponse["payload"]>;
}

/** The revision names the image, so a new image is a new entry and an old one is never refetched. */
export function accountAvatarQueryKey(serverId: string, accountId: string, revision: string) {
  return ["account-avatar", serverId, accountId, revision] as const;
}

export async function fetchAccountAvatarUri(
  source: AvatarSource,
  accountId: string,
): Promise<string | null> {
  const { avatar } = await source.getAccessAccountAvatar(accountId);
  return avatar ? `data:${avatar.mimeType};base64,${avatar.data}` : null;
}

/**
 * The image behind an account's mark, or null while it loads, when the account has none (a null
 * revision) and on hosts without accounts. Only an account with an image costs a request.
 */
export function useAccountAvatarUri(
  serverId: string,
  accountId: string,
  avatarRevision: string | null | undefined,
): string | null {
  const client = useHostRuntimeClient(serverId);
  const daemonAccounts = useHostFeature(serverId, "daemonAccounts");
  const revision = avatarRevision ?? null;
  const query = useFetchQuery({
    queryKey: accountAvatarQueryKey(serverId, accountId, revision ?? ""),
    queryFn: () => {
      // Unreachable while `enabled` holds; the query never runs without a client.
      if (!client) throw new Error("No host client");
      return fetchAccountAvatarUri(client, accountId);
    },
    enabled: revision !== null && daemonAccounts && client !== null,
    dataShape: "value",
    immutableWhen: (uri) => uri !== null,
    retry: 1,
  });
  return revision === null ? null : (query.data ?? null);
}

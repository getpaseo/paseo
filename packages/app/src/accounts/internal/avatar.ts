import type { AccessAccountAvatarGetResponse } from "@getpaseo/client";
import { useHostQuery } from "@/data/host-query";
import { useHostFeature } from "@/runtime/host-features";

/** The part of the host client that serves an account's image. */
export interface AvatarSource {
  getAccessAccountAvatar(accountId: string): Promise<AccessAccountAvatarGetResponse["payload"]>;
}

/** The revision names the image, so a new image is a new entry and an old one is never refetched. */
export function accountAvatarQueryKey(serverId: string, accountId: string, revision: string) {
  return ["account-avatar", serverId, accountId, revision] as const;
}

/** An image as the host served it, with the revision it was at when it did. */
export interface FetchedAvatar {
  uri: string | null;
  revision: string | null;
}

export async function fetchAccountAvatar(
  source: AvatarSource,
  accountId: string,
): Promise<FetchedAvatar> {
  const { avatar, avatarRevision } = await source.getAccessAccountAvatar(accountId);
  return {
    uri: avatar ? `data:${avatar.mimeType};base64,${avatar.data}` : null,
    revision: avatarRevision ?? null,
  };
}

export interface AccountAvatarQueryInput {
  /** Null while the host is not connected. */
  source: AvatarSource | null;
  serverId: string;
  accountId: string;
  /** Null when the account has no image of its own. */
  revision: string | null;
  /** Whether the host serves account images at all. */
  hostHasAccounts: boolean;
}

/** One request per image, shared by every reader of it. Only an account with an image costs one. */
export function accountAvatarQuery(input: AccountAvatarQueryInput) {
  const { source, serverId, accountId, revision } = input;
  return {
    queryKey: accountAvatarQueryKey(serverId, accountId, revision ?? ""),
    queryFn: () => {
      // Unreachable while `enabled` holds; the query never runs without a source.
      if (!source) throw new Error("No host client");
      return fetchAccountAvatar(source, accountId);
    },
    enabled: revision !== null && input.hostHasAccounts && source !== null,
    dataShape: "value" as const,
    // The host answers with whatever image the account has now. One that moved on since this
    // revision was read belongs to a newer key, so it is not kept for this one.
    immutableWhen: (avatar: FetchedAvatar) => avatar.uri !== null && avatar.revision === revision,
    retry: 1,
  };
}

/** The image behind an account's mark, or null while it loads or when the account has none. */
export function useAccountAvatarUri(
  serverId: string,
  accountId: string,
  avatarRevision: string | null | undefined,
): string | null {
  const hostHasAccounts = useHostFeature(serverId, "daemonAccounts");
  const revision = avatarRevision ?? null;
  const query = useHostQuery({
    serverId,
    queryKey: accountAvatarQueryKey(serverId, accountId, revision ?? ""),
    read: (client) => fetchAccountAvatar(client, accountId),
    enabled: revision !== null && hostHasAccounts,
    dataShape: "value",
    // The host answers with whatever image the account has now. One that moved on since this
    // revision was read belongs to a newer key, so it is not kept for this one.
    immutableWhen: (avatar: FetchedAvatar) => avatar.uri !== null && avatar.revision === revision,
    retry: 1,
  });
  return revision === null ? null : (query.data?.uri ?? null);
}

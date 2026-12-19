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
      return fetchAccountAvatarUri(source, accountId);
    },
    enabled: revision !== null && input.hostHasAccounts && source !== null,
    dataShape: "value" as const,
    immutableWhen: (uri: string | null) => uri !== null,
    retry: 1,
  };
}

/** The image behind an account's mark, or null while it loads or when the account has none. */
export function useAccountAvatarUri(
  serverId: string,
  accountId: string,
  avatarRevision: string | null | undefined,
): string | null {
  const source = useHostRuntimeClient(serverId);
  const hostHasAccounts = useHostFeature(serverId, "daemonAccounts");
  const revision = avatarRevision ?? null;
  const query = useFetchQuery(
    accountAvatarQuery({ source, serverId, accountId, revision, hostHasAccounts }),
  );
  return revision === null ? null : (query.data ?? null);
}

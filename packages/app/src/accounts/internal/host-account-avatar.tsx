import { AccountAvatar } from "@/components/account-avatar";
import { useAccountAvatarUri } from "./avatar";

interface HostAccountAvatarProps {
  serverId: string;
  accountId: string;
  label: string;
  avatarRevision: string | null | undefined;
  size?: number;
  testID?: string;
}

/** An account's mark with the image its host holds for it, once that has loaded. */
export function HostAccountAvatar({
  serverId,
  accountId,
  label,
  avatarRevision,
  size,
  testID,
}: HostAccountAvatarProps) {
  const imageUri = useAccountAvatarUri(serverId, accountId, avatarRevision);
  return (
    <AccountAvatar
      accountId={accountId}
      label={label}
      size={size}
      imageUri={imageUri}
      testID={testID}
    />
  );
}

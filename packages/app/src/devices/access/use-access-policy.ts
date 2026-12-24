import type { AccessPolicy } from "@getpaseo/protocol/access";
import { useAccessStatus } from "./internal/use-daemon-access";

/** The host's access policy, or `undefined` until it arrives or when not asked for. */
export function useAccessPolicy(serverId: string, enabled: boolean): AccessPolicy | undefined {
  const { data } = useAccessStatus(serverId, enabled);
  return enabled ? data?.policy : undefined;
}

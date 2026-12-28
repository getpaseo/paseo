import type { SetRelayConfigInput } from "@getpaseo/client";
import type { DaemonRelayStatus } from "@getpaseo/protocol/messages";
import { useCallback } from "react";
import {
  useChangeHostStatus,
  useHostStatus,
  useLiveHostStatus,
  type HostStatus,
} from "./use-host-status";

function selectRelay({ relay }: HostStatus): DaemonRelayStatus {
  if (!relay) throw new Error("Host did not report Relay status");
  return relay;
}

/** The host's relay status, read once and again when the daemon's config changes. */
export function useRelayStatus(serverId: string, enabled: boolean) {
  return useHostStatus({ serverId, select: selectRelay, enabled });
}

/** The same status followed live, for the row that shows it. */
export function useLiveRelayStatus(serverId: string) {
  return useLiveHostStatus({ serverId, select: selectRelay });
}

export interface RelayChange extends SetRelayConfigInput {
  /** The user has seen who the change disconnects. */
  confirmed: boolean;
}

/** Turns Relay on or off, or moves it to another server. Every reader of the status sees the host's answer at once. */
export function useSetRelayConfig(serverId: string) {
  const changeHostStatus = useChangeHostStatus(serverId);
  return useCallback(
    (change: RelayChange) =>
      changeHostStatus(
        (client) => client.setRelayConfig(change),
        ({ relay }) => ({ relay }),
      ),
    [changeHostStatus],
  );
}

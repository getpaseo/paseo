import { useMemo } from "react";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { useHosts } from "@/runtime/host-runtime";
import { orderHostsLocalFirst, type HostProfile } from "@/types/host-connection";

/** Every saved host, the one on this machine first. */
export function useOrderedHosts(): readonly HostProfile[] {
  const hosts = useHosts();
  const localServerId = useLocalDaemonServerId();
  return useMemo(() => orderHostsLocalFirst(hosts, localServerId), [hosts, localServerId]);
}

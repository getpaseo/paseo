import type { LocalDaemonServerIdState } from "@/hooks/use-is-local-daemon";

/**
 * The desktop's own daemon is not a saved connection to throw away, and a refused host cannot say
 * whether it is that daemon. So hold back until the desktop's own record has.
 */
export function canOfferHostRemoval(
  serverId: string,
  localDaemon: LocalDaemonServerIdState,
): boolean {
  return localDaemon.status === "resolved" && serverId.trim() !== localDaemon.serverId;
}

export interface HostRemovalEffects {
  removeHost(serverId: string): Promise<void>;
  /** Whether the desktop app keeps its own daemon running. */
  setDaemonManagement(enabled: boolean): Promise<void>;
  startDaemon(): Promise<void>;
  stopDaemon(): Promise<void>;
}

export interface RemovedHost {
  serverId: string;
  isLocalDaemon: boolean;
  /** The daemon this desktop app started is running now. */
  runsOwnedDaemon: boolean;
}

/**
 * Removes a host from this device. The desktop's own daemon also stops being managed and is
 * stopped. If that or the removal fails, both are put back and the failure is thrown.
 */
export async function removeHostFromDevice(
  host: RemovedHost,
  effects: HostRemovalEffects,
): Promise<void> {
  if (!host.isLocalDaemon) {
    await effects.removeHost(host.serverId);
    return;
  }
  await effects.setDaemonManagement(false);
  let stoppedDaemon = false;
  try {
    if (host.runsOwnedDaemon) {
      await effects.stopDaemon();
      stoppedDaemon = true;
    }
    await effects.removeHost(host.serverId);
  } catch (error) {
    await restoreDaemon(effects, stoppedDaemon);
    throw error;
  }
}

async function restoreDaemon(effects: HostRemovalEffects, restart: boolean): Promise<void> {
  try {
    await effects.setDaemonManagement(true);
    if (restart) await effects.startDaemon();
  } catch (error) {
    // The removal's own failure is the one to report.
    console.error("[RemoveHost] Failed to roll back localhost removal", error);
  }
}

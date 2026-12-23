import { createStore } from "zustand/vanilla";
import type { LocalDaemonServerIdState } from "@/hooks/use-is-local-daemon";

/** What removing one host does to this device. */
export interface HostRemovalPlan {
  serverId: string;
  isLocalDaemon: boolean;
  /** The daemon this desktop app started is running, and is stopped with the removal. */
  stopsOwnedDaemon: boolean;
}

/**
 * Null while the desktop cannot say enough: which host is its own, and for that one, whether it runs
 * the daemon.
 */
export function planHostRemoval(
  serverId: string,
  localDaemon: LocalDaemonServerIdState,
): HostRemovalPlan | null {
  if (localDaemon.status !== "resolved") return null;
  const host = { serverId: serverId.trim() };
  if (host.serverId !== localDaemon.serverId) {
    return { ...host, isLocalDaemon: false, stopsOwnedDaemon: false };
  }
  if (localDaemon.runsOwnedDaemon === null) return null;
  return { ...host, isLocalDaemon: true, stopsOwnedDaemon: localDaemon.runsOwnedDaemon };
}

/**
 * The desktop's own daemon is not a saved connection to throw away, and a refused host cannot say
 * whether it is that daemon. So hold back until the desktop's own record has.
 */
export function canOfferHostRemoval(
  serverId: string,
  localDaemon: LocalDaemonServerIdState,
): boolean {
  return planHostRemoval(serverId, localDaemon)?.isLocalDaemon === false;
}

export interface HostRemovalEffects {
  removeHost(serverId: string): Promise<void>;
  /** Whether the desktop app keeps its own daemon running. */
  setDaemonManagement(enabled: boolean): Promise<void>;
  startDaemon(): Promise<void>;
  stopDaemon(): Promise<void>;
}

/**
 * Removes a host from this device. The desktop's own daemon also stops being managed, and is stopped
 * if the plan says so. If that or the removal fails, both are put back and the failure is thrown.
 */
export async function removeHostFromDevice(
  plan: HostRemovalPlan,
  effects: HostRemovalEffects,
): Promise<void> {
  if (!plan.isLocalDaemon) {
    await effects.removeHost(plan.serverId);
    return;
  }
  await effects.setDaemonManagement(false);
  let stoppedDaemon = false;
  try {
    if (plan.stopsOwnedDaemon) {
      await effects.stopDaemon();
      stoppedDaemon = true;
    }
    await effects.removeHost(plan.serverId);
  } catch (error) {
    await restoreDaemon(effects, stoppedDaemon);
    throw error;
  }
}

/**
 * One host's removal question. What was asked is what `confirm` does, however the desktop's daemon
 * changes in between. While it is being done, the question can be neither changed nor answered again.
 */
export function createHostRemovalPrompt<Plan extends HostRemovalPlan = HostRemovalPlan>() {
  const store = createStore<{ asked: Plan | null; isRemoving: boolean }>(() => ({
    asked: null,
    isRemoving: false,
  }));
  return {
    store,
    ask(plan: Plan | null): void {
      if (plan && !store.getState().isRemoving) store.setState({ asked: plan });
    },
    dismiss(): void {
      if (!store.getState().isRemoving) store.setState({ asked: null });
    },
    /** True once this call has removed the host. Stays asked if it fails, to be tried again. */
    async confirm(effects: HostRemovalEffects): Promise<boolean> {
      const { asked, isRemoving } = store.getState();
      if (!asked || isRemoving) return false;
      store.setState({ isRemoving: true });
      try {
        await removeHostFromDevice(asked, effects);
      } catch (error) {
        store.setState({ isRemoving: false });
        throw error;
      }
      store.setState({ asked: null, isRemoving: false });
      return true;
    },
  };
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

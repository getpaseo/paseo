import { createStore } from "zustand/vanilla";
import type { LocalDaemonServerIdState } from "@/hooks/use-is-local-daemon";

/** What removing one host does to this device. */
export interface HostRemovalPlan {
  serverId: string;
  isLocalDaemon: boolean;
  /** The daemon this desktop app started is running, and is stopped with the removal. */
  stopsOwnedDaemon: boolean;
}

/** What removing one host looks like to the user, and what it would do. */
export interface HostRemovalDecision {
  isLocalDaemon: boolean;
  /** It also tries to revoke the credential this device is signed in with. */
  revokesAccess: boolean;
  stopsOwnedDaemon: boolean;
  /** The user reads it as leaving someone else's host. */
  leaves: boolean;
  /**
   * A refusal can offer it. The desktop's own daemon is not a saved connection to throw away, and a
   * refused host cannot say whether it is that daemon, so only the desktop's record counts.
   */
  canOfferInRefusal: boolean;
  /**
   * What confirming would do. Null while the desktop cannot say enough: which host is its own, and
   * for that one, whether it runs the daemon.
   */
  plan: HostRemovalPlan | null;
}

export interface HostRemovalInput {
  serverId: string;
  localDaemon: LocalDaemonServerIdState;
  isOnline: boolean;
  /** The credential this device is signed in with, when the host has said. */
  credentialId: string | null;
}

export function decideHostRemoval(input: HostRemovalInput): HostRemovalDecision {
  const serverId = input.serverId.trim();
  const localDaemon = input.localDaemon.status === "resolved" ? input.localDaemon : null;
  const isLocalDaemon = localDaemon?.serverId === serverId;
  const revokesAccess = input.isOnline && input.credentialId !== null;
  const stopsOwnedDaemon = isLocalDaemon && localDaemon?.runsOwnedDaemon === true;
  const isUndecided = !localDaemon || (isLocalDaemon && localDaemon.runsOwnedDaemon === null);
  return {
    isLocalDaemon,
    revokesAccess,
    stopsOwnedDaemon,
    leaves: revokesAccess && !isLocalDaemon,
    canOfferInRefusal: localDaemon !== null && !isLocalDaemon,
    plan: isUndecided ? null : { serverId, isLocalDaemon, stopsOwnedDaemon },
  };
}

/** A removal the user is being asked about: what it does, and what they were told about it. */
export interface AskedHostRemoval {
  plan: HostRemovalPlan;
  hostLabel: string;
  revokesAccess: boolean;
  leaves: boolean;
}

/** The question one decision puts to the user. Null while there is nothing it could do. */
export function askHostRemoval(
  decision: HostRemovalDecision,
  hostLabel: string,
): AskedHostRemoval | null {
  const { plan, revokesAccess, leaves } = decision;
  return plan && { plan, hostLabel, revokesAccess, leaves };
}

/** What one host's removal shows: its row, and the question when that is open. */
export interface ShownHostRemoval extends Omit<HostRemovalDecision, "plan"> {
  /** The question open about this host, or null when the user has not asked. */
  question: AskedHostRemoval | null;
  hostLabel: string;
  /** False while the desktop cannot say what removing this host would do. */
  canAsk: boolean;
  isAsking: boolean;
}

/**
 * An open question about this host keeps showing what the user was told, whatever `decision` has
 * become since. One about another host is not this one's.
 */
export function showHostRemoval(
  asked: AskedHostRemoval | null,
  host: { serverId: string; label: string },
  decision: HostRemovalDecision,
): ShownHostRemoval {
  const question = asked?.plan.serverId === host.serverId.trim() ? asked : null;
  return {
    question,
    hostLabel: question?.hostLabel ?? host.label,
    isLocalDaemon: question?.plan.isLocalDaemon ?? decision.isLocalDaemon,
    stopsOwnedDaemon: question?.plan.stopsOwnedDaemon ?? decision.stopsOwnedDaemon,
    revokesAccess: question?.revokesAccess ?? decision.revokesAccess,
    leaves: question?.leaves ?? decision.leaves,
    // An open question stays on screen whatever the desktop reads next.
    canOfferInRefusal: question !== null || decision.canOfferInRefusal,
    canAsk: decision.plan !== null,
    isAsking: question !== null,
  };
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
export function createHostRemovalPrompt() {
  const store = createStore<{ asked: AskedHostRemoval | null; isRemoving: boolean }>(() => ({
    asked: null,
    isRemoving: false,
  }));
  return {
    store,
    ask(removal: AskedHostRemoval | null): void {
      if (removal && !store.getState().isRemoving) store.setState({ asked: removal });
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
        await removeHostFromDevice(asked.plan, effects);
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

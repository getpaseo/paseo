import { useCallback, useState } from "react";

/** Leaving also gives up this device's access on the host; removing only forgets it here. */
export type HostRemovalKind = "leave" | "remove" | "removeLocalhost" | "stopLocalhost";

export interface HostRemovalFacts {
  isConnected: boolean;
  /** The credential this connection signed in with, which only a reachable host can revoke. */
  credentialId: string | null | undefined;
  isLocalDaemon: boolean;
  /** False while the desktop has yet to name its own daemon, which this host may turn out to be. */
  isConfirmedNotLocalDaemon: boolean;
  stopsOwnedDaemon: boolean;
}

type HostRemovalCopy = Record<
  "title" | "hint" | "action" | "confirmTitle" | "confirmMessage",
  string
>;

export const HOST_REMOVAL_COPY = {
  leave: {
    title: "settings.host.daemon.leave.title",
    hint: "settings.host.daemon.leave.hint",
    action: "settings.host.daemon.leave.title",
    confirmTitle: "settings.host.daemon.leave.title",
    confirmMessage: "settings.host.daemon.leave.confirmMessage",
  },
  remove: {
    title: "settings.host.daemon.remove.title",
    hint: "settings.host.daemon.remove.hint",
    action: "settings.host.connections.removeAction",
    confirmTitle: "settings.host.daemon.remove.title",
    confirmMessage: "settings.host.daemon.remove.confirmMessage",
  },
  removeLocalhost: {
    title: "settings.host.daemon.remove.localTitle",
    hint: "settings.host.daemon.remove.hint",
    action: "settings.host.connections.removeAction",
    confirmTitle: "settings.host.daemon.remove.title",
    confirmMessage: "settings.host.daemon.remove.confirmMessage",
  },
  stopLocalhost: {
    title: "settings.host.daemon.remove.localTitle",
    hint: "settings.host.daemon.remove.localHint",
    action: "settings.host.connections.removeAction",
    confirmTitle: "settings.host.daemon.remove.localConfirmTitle",
    confirmMessage: "settings.host.daemon.remove.localConfirmMessage",
  },
} as const satisfies Record<HostRemovalKind, HostRemovalCopy>;

export function selectHostRemovalKind(facts: HostRemovalFacts): HostRemovalKind {
  if (facts.stopsOwnedDaemon) return "stopLocalhost";
  if (facts.isLocalDaemon) return "removeLocalhost";
  if (facts.isConfirmedNotLocalDaemon && facts.isConnected && facts.credentialId) return "leave";
  return "remove";
}

/**
 * The confirmation keeps the wording it opened with: removing the host drops the connection, and
 * with it the grounds for that wording, while the dialog is still up.
 */
export function useHostRemovalConfirmation(facts: HostRemovalFacts) {
  const liveKind = selectHostRemovalKind(facts);
  const [openedKind, setOpenedKind] = useState<HostRemovalKind | null>(null);
  const open = useCallback(() => setOpenedKind(liveKind), [liveKind]);
  const close = useCallback(() => setOpenedKind(null), []);
  return { kind: openedKind ?? liveKind, isOpen: openedKind !== null, open, close };
}

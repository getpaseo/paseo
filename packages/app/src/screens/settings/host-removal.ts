import { useCallback, useState } from "react";

/** Leaving also gives up this device's access on the host; removing only forgets it here. */
export type HostRemovalKind = "leave" | "remove" | "removeLocalhost" | "stopLocalhost";

export interface HostRemovalFacts {
  revokesAccess: boolean;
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
  if (facts.isConfirmedNotLocalDaemon && facts.revokesAccess) return "leave";
  return "remove";
}

/**
 * The open confirmation keeps its wording: removing the host drops the connection, and with it the
 * grounds for that wording, while the dialog is still up. A host that changed before the person
 * confirmed gets the current wording and has to be confirmed again.
 */
export function useHostRemovalConfirmation(facts: HostRemovalFacts) {
  const liveKind = selectHostRemovalKind(facts);
  const [openedKind, setOpenedKind] = useState<HostRemovalKind | null>(null);
  const open = useCallback(() => setOpenedKind(liveKind), [liveKind]);
  const close = useCallback(() => setOpenedKind(null), []);
  /** True when the dialog still says what removing would do. */
  const confirm = useCallback(() => {
    if (openedKind === liveKind) return true;
    setOpenedKind(liveKind);
    return false;
  }, [liveKind, openedKind]);
  return { kind: openedKind ?? liveKind, isOpen: openedKind !== null, open, close, confirm };
}

import { beforeEach, describe, expect, it } from "vitest";
import type { DaemonHelloRejection } from "@getpaseo/client/internal/daemon-client";
import {
  dismissHostRefusalSheet,
  followHostRemovals,
  getActiveRefusalHostServerId,
  openHostRefusalSheet,
  registerActiveRefusalHost,
  resetHostRefusalSheetState,
  resolveHostRefusalSheetTarget,
  setHostRefusalFailed,
  setHostRefusalSubmitting,
  useHostRefusalSheetStore,
  type HostRefusalSnapshotSummary,
} from "./host-refusal-sheet-state";

const PASSWORD_REJECTION: DaemonHelloRejection = {
  reason: "incorrect_password",
  accepts: ["password"],
};

const INVITE_REJECTION: DaemonHelloRejection = {
  reason: "auth_required",
  accepts: ["invite", "password"],
};

const EMPTY_SNAPSHOT: HostRefusalSnapshotSummary = {
  rejection: null,
  episode: 0,
  isOnline: false,
};

function createSavedHosts(serverIds: string[]) {
  let hosts = serverIds.map((serverId) => ({ serverId }));
  const listeners = new Set<() => void>();
  return {
    getHosts: () => hosts,
    subscribeHostList(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    remove(serverId: string) {
      hosts = hosts.filter((host) => host.serverId !== serverId);
      for (const listener of listeners) listener();
    },
  };
}

/** What the sheet shows once nothing is mounted for a host that is gone: its snapshot is empty. */
function resolveWithoutSnapshots() {
  const { manualOpen, submittingServerId, failedAction, dismissedEpisodes } =
    useHostRefusalSheetStore.getState();
  return resolveHostRefusalSheetTarget({
    activeServerId: null,
    activeSnapshot: EMPTY_SNAPSHOT,
    manualOpen,
    manualSnapshot: EMPTY_SNAPSHOT,
    submittingServerId,
    submittingSnapshot: EMPTY_SNAPSHOT,
    failedAction,
    failedSnapshot: EMPTY_SNAPSHOT,
    dismissedEpisodes,
    hasPendingConfirmation: false,
  });
}

describe("host-refusal-sheet-state", () => {
  beforeEach(() => {
    resetHostRefusalSheetState();
  });

  it("auto-pops for the active host when refused and stays quiet when no host is active", () => {
    expect(
      resolveHostRefusalSheetTarget({
        activeServerId: null,
        activeSnapshot: { rejection: PASSWORD_REJECTION, episode: 1 },
        manualOpen: null,
        manualSnapshot: EMPTY_SNAPSHOT,
        submittingServerId: null,
        submittingSnapshot: EMPTY_SNAPSHOT,
        failedAction: null,
        failedSnapshot: EMPTY_SNAPSHOT,
        dismissedEpisodes: {},
        hasPendingConfirmation: false,
      }),
    ).toBeNull();

    expect(
      resolveHostRefusalSheetTarget({
        activeServerId: "srv_active",
        activeSnapshot: { rejection: PASSWORD_REJECTION, episode: 1 },
        manualOpen: null,
        manualSnapshot: EMPTY_SNAPSHOT,
        submittingServerId: null,
        submittingSnapshot: EMPTY_SNAPSHOT,
        failedAction: null,
        failedSnapshot: EMPTY_SNAPSHOT,
        dismissedEpisodes: {},
        hasPendingConfirmation: false,
      }),
    ).toEqual({
      serverId: "srv_active",
      rejection: PASSWORD_REJECTION,
      episode: 1,
      isManual: false,
      preferPassword: false,
      actionErrorMessage: null,
    });
  });

  it("stays dismissed for the same refusal episode and re-pops on a new episode", () => {
    dismissHostRefusalSheet("srv_active", 1);
    const { dismissedEpisodes } = useHostRefusalSheetStore.getState();

    expect(
      resolveHostRefusalSheetTarget({
        activeServerId: "srv_active",
        activeSnapshot: { rejection: PASSWORD_REJECTION, episode: 1 },
        manualOpen: null,
        manualSnapshot: EMPTY_SNAPSHOT,
        submittingServerId: null,
        submittingSnapshot: EMPTY_SNAPSHOT,
        failedAction: null,
        failedSnapshot: EMPTY_SNAPSHOT,
        dismissedEpisodes,
        hasPendingConfirmation: false,
      }),
    ).toBeNull();

    expect(
      resolveHostRefusalSheetTarget({
        activeServerId: "srv_active",
        activeSnapshot: { rejection: PASSWORD_REJECTION, episode: 2 },
        manualOpen: null,
        manualSnapshot: EMPTY_SNAPSHOT,
        submittingServerId: null,
        submittingSnapshot: EMPTY_SNAPSHOT,
        failedAction: null,
        failedSnapshot: EMPTY_SNAPSHOT,
        dismissedEpisodes,
        hasPendingConfirmation: false,
      }),
    ).toEqual({
      serverId: "srv_active",
      rejection: PASSWORD_REJECTION,
      episode: 2,
      isManual: false,
      preferPassword: false,
      actionErrorMessage: null,
    });
  });

  it("never cross-contaminates an online active host when another host has a stale manualOpen and refuses in background", () => {
    openHostRefusalSheet("srv_staging", { episode: 1 });
    const state = useHostRefusalSheetStore.getState();

    expect(
      resolveHostRefusalSheetTarget({
        activeServerId: "srv_local",
        activeSnapshot: EMPTY_SNAPSHOT,
        manualOpen: state.manualOpen,
        manualSnapshot: { rejection: PASSWORD_REJECTION, episode: 3 },
        submittingServerId: null,
        submittingSnapshot: EMPTY_SNAPSHOT,
        failedAction: null,
        failedSnapshot: EMPTY_SNAPSHOT,
        dismissedEpisodes: state.dismissedEpisodes,
        hasPendingConfirmation: false,
      }),
    ).toBeNull();
  });

  it("reopens a dismissed episode when opened explicitly and keeps submitting mounted across transient clears", () => {
    dismissHostRefusalSheet("srv_active", 1);
    openHostRefusalSheet("srv_active", { episode: 1 });
    const state = useHostRefusalSheetStore.getState();

    expect(
      resolveHostRefusalSheetTarget({
        activeServerId: "srv_active",
        activeSnapshot: { rejection: PASSWORD_REJECTION, episode: 1 },
        manualOpen: state.manualOpen,
        manualSnapshot: { rejection: PASSWORD_REJECTION, episode: 1 },
        submittingServerId: null,
        submittingSnapshot: EMPTY_SNAPSHOT,
        failedAction: null,
        failedSnapshot: EMPTY_SNAPSHOT,
        dismissedEpisodes: state.dismissedEpisodes,
        hasPendingConfirmation: false,
      }),
    ).toEqual({
      serverId: "srv_active",
      rejection: PASSWORD_REJECTION,
      episode: 1,
      isManual: true,
      preferPassword: false,
      actionErrorMessage: null,
    });

    setHostRefusalSubmitting("srv_active");
    expect(
      resolveHostRefusalSheetTarget({
        activeServerId: "srv_active",
        activeSnapshot: EMPTY_SNAPSHOT,
        manualOpen: null,
        manualSnapshot: EMPTY_SNAPSHOT,
        submittingServerId: "srv_active",
        submittingSnapshot: { rejection: null, episode: 1 },
        failedAction: null,
        failedSnapshot: EMPTY_SNAPSHOT,
        dismissedEpisodes: state.dismissedEpisodes,
        hasPendingConfirmation: false,
      }),
    ).toEqual({
      serverId: "srv_active",
      rejection: null,
      episode: 1,
      isManual: false,
      preferPassword: false,
      actionErrorMessage: null,
    });
  });

  it("keeps the sheet open with an actionable error after a failed retry or submit and expires once the host recovers", () => {
    setHostRefusalFailed({
      serverId: "srv_active",
      message: "Unable to connect to host",
      rejection: PASSWORD_REJECTION,
      connectionEpoch: 1,
    });
    const { failedAction } = useHostRefusalSheetStore.getState();

    expect(
      resolveHostRefusalSheetTarget({
        activeServerId: "srv_active",
        activeSnapshot: EMPTY_SNAPSHOT,
        manualOpen: null,
        manualSnapshot: EMPTY_SNAPSHOT,
        submittingServerId: null,
        submittingSnapshot: EMPTY_SNAPSHOT,
        failedAction,
        failedSnapshot: { rejection: null, episode: 1, connectionEpoch: 1, isOnline: false },
        dismissedEpisodes: {},
        hasPendingConfirmation: false,
      }),
    ).toEqual({
      serverId: "srv_active",
      rejection: PASSWORD_REJECTION,
      episode: 1,
      isManual: true,
      preferPassword: false,
      actionErrorMessage: "Unable to connect to host",
    });

    // Auto-closes once the host comes back online (connectionEpoch increments to 2).
    expect(
      resolveHostRefusalSheetTarget({
        activeServerId: "srv_active",
        activeSnapshot: { rejection: null, episode: 1, connectionEpoch: 2, isOnline: true },
        manualOpen: null,
        manualSnapshot: EMPTY_SNAPSHOT,
        submittingServerId: null,
        submittingSnapshot: EMPTY_SNAPSHOT,
        failedAction,
        failedSnapshot: { rejection: null, episode: 1, connectionEpoch: 2, isOnline: true },
        dismissedEpisodes: {},
        hasPendingConfirmation: false,
      }),
    ).toBeNull();

    // Even if that host later disconnects normally (still epoch 2, offline, no refusal), the stale
    // failedAction from epoch 1 never reactivates or blocks another host's refusal sheet.
    expect(
      resolveHostRefusalSheetTarget({
        activeServerId: "srv_other",
        activeSnapshot: { rejection: PASSWORD_REJECTION, episode: 1, connectionEpoch: 0 },
        manualOpen: null,
        manualSnapshot: EMPTY_SNAPSHOT,
        submittingServerId: null,
        submittingSnapshot: EMPTY_SNAPSHOT,
        failedAction,
        failedSnapshot: { rejection: null, episode: 1, connectionEpoch: 2, isOnline: false },
        dismissedEpisodes: {},
        hasPendingConfirmation: false,
      }),
    ).toEqual({
      serverId: "srv_other",
      rejection: PASSWORD_REJECTION,
      episode: 1,
      isManual: false,
      preferPassword: false,
      actionErrorMessage: null,
    });

    // Explicitly opening another host's sheet also clears any prior failedAction immediately.
    openHostRefusalSheet("srv_other", { episode: 1 });
    expect(useHostRefusalSheetStore.getState().failedAction).toBeNull();
  });

  it("defers when a HostConfirmationSheet is active and stacks active scopes cleanly", () => {
    const unregisterFirst = registerActiveRefusalHost("srv_local");
    const unregisterSecond = registerActiveRefusalHost("srv_staging");

    expect(getActiveRefusalHostServerId(useHostRefusalSheetStore.getState().activeScopes)).toBe(
      "srv_staging",
    );

    expect(
      resolveHostRefusalSheetTarget({
        activeServerId: "srv_staging",
        activeSnapshot: { rejection: PASSWORD_REJECTION, episode: 1 },
        manualOpen: null,
        manualSnapshot: EMPTY_SNAPSHOT,
        submittingServerId: null,
        submittingSnapshot: EMPTY_SNAPSHOT,
        failedAction: null,
        failedSnapshot: EMPTY_SNAPSHOT,
        dismissedEpisodes: {},
        hasPendingConfirmation: true,
      }),
    ).toBeNull();

    unregisterSecond();
    expect(getActiveRefusalHostServerId(useHostRefusalSheetStore.getState().activeScopes)).toBe(
      "srv_local",
    );
    unregisterFirst();
    expect(
      getActiveRefusalHostServerId(useHostRefusalSheetStore.getState().activeScopes),
    ).toBeNull();
  });

  it("opens on the password form when asked to, and keeps that through a submit", () => {
    // The store supplies both the manual open and the submitting host, as the sheet reads them.
    const resolveFromStore = () => {
      const { manualOpen, submittingServerId } = useHostRefusalSheetStore.getState();
      return resolveHostRefusalSheetTarget({
        activeServerId: null,
        activeSnapshot: EMPTY_SNAPSHOT,
        manualOpen,
        manualSnapshot: { rejection: INVITE_REJECTION, episode: 1 },
        submittingServerId,
        submittingSnapshot: { rejection: INVITE_REJECTION, episode: 1 },
        failedAction: null,
        failedSnapshot: EMPTY_SNAPSHOT,
        dismissedEpisodes: {},
        hasPendingConfirmation: false,
      });
    };

    openHostRefusalSheet("srv_invite", { episode: 1, preferPassword: true });
    expect(resolveFromStore()).toMatchObject({ serverId: "srv_invite", preferPassword: true });

    setHostRefusalSubmitting("srv_invite");
    expect(useHostRefusalSheetStore.getState().submittingServerId).toBe("srv_invite");
    expect(resolveFromStore()).toMatchObject({
      serverId: "srv_invite",
      isManual: true,
      preferPassword: true,
    });
    setHostRefusalSubmitting(null);

    openHostRefusalSheet("srv_invite", { episode: 1 });
    expect(resolveFromStore()).toMatchObject({ serverId: "srv_invite", preferPassword: false });
  });

  it("leaves no sheet behind when a host that failed before ever connecting is removed", () => {
    const saved = createSavedHosts(["srv_removed", "srv_kept"]);
    const stop = followHostRemovals(saved);
    dismissHostRefusalSheet("srv_kept", 3);
    dismissHostRefusalSheet("srv_removed", 1);
    setHostRefusalFailed({
      serverId: "srv_removed",
      message: "Unable to connect to host",
      rejection: PASSWORD_REJECTION,
      connectionEpoch: 0,
    });
    expect(resolveWithoutSnapshots()).toMatchObject({ serverId: "srv_removed" });

    saved.remove("srv_removed");

    expect(resolveWithoutSnapshots()).toBeNull();
    expect(useHostRefusalSheetStore.getState()).toEqual({
      activeScopes: [],
      manualOpen: null,
      submittingServerId: null,
      failedAction: null,
      dismissedEpisodes: { srv_kept: 3 },
    });
    stop();
  });

  it("drops a removed host's open request and pending submit, and keeps another host's", () => {
    const saved = createSavedHosts(["srv_removed", "srv_kept", "srv_other"]);
    const stop = followHostRemovals(saved);
    openHostRefusalSheet("srv_removed", { episode: 1 });
    setHostRefusalSubmitting("srv_removed");

    saved.remove("srv_removed");

    expect(useHostRefusalSheetStore.getState()).toEqual({
      activeScopes: [],
      manualOpen: null,
      submittingServerId: null,
      failedAction: null,
      dismissedEpisodes: {},
    });

    openHostRefusalSheet("srv_kept", { episode: 2 });
    saved.remove("srv_other");
    expect(useHostRefusalSheetStore.getState().manualOpen).toEqual({
      serverId: "srv_kept",
      episode: 2,
      preferPassword: false,
    });
    stop();
  });
});

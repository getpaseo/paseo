import { beforeEach, describe, expect, it } from "vitest";
import type { DaemonHelloRejection } from "@getpaseo/client/internal/daemon-client";
import {
  dismissHostRefusalSheet,
  forgetHostRefusal,
  getActiveRefusalHostServerId,
  openHostRefusalSheet,
  registerActiveRefusalHost,
  resetHostRefusalSheetState,
  resolveHostRefusalSheetTarget,
  setHostRefusalFailed,
  setHostRefusalSubmitting,
  toRefusalSnapshotSummary,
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

  it("closes when a host that failed to reconnect is removed, and stays closed once re-paired", () => {
    // What the sheet reads for the failed host, given what the runtime has for it.
    const resolveFailed = (snapshot: HostRefusalSnapshotSummary) => {
      const { failedAction, manualOpen, dismissedEpisodes } = useHostRefusalSheetStore.getState();
      return resolveHostRefusalSheetTarget({
        activeServerId: null,
        activeSnapshot: EMPTY_SNAPSHOT,
        manualOpen,
        manualSnapshot: snapshot,
        submittingServerId: null,
        submittingSnapshot: EMPTY_SNAPSHOT,
        failedAction,
        failedSnapshot: snapshot,
        dismissedEpisodes,
        hasPendingConfirmation: false,
      });
    };

    // Refused before it ever connected, then Retry failed.
    openHostRefusalSheet("srv_gone", { episode: 1 });
    setHostRefusalFailed({
      serverId: "srv_gone",
      message: "Unable to connect to host",
      rejection: PASSWORD_REJECTION,
      connectionEpoch: 0,
    });

    // Removed: the runtime no longer has a snapshot for it.
    expect(resolveFailed(toRefusalSnapshotSummary(undefined))).toBeNull();

    // Paired again: a new host starts offline, and the old failure must not come back.
    forgetHostRefusal(" srv_gone ");
    expect(
      resolveFailed({ rejection: null, episode: 0, connectionEpoch: 0, isOnline: false }),
    ).toBeNull();
  });

  it("forgets a removed host's dismissal, and only that host's", () => {
    dismissHostRefusalSheet("srv_kept", 1);
    dismissHostRefusalSheet("srv_gone", 2);

    forgetHostRefusal("srv_gone");

    expect(useHostRefusalSheetStore.getState().dismissedEpisodes).toEqual({ srv_kept: 1 });
  });

  it("closes a removed host's open sheet, and leaves another host's open", () => {
    openHostRefusalSheet("srv_kept", { episode: 1 });
    forgetHostRefusal("srv_gone");
    expect(useHostRefusalSheetStore.getState().manualOpen?.serverId).toBe("srv_kept");

    forgetHostRefusal("srv_kept");
    expect(useHostRefusalSheetStore.getState().manualOpen).toBeNull();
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
});

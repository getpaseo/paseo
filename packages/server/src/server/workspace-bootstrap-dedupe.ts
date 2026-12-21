import type { WorkspaceDescriptorPayload } from "@getpaseo/protocol/messages";

/**
 * Pure dedupe decision for the bootstrap flush.
 *
 * During the bootstrap window the session buffers workspace updates that
 * race with the initial `fetch_workspaces_response`. The flush step decides
 * which buffered updates still carry new information and which are
 * redundant with what the client just received in the snapshot.
 *
 * Returns `true` (emit) when ANY of:
 *   - the status changed from the snapshot
 *   - the waitingOn count changed (a counted job ended or started without
 *     moving the status or its entry time)
 *   - eligibility for marking the workspace unread changed
 *   - the heartbeat count changed (heartbeats never move the status)
 *   - the statusEnteredAt changed from the snapshot (including the
 *     null↔value transition that the unmask case produces)
 *   - the update's activityAtMs is strictly newer than the snapshot's
 *   - the snapshot has no activityAtMs and the update has one (new activity
 *     where there was none)
 *
 * Returns `false` (drop) when the status pair is unchanged AND the update
 * is not strictly newer than the snapshot in activity. The both-null
 * activity case falls through to drop — there is genuinely no new info.
 */
export interface BootstrapUpdateSnapshot {
  status: string;
  statusEnteredAt: string | null;
  activityAtMs: number | null;
  /** What the workspace waits on; absent from a daemon-less snapshot means none. */
  waitingOn?: number;
  /** The workspace's active heartbeats; absent means none. */
  heartbeatCount?: number;
  hasReadAgent?: boolean;
}

export function bootstrapUpdateSnapshot(
  workspace: Pick<
    WorkspaceDescriptorPayload,
    "status" | "statusEnteredAt" | "activityAt" | "waitingOn" | "heartbeatCount" | "hasReadAgent"
  >,
): BootstrapUpdateSnapshot {
  const activity = workspace.activityAt ? Date.parse(workspace.activityAt) : null;
  return {
    status: workspace.status,
    statusEnteredAt: workspace.statusEnteredAt ?? null,
    activityAtMs: Number.isNaN(activity) ? null : activity,
    waitingOn: workspace.waitingOn,
    heartbeatCount: workspace.heartbeatCount,
    hasReadAgent: workspace.hasReadAgent,
  };
}

export interface BootstrapUpdateCheckInput {
  /** Snapshot captured from the fetch_workspaces_response. `null` means
   * the workspace was not in the snapshot (first-time subscription). */
  snapshot: BootstrapUpdateSnapshot | null;
  /** Pending update buffered during the bootstrap window. */
  update: BootstrapUpdateSnapshot;
}

export function shouldEmitPendingBootstrapUpdate(input: BootstrapUpdateCheckInput): boolean {
  const { snapshot, update } = input;
  if (!snapshot) {
    return true;
  }

  if (snapshot.status !== update.status) {
    return true;
  }

  if (snapshot.hasReadAgent !== update.hasReadAgent) return true;
  if ((snapshot.waitingOn ?? 0) !== (update.waitingOn ?? 0)) {
    return true;
  }

  if ((snapshot.heartbeatCount ?? 0) !== (update.heartbeatCount ?? 0)) {
    return true;
  }

  const snapshotEnteredAt = snapshot.statusEnteredAt ?? null;
  const updateEnteredAt = update.statusEnteredAt ?? null;
  if (snapshotEnteredAt !== updateEnteredAt) {
    return true;
  }

  // Status pair is unchanged. The only remaining signal is activity.
  if (update.activityAtMs === null) {
    return false;
  }
  if (snapshot.activityAtMs === null) {
    return true;
  }
  return update.activityAtMs > snapshot.activityAtMs;
}

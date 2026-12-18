import { resolve } from "node:path";

import type { WorkspaceArchiveWarning } from "@getpaseo/protocol/messages";

import { getRelativePathInsideRoot, normalizePathForIdentity } from "../utils/path.js";
import {
  type ArchivedWorkspaceResult,
  type ArchiveResult,
  WorkspaceArchiveCanceledError,
} from "./workspace-archive-service.js";

export type WorkspaceArchiveOutcome =
  | { kind: "archived"; result: ArchivedWorkspaceResult }
  | { kind: "blocked"; warnings: WorkspaceArchiveWarning[] }
  | { kind: "canceled"; archivedAt: string };

export interface WorkspaceArchiveUndoInput {
  archivedAt?: string;
}

interface PendingArchive {
  controller: AbortController;
  done: Promise<WorkspaceArchiveOutcome>;
}

export type PendingRecoveryWaitResult = "none" | "settled" | "queued";

type LaneEntry =
  | ({ kind: "archiving"; force: boolean } & PendingArchive)
  | {
      kind: "restoring";
      pendingArchive: PendingArchive | null;
      supersededBy: Promise<void> | null;
      done: Promise<void>;
    }
  | {
      kind: "undoing";
      pendingArchive: PendingArchive | null;
      done: Promise<void>;
    };

/**
 * Daemon-wide coordinator for workspace archive, undo, and restore operations.
 *
 * Per-workspace lanes:
 * - An archive while one runs joins it if both requests use the same removal policy.
 * - An undo while an archive runs (including when a restore queued behind it) aborts the archive,
 *   waits for it to stop, then restores.
 * - A restore while an archive runs waits for the archive without aborting it, then restores.
 * - An archive while an undo or restore runs waits for it, then archives.
 * - A duplicate undo or restore while recovery runs joins it.
 *
 * Per-checkout gates:
 * - Any archive or recovery mutating the same backing checkout directory (including CLI worktree
 *   archives covering multiple workspace records, background auto-archives, and sibling workspaces
 *   sharing one checkout) serializes through `withCheckout` so a restore cannot inspect or unarchive
 *   a checkout while an archive is still deleting it.
 * - Lock order is strictly workspace lane -> checkout gate, preventing deadlocks.
 */
export class WorkspaceArchiveOperations {
  private readonly lanes = new Map<string, LaneEntry>();
  private readonly activeBackingGates = new Set<{ key: string; gate: Promise<void> }>();

  // Project removal can overlap a checkout-scoped archive of the same workspace.
  private readonly archiving = new Map<string, { startedAt: string; count: number }>();

  // Provider calls can re-enter this checkout through lifecycle hooks. Only registration
  // and final rollback need the backing gate. The first successful user keeps the record.
  private readonly pendingImports = new Map<
    string,
    { users: number; rollback: () => Promise<void> }
  >();

  importsForCheckout(key: string) {
    return {
      reserveImport: (workspaceId: string, rollback?: () => Promise<void>) =>
        this.reserveImport(key, workspaceId, rollback),
      keepWorkspace: (workspaceId: string) => this.pendingImports.delete(workspaceId),
    };
  }

  private reserveImport(key: string, workspaceId: string, rollback?: () => Promise<void>) {
    if (rollback) this.pendingImports.set(workspaceId, { users: 0, rollback });
    const pending = this.pendingImports.get(workspaceId);
    if (pending) pending.users++;

    return async <T>(run: () => Promise<T>): Promise<T> => {
      if (!pending) return run();
      try {
        const value = await run();
        this.pendingImports.delete(workspaceId);
        return value;
      } catch (error) {
        await this.withBacking(key, async () => {
          if (this.pendingImports.get(workspaceId) !== pending) return;
          pending.users--;
          if (pending.users > 0) return;
          this.pendingImports.delete(workspaceId);
          await pending.rollback();
        });
        throw error;
      }
    };
  }

  getArchivingAt(workspaceId: string): string | null {
    return this.archiving.get(workspaceId)?.startedAt ?? null;
  }

  markArchiving(workspaceIds: Iterable<string>, startedAt: string): void {
    for (const id of workspaceIds) {
      const current = this.archiving.get(id);
      if (current) current.count += 1;
      else this.archiving.set(id, { startedAt, count: 1 });
    }
  }

  clearArchiving(workspaceIds: Iterable<string>): void {
    for (const id of workspaceIds) {
      const current = this.archiving.get(id);
      if (!current) continue;
      current.count -= 1;
      if (current.count === 0) this.archiving.delete(id);
    }
  }

  archive(
    workspaceId: string,
    run: (signal: AbortSignal) => Promise<ArchiveResult>,
    force = false,
  ): Promise<WorkspaceArchiveOutcome> {
    const current = this.lanes.get(workspaceId);
    if (current?.kind === "archiving") {
      if (current.force === force) return current.done;
      return Promise.reject(
        new Error("An archive with different force settings is already running."),
      );
    }
    const controller = new AbortController();
    const done = (async (): Promise<WorkspaceArchiveOutcome> => {
      await settled(current?.done);
      try {
        const result = await run(controller.signal);
        if (result.status === "blocked") {
          return { kind: "blocked", warnings: result.warnings };
        }
        return { kind: "archived", result };
      } catch (error) {
        if (!(error instanceof WorkspaceArchiveCanceledError)) throw error;
        return { kind: "canceled", archivedAt: error.archivedAt };
      }
    })();
    this.claim(workspaceId, { kind: "archiving", force, controller, done });
    return done;
  }

  undo(
    workspaceId: string,
    restore: (input: WorkspaceArchiveUndoInput) => Promise<void>,
  ): Promise<void> {
    const current = this.lanes.get(workspaceId);
    if (current?.kind === "undoing") {
      return current.done;
    }
    if (current?.kind === "restoring" && current.pendingArchive === null) {
      return current.done;
    }
    let pendingArchive: PendingArchive | null = null;
    if (current?.kind === "archiving") {
      pendingArchive = { controller: current.controller, done: current.done };
    } else if (current?.kind === "restoring") {
      pendingArchive = current.pendingArchive;
    }
    pendingArchive?.controller.abort();
    const entry: Extract<LaneEntry, { kind: "undoing" }> = {
      kind: "undoing",
      pendingArchive,
      done: Promise.resolve(),
    };
    entry.done = (async () => {
      const outcome = pendingArchive ? await pendingArchive.done.catch(() => undefined) : undefined;
      entry.pendingArchive = null;
      await restore({ archivedAt: outcome?.kind === "canceled" ? outcome.archivedAt : undefined });
    })();
    if (current?.kind === "restoring") {
      current.supersededBy = entry.done;
    }
    this.claim(workspaceId, entry);
    return entry.done;
  }

  /**
   * Run a workspace recovery restore on the per-workspace lane so concurrent restores
   * across daemon sessions share one outcome and wait for checkout + validation to settle.
   * When queued behind an in-flight archive, the archive stays cancelable by a subsequent undo.
   */
  restore(workspaceId: string, run: () => Promise<void>): Promise<void> {
    const current = this.lanes.get(workspaceId);
    if (current?.kind === "undoing" || current?.kind === "restoring") {
      return current.done;
    }
    const pendingArchive: PendingArchive | null =
      current?.kind === "archiving" ? { controller: current.controller, done: current.done } : null;
    const entry: Extract<LaneEntry, { kind: "restoring" }> = {
      kind: "restoring",
      pendingArchive,
      supersededBy: null,
      done: Promise.resolve(),
    };
    entry.done = (async () => {
      if (pendingArchive) {
        await settled(pendingArchive.done);
        entry.pendingArchive = null;
        if (entry.supersededBy) {
          await entry.supersededBy;
          return;
        }
      } else {
        await settled(current?.done);
      }
      await run();
    })();
    this.claim(workspaceId, entry);
    return entry.done;
  }

  /**
   * Read-only wait for any actively running `undo` or `restore` on this workspace to settle.
   * - `"none"`: no recovery was in flight.
   * - `"settled"`: an active recovery finished.
   * - `"queued"`: a recovery is queued behind an in-flight archive (e.g. running teardown) and
   *   cannot settle until that archive finishes; callers inspecting safety should inspect the
   *   current persisted record without blocking on the prior archive.
   */
  async waitForPendingRecovery(workspaceId: string): Promise<PendingRecoveryWaitResult> {
    let waited = false;
    while (true) {
      const current = this.lanes.get(workspaceId);
      if (current?.kind !== "undoing" && current?.kind !== "restoring") {
        return waited ? "settled" : "none";
      }
      if (current.pendingArchive !== null) {
        return "queued";
      }
      waited = true;
      await settled(current.done);
    }
  }

  /**
   * Serialize mutations touching the same or overlapping (ancestor/descendant) backing identity
   * across all daemon callers (UI archive, CLI worktree archive, background auto-archive, undo,
   * and recovery restore). Waiting only on already-registered overlapping gates keeps the wait
   * graph strictly acyclic (deadlock-free).
   */
  withBacking<T>(backingKey: string, run: () => Promise<T>): Promise<T> {
    const key = backingKey;
    const waitFor: Promise<void>[] = [];
    for (const active of this.activeBackingGates) {
      if (backingKeysOverlap(active.key, key)) {
        waitFor.push(active.gate);
      }
    }
    let release!: () => void;
    const current = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    const gate =
      waitFor.length > 0 ? Promise.all(waitFor.map(settled)).then(() => current) : current;
    const entry = { key, gate };
    this.activeBackingGates.add(entry);
    const cleanup = () => {
      this.activeBackingGates.delete(entry);
    };
    void gate.then(cleanup, cleanup);

    return (async () => {
      if (waitFor.length > 0) {
        await Promise.all(waitFor.map(settled));
      }
      try {
        return await run();
      } finally {
        release();
      }
    })();
  }

  /**
   * Serialize mutations touching the same backing checkout directory across all daemon callers
   * (UI archive, CLI worktree archive, background auto-archive, undo, and recovery restore).
   */
  withCheckout<T>(checkoutPath: string, run: () => Promise<T>): Promise<T> {
    return this.withBacking(normalizePathForIdentity(resolve(checkoutPath)), run);
  }

  private claim(workspaceId: string, entry: LaneEntry): void {
    this.lanes.set(workspaceId, entry);
    const release = () => {
      if (this.lanes.get(workspaceId) === entry) this.lanes.delete(workspaceId);
    };
    void (entry.done as Promise<unknown>).then(release, release);
  }
}

function backingKeysOverlap(left: string, right: string): boolean {
  return (
    left === right ||
    getRelativePathInsideRoot(left, right) !== null ||
    getRelativePathInsideRoot(right, left) !== null
  );
}

async function settled(promise: Promise<unknown> | undefined): Promise<void> {
  if (!promise) return;
  try {
    await promise;
  } catch {
    // The earlier request reports its own failure; this one only waits for the lane.
  }
}

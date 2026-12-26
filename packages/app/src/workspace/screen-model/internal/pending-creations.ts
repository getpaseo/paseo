import type { TerminalProfile } from "@getpaseo/protocol/messages";
import { createTerminalId } from "@getpaseo/protocol/terminal-id";
import type { WorkspaceRef } from "@/workspace/ref";
import { toErrorMessage } from "@/utils/error-messages";
import type {
  WorkspaceCreatedTerminal,
  WorkspaceHostPort,
  WorkspaceTerminalNotice,
  WorkspaceTerminalTarget,
} from "./host";
import { createObserverSlot } from "./observer-slot";
import { createSubscribers, type Readable } from "./readable";

type PendingCreationPhase =
  | { phase: "waiting" }
  /** `isCancelled`: the host is creating it, and its terminal is stopped instead of shown. */
  | { phase: "creating"; isCancelled: boolean }
  | { phase: "failed"; failure: TerminalCreateFailure };

/** A creation this app started that the terminal list does not show yet. */
export type PendingCreation = {
  /**
   * Names the creation. Modern hosts use this `trm_` id directly; legacy hosts without
   * `terminalCreateWithId` pick their own id when they answer. A script's is the terminal id the
   * host started.
   */
  terminalId: string;
  /** The launch profile's name or script's name, or null to show the localized default label. */
  label: string | null;
} & PendingCreationPhase;

export interface PendingCreationsState {
  /** The ids of every pending creation. Tab reconcile neither closes nor adds their tabs. */
  pendingTerminalIds: ReadonlySet<string>;
  /**
   * A requested terminal is waiting or being created on an older host without
   * `terminalCreateWithId`, where only the host knows the id. Modern hosts never set this.
   * COMPAT(terminalCreateWithId): added in v0.23.0, remove after 2027-06-26 once all hosts support it.
   */
  hasActivePendingTerminalCreate: boolean;
}

/** What the mounted screen knows that decides whether a terminal can be created now. */
export interface TerminalCreateConditions {
  /**
   * The directory to create in, when the screen can create a terminal now: the route is focused,
   * the host is connected and the workspace has a directory. Null otherwise.
   */
  readyDirectory: string | null;
  /** Workspaces are hydrated and this one has no directory, so a waiting create can never run. */
  directoryUnavailable: boolean;
}

export type TerminalCreateFailure = Extract<
  WorkspaceTerminalNotice,
  { kind: "failed" | "directoryUnavailable" }
>;

export interface TerminalCreationRequest {
  profile?: TerminalProfile;
  /**
   * True when the host supports client-chosen `terminalId` (`terminalCreateWithId`).
   * COMPAT(terminalCreateWithId): added in v0.23.0, remove legacy branch after 2027-06-26.
   */
  useClientId?: boolean;
  /** The host started the terminal. The creation is still pending while this runs. */
  onCreated(hostTerminalId: string): void;
  /** The creation moved to "failed". It stays there until it is retried or cancelled. */
  onFailed(failure: TerminalCreateFailure, terminalId: string): void;
}

/** The terminal creations of one workspace, as the mounted screen and commands use them. */
export interface PendingCreations extends Readable<PendingCreationsState> {
  /**
   * Reports the conditions of the mounted screen and runs the waiting creations they allow.
   * Nothing runs without an observer, so a waiting creation waits until a screen observes again.
   * Returns the function that stops observing.
   */
  observe(conditions: TerminalCreateConditions): () => void;
  /**
   * Creates a terminal now, or once the conditions allow it, and returns the creation's id.
   * On legacy hosts (`useClientId !== true`), returns null while another legacy creation is active.
   */
  start(request: TerminalCreationRequest): string | null;
  /** The same object until the creation changes. Null once the terminal is no longer pending. */
  get(terminalId: string): PendingCreation | null;
  /** Runs a failed creation again. */
  retry(terminalId: string): void;
  /**
   * Gives up a creation. One the host has not been asked for is forgotten at once. One the host is
   * creating, or may have started before a disconnect, has its terminal stopped once confirmed.
   */
  cancel(terminalId: string): void;
}

export interface PendingCreationsOwner extends PendingCreations {
  /** Holds a terminal the host started for a script until the terminal list shows it. */
  trackScriptTerminal(input: { terminalId: string; label: string; listedAt: number }): void;
  /**
   * Updates the latest live terminal ids from the host. Settles script terminals and any
   * client-id creation waiting on the terminal list (e.g. after `terminal_id_in_use` or reconnect).
   */
  observeTerminalList(list: { liveIds: readonly string[]; listedAt: number }): void;
  /** Drops what was never sent to the host. Creations already sent still finish. */
  dispose(): void;
}

type RequestPhase =
  | { phase: "waiting"; sentToHost: boolean }
  | { phase: "creating"; isCancelled: boolean }
  | {
      phase: "awaitingList";
      isCancelled: boolean;
      /** True when a refresh should run once the host is online to confirm whether it spawned. */
      needsRefresh: boolean;
      /** When non-null, a fresh list after this timestamp without the id proves it never spawned. */
      dropIfAbsentAfter: number | null;
    }
  | { phase: "failed"; failure: TerminalCreateFailure };

type Entry =
  | {
      source: "request";
      hasClientId: boolean;
      phase: RequestPhase;
      creation: PendingCreation;
      request: TerminalCreationRequest;
    }
  /** `listedAt` is that of the terminal list that did not contain the terminal yet. */
  | { source: "script"; creation: PendingCreation; listedAt: number };

const INITIAL_STATE: PendingCreationsState = {
  pendingTerminalIds: new Set(),
  hasActivePendingTerminalCreate: false,
};

function toPublicPhase(phase: RequestPhase): PendingCreationPhase {
  switch (phase.phase) {
    case "waiting":
      return { phase: "waiting" };
    case "creating":
    case "awaitingList":
      return { phase: "creating", isCancelled: phase.isCancelled };
    case "failed":
      return { phase: "failed", failure: phase.failure };
  }
}

/**
 * The pending creations of one workspace. Each create carries the directory and workspace it
 * targets, so its result lands in that workspace whatever the screen shows when the host answers.
 */
export function createPendingCreations(
  workspace: WorkspaceRef,
  host: WorkspaceHostPort,
): PendingCreationsOwner {
  const { serverId, workspaceId } = workspace;
  const subscribers = createSubscribers();
  const entries = new Map<string, Entry>();
  /**
   * Client-id terminals the host just created that `observeTerminalList` has not reported yet.
   * Keeps `pendingTerminalIds` protecting their tabs across React Query's async observer delivery.
   */
  const recentlyCreated = new Map<string, number>();
  const observer = createObserverSlot<TerminalCreateConditions>();
  const stoppingIds = new Set<string>();
  let latestLiveIds: ReadonlySet<string> = new Set();
  let latestListedAt = 0;
  let state = INITIAL_STATE;
  let isDisposed = false;

  // COMPAT(terminalCreateWithId): added in v0.23.0, remove after 2027-06-26 once all hosts support it.
  function hasActiveLegacyRequest(): boolean {
    return Array.from(entries.values()).some(
      (entry) => entry.source === "request" && !entry.hasClientId && entry.phase.phase !== "failed",
    );
  }

  /** Legacy hosts pick the id on the server, so only one legacy create can run at a time. */
  function canRunRequest(hasClientId: boolean): boolean {
    if (isDisposed) {
      return false;
    }
    return hasClientId || !hasActiveLegacyRequest();
  }

  function publish(): void {
    const pendingTerminalIds = new Set(entries.keys());
    for (const terminalId of recentlyCreated.keys()) {
      pendingTerminalIds.add(terminalId);
    }
    state = {
      pendingTerminalIds,
      hasActivePendingTerminalCreate: hasActiveLegacyRequest(),
    };
    subscribers.notify();
  }

  function setRequestPhase(terminalId: string, phase: RequestPhase): void {
    const entry = entries.get(terminalId);
    if (entry?.source !== "request") {
      return;
    }
    entries.set(terminalId, {
      ...entry,
      phase,
      creation: { terminalId, label: entry.creation.label, ...toPublicPhase(phase) },
    });
    publish();
  }

  function remove(terminalId: string): void {
    if (entries.delete(terminalId)) {
      publish();
    }
  }

  function isCancelled(terminalId: string): boolean {
    const creation = entries.get(terminalId)?.creation;
    return creation?.phase === "creating" && creation.isCancelled;
  }

  /** Stays pending until the host answers, so reconcile does not bring the terminal's tab back. */
  async function stopCancelled(terminalId: string, hostTerminalId: string): Promise<void> {
    if (stoppingIds.has(terminalId)) {
      return;
    }
    stoppingIds.add(terminalId);
    try {
      await host.terminals.kill({ serverId, terminalId: hostTerminalId });
    } catch (error) {
      host.terminals.notify({ kind: "failed", reason: toErrorMessage(error) });
    } finally {
      stoppingIds.delete(terminalId);
      remove(terminalId);
    }
  }

  /** Single settlement path for created, in-use, and terminal-list confirmations. */
  function settle(
    terminalId: string,
    created?: { target: WorkspaceTerminalTarget; terminal: WorkspaceCreatedTerminal },
  ): void {
    const entry = entries.get(terminalId);
    if (entry?.source !== "request") {
      return;
    }
    const hostTerminalId = created?.terminal.id ?? terminalId;
    if (isCancelled(terminalId)) {
      void stopCancelled(terminalId, hostTerminalId);
      return;
    }
    if (created) {
      host.terminals.cacheCreated({ ...created.target, terminal: created.terminal });
    }
    entry.request.onCreated(hostTerminalId);
    if (entry.hasClientId && !latestLiveIds.has(hostTerminalId)) {
      recentlyCreated.set(hostTerminalId, latestListedAt);
    }
    entries.delete(terminalId);
    publish();
  }

  function fail(terminalId: string, failure: TerminalCreateFailure): void {
    const entry = entries.get(terminalId);
    if (entry?.source !== "request") {
      return;
    }
    if (isCancelled(terminalId)) {
      remove(terminalId);
      return;
    }
    setRequestPhase(terminalId, { phase: "failed", failure });
    entry.request.onFailed(failure, terminalId);
  }

  function handleInUse(terminalId: string, target: WorkspaceTerminalTarget): void {
    const entry = entries.get(terminalId);
    if (entry?.source !== "request") {
      return;
    }
    if (latestLiveIds.has(terminalId)) {
      settle(terminalId);
      return;
    }
    // `terminal_id_in_use` can mean an earlier create with this id is still running on the host
    // (e.g. after timeout or worker reconnect). Keep terminalId protected until terminalList shows it.
    setRequestPhase(terminalId, {
      phase: "awaitingList",
      isCancelled: isCancelled(terminalId),
      needsRefresh: false,
      dropIfAbsentAfter: null,
    });
    host.terminals.refreshTerminals({
      serverId: target.serverId,
      workspaceId: target.workspaceId,
      directory: target.directory,
    });
  }

  async function create(
    terminalId: string,
    hasClientId: boolean,
    request: TerminalCreationRequest,
    directory: string,
  ): Promise<void> {
    const target = { serverId, workspaceId, directory };
    setRequestPhase(terminalId, { phase: "creating", isCancelled: false });
    try {
      const result = await host.terminals.create({
        ...target,
        ...(hasClientId ? { terminalId } : {}),
        ...(request.profile ? { profile: request.profile } : {}),
      });
      switch (result.kind) {
        case "created":
          settle(terminalId, { target, terminal: result.terminal });
          return;
        case "connectionLost":
          if (isCancelled(terminalId)) {
            if (hasClientId) {
              // The host may still have spawned the PTY before the socket dropped. Keep the
              // cancelled id protected until a post-reconnect list confirms or stops it.
              setRequestPhase(terminalId, {
                phase: "awaitingList",
                isCancelled: true,
                needsRefresh: true,
                dropIfAbsentAfter: null,
              });
            } else {
              remove(terminalId);
            }
            return;
          }
          // Wait for the host to reconnect; `observe` will re-run waiting creations once online.
          setRequestPhase(terminalId, { phase: "waiting", sentToHost: hasClientId });
          return;
        case "inUse":
          handleInUse(terminalId, target);
          return;
        case "failed":
          fail(terminalId, { kind: "failed", reason: result.reason });
          return;
        case "empty":
          remove(terminalId);
          return;
      }
    } catch (error) {
      fail(terminalId, { kind: "failed", reason: toErrorMessage(error) });
    }
  }

  function run(terminalId: string): void {
    const entry = entries.get(terminalId);
    if (entry?.source !== "request") {
      return;
    }
    if (
      entry.hasClientId &&
      latestLiveIds.has(terminalId) &&
      (entry.phase.phase === "waiting" || entry.phase.phase === "awaitingList")
    ) {
      settle(terminalId);
      return;
    }
    const conditions = observer.current();
    if (entry.phase.phase === "awaitingList") {
      if (entry.phase.needsRefresh && conditions?.readyDirectory) {
        setRequestPhase(terminalId, {
          ...entry.phase,
          needsRefresh: false,
          dropIfAbsentAfter: latestListedAt,
        });
        host.terminals.refreshTerminals({
          serverId,
          workspaceId,
          directory: conditions.readyDirectory,
        });
      }
      return;
    }
    if (entry.phase.phase !== "waiting") {
      return;
    }
    if (conditions?.readyDirectory) {
      void create(terminalId, entry.hasClientId, entry.request, conditions.readyDirectory);
    } else if (conditions?.directoryUnavailable) {
      fail(terminalId, { kind: "directoryUnavailable" });
    }
  }

  function add(entry: Entry): void {
    entries.set(entry.creation.terminalId, entry);
    publish();
  }

  return {
    getSnapshot: () => state,
    subscribe: subscribers.subscribe,
    observe(conditions) {
      if (isDisposed) {
        return () => {};
      }
      const release = observer.observe(conditions);
      for (const terminalId of Array.from(entries.keys())) {
        run(terminalId);
      }
      return release;
    },
    start(request) {
      const hasClientId = request.useClientId === true;
      if (!canRunRequest(hasClientId)) {
        return null;
      }
      const terminalId = createTerminalId();
      const label = request.profile?.name.trim() || null;
      const phase: RequestPhase = { phase: "waiting", sentToHost: false };
      add({
        source: "request",
        hasClientId,
        phase,
        request,
        creation: { terminalId, label, ...toPublicPhase(phase) },
      });
      run(terminalId);
      return terminalId;
    },
    get: (terminalId) => entries.get(terminalId)?.creation ?? null,
    retry(terminalId) {
      const entry = entries.get(terminalId);
      if (entry?.source !== "request" || entry.phase.phase !== "failed") {
        return;
      }
      if (!canRunRequest(entry.hasClientId)) {
        return;
      }
      setRequestPhase(terminalId, { phase: "waiting", sentToHost: false });
      run(terminalId);
    },
    cancel(terminalId) {
      const entry = entries.get(terminalId);
      if (!entry || isCancelled(terminalId)) {
        return;
      }
      if (entry.source === "script") {
        entries.set(terminalId, {
          ...entry,
          creation: { ...entry.creation, phase: "creating", isCancelled: true },
        });
        publish();
        void stopCancelled(terminalId, terminalId);
        return;
      }
      switch (entry.phase.phase) {
        case "creating":
          setRequestPhase(terminalId, { phase: "creating", isCancelled: true });
          return;
        case "awaitingList":
          setRequestPhase(terminalId, { ...entry.phase, isCancelled: true });
          if (latestLiveIds.has(terminalId)) {
            settle(terminalId);
          }
          return;
        case "waiting":
          if (entry.phase.sentToHost) {
            setRequestPhase(terminalId, {
              phase: "awaitingList",
              isCancelled: true,
              needsRefresh: true,
              dropIfAbsentAfter: null,
            });
            run(terminalId);
            return;
          }
          remove(terminalId);
          return;
        case "failed":
          remove(terminalId);
          return;
      }
    },
    trackScriptTerminal({ terminalId, label, listedAt }) {
      add({
        source: "script",
        listedAt,
        creation: { terminalId, label, phase: "creating", isCancelled: false },
      });
    },
    observeTerminalList({ liveIds, listedAt }) {
      latestLiveIds = new Set(liveIds);
      latestListedAt = listedAt;
      let clearedRecentlyCreated = false;
      for (const [terminalId, createdAt] of Array.from(recentlyCreated)) {
        if (latestLiveIds.has(terminalId) || listedAt > createdAt) {
          recentlyCreated.delete(terminalId);
          clearedRecentlyCreated = true;
        }
      }
      for (const [terminalId, entry] of Array.from(entries)) {
        if (entry.source === "script") {
          if (isCancelled(terminalId)) {
            continue;
          }
          if (latestLiveIds.has(terminalId) || listedAt > entry.listedAt) {
            remove(terminalId);
          }
          continue;
        }
        if (!entry.hasClientId) {
          continue;
        }
        if (
          latestLiveIds.has(terminalId) &&
          (entry.phase.phase === "waiting" || entry.phase.phase === "awaitingList")
        ) {
          settle(terminalId);
          continue;
        }
        if (
          entry.phase.phase === "awaitingList" &&
          !entry.phase.needsRefresh &&
          entry.phase.dropIfAbsentAfter !== null &&
          listedAt > entry.phase.dropIfAbsentAfter
        ) {
          remove(terminalId);
        }
      }
      if (clearedRecentlyCreated) {
        publish();
      }
    },
    dispose() {
      isDisposed = true;
      observer.clear();
      const hadRecentlyCreated = recentlyCreated.size > 0;
      recentlyCreated.clear();
      for (const [terminalId, entry] of Array.from(entries)) {
        if (entry.creation.phase !== "creating") {
          remove(terminalId);
        }
      }
      if (hadRecentlyCreated) {
        publish();
      }
    },
  };
}

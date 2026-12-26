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
   * creating, or has started, has its terminal stopped.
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

type Entry =
  | {
      source: "request";
      hasClientId: boolean;
      awaitingList: boolean;
      creation: PendingCreation;
      request: TerminalCreationRequest;
    }
  /** `listedAt` is that of the terminal list that did not contain the terminal yet. */
  | { source: "script"; creation: PendingCreation; listedAt: number };

const INITIAL_STATE: PendingCreationsState = {
  pendingTerminalIds: new Set(),
  hasActivePendingTerminalCreate: false,
};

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
  const observer = createObserverSlot<TerminalCreateConditions>();
  const stoppingIds = new Set<string>();
  let latestLiveIds: ReadonlySet<string> = new Set();
  let state = INITIAL_STATE;
  let isDisposed = false;

  // COMPAT(terminalCreateWithId): added in v0.23.0, remove after 2027-06-26 once all hosts support it.
  function hasActiveLegacyRequest(): boolean {
    return Array.from(entries.values()).some(
      (entry) =>
        entry.source === "request" && !entry.hasClientId && entry.creation.phase !== "failed",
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
    state = {
      pendingTerminalIds: new Set(entries.keys()),
      hasActivePendingTerminalCreate: hasActiveLegacyRequest(),
    };
    subscribers.notify();
  }

  function moveTo(
    terminalId: string,
    phase: PendingCreationPhase,
    options?: { awaitingList?: boolean },
  ): void {
    const entry = entries.get(terminalId);
    if (!entry) {
      return;
    }
    const { label } = entry.creation;
    if (entry.source === "request") {
      entries.set(terminalId, {
        ...entry,
        ...(options?.awaitingList !== undefined ? { awaitingList: options.awaitingList } : {}),
        creation: { terminalId, label, ...phase },
      });
    } else {
      entries.set(terminalId, { ...entry, creation: { terminalId, label, ...phase } });
    }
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

  function fail(terminalId: string, failure: TerminalCreateFailure): void {
    const entry = entries.get(terminalId);
    if (entry?.source !== "request") {
      return;
    }
    if (isCancelled(terminalId)) {
      remove(terminalId);
      return;
    }
    moveTo(terminalId, { phase: "failed", failure }, { awaitingList: false });
    entry.request.onFailed(failure, terminalId);
  }

  async function finish(
    terminalId: string,
    request: TerminalCreationRequest,
    target: WorkspaceTerminalTarget,
    terminal: WorkspaceCreatedTerminal,
  ): Promise<void> {
    if (isCancelled(terminalId)) {
      await stopCancelled(terminalId, terminal.id);
      return;
    }
    host.terminals.cacheCreated({ ...target, terminal });
    request.onCreated(terminal.id);
    remove(terminalId);
  }

  async function handleInUse(terminalId: string, target: WorkspaceTerminalTarget): Promise<void> {
    const entry = entries.get(terminalId);
    if (entry?.source !== "request") {
      return;
    }
    if (latestLiveIds.has(terminalId)) {
      if (isCancelled(terminalId)) {
        await stopCancelled(terminalId, terminalId);
        return;
      }
      entry.request.onCreated(terminalId);
      remove(terminalId);
      return;
    }
    // `terminal_id_in_use` can mean an earlier create with this id is still running on the host
    // (e.g. after timeout or worker reconnect). Keep terminalId protected until terminalList shows it.
    entries.set(terminalId, { ...entry, awaitingList: true });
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
    moveTo(terminalId, { phase: "creating", isCancelled: false }, { awaitingList: false });
    try {
      const result = await host.terminals.create({
        ...target,
        ...(hasClientId ? { terminalId } : {}),
        ...(request.profile ? { profile: request.profile } : {}),
      });
      switch (result.kind) {
        case "created":
          await finish(terminalId, request, target, result.terminal);
          return;
        case "connectionLost":
          if (isCancelled(terminalId)) {
            remove(terminalId);
            return;
          }
          // Wait for the host to reconnect; `observe` will re-run waiting creations once online.
          moveTo(terminalId, { phase: "waiting" }, { awaitingList: false });
          return;
        case "inUse":
          await handleInUse(terminalId, target);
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
    if (entry?.source !== "request" || entry.creation.phase !== "waiting") {
      return;
    }
    if (entry.hasClientId && latestLiveIds.has(terminalId)) {
      entry.request.onCreated(terminalId);
      remove(terminalId);
      return;
    }
    const conditions = observer.current();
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
      add({
        source: "request",
        hasClientId,
        awaitingList: false,
        request,
        creation: { terminalId, label, phase: "waiting" },
      });
      run(terminalId);
      return terminalId;
    },
    get: (terminalId) => entries.get(terminalId)?.creation ?? null,
    retry(terminalId) {
      const entry = entries.get(terminalId);
      if (entry?.source !== "request" || entry.creation.phase !== "failed") {
        return;
      }
      if (!canRunRequest(entry.hasClientId)) {
        return;
      }
      moveTo(terminalId, { phase: "waiting" }, { awaitingList: false });
      run(terminalId);
    },
    cancel(terminalId) {
      const entry = entries.get(terminalId);
      if (!entry || isCancelled(terminalId)) {
        return;
      }
      if (entry.creation.phase !== "creating") {
        remove(terminalId);
        return;
      }
      moveTo(terminalId, { phase: "creating", isCancelled: true });
      // A script's terminal already runs. A requested one is stopped once the host answers.
      if (entry.source === "script") {
        void stopCancelled(terminalId, terminalId);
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
        if (!entry.hasClientId || !latestLiveIds.has(terminalId)) {
          continue;
        }
        if (entry.awaitingList) {
          if (isCancelled(terminalId)) {
            void stopCancelled(terminalId, terminalId);
          } else {
            entry.request.onCreated(terminalId);
            remove(terminalId);
          }
          continue;
        }
        if (entry.creation.phase === "waiting") {
          entry.request.onCreated(terminalId);
          remove(terminalId);
        }
      }
    },
    dispose() {
      isDisposed = true;
      observer.clear();
      for (const [terminalId, entry] of Array.from(entries)) {
        if (entry.creation.phase !== "creating") {
          remove(terminalId);
        }
      }
    },
  };
}

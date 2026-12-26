import type { TerminalProfile } from "@getpaseo/protocol/messages";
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
   * Names the creation. A script's is the terminal the host started. A requested terminal's is
   * chosen here and the host does not know it: the host names the terminal when it answers.
   */
  terminalId: string;
  /** The launch profile's name, the script's name, or "Terminal". */
  label: string;
} & PendingCreationPhase;

export interface PendingCreationsState {
  /** The ids of every pending creation. Tab reconcile neither closes nor adds their tabs. */
  pendingTerminalIds: ReadonlySet<string>;
  /**
   * A requested terminal is waiting or being created, and only the host will know its id. Until it
   * answers, no listed terminal can be told apart from the new one.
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
   * Returns null, and does nothing, while another requested terminal is waiting or being created.
   */
  start(request: TerminalCreationRequest): string | null;
  /** The same object until the creation changes. Null once the terminal is no longer pending. */
  get(terminalId: string): PendingCreation | null;
  /** Runs a failed creation again. Does nothing while another one is waiting or being created. */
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
   * Forgets the script terminals the list shows, and those missing from a list newer than the one
   * they were tracked against.
   */
  observeTerminalList(list: { liveIds: readonly string[]; listedAt: number }): void;
  /** Drops what was never sent to the host. Creations already sent still finish. */
  dispose(): void;
}

type Entry =
  | { source: "request"; creation: PendingCreation; request: TerminalCreationRequest }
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
  let state = INITIAL_STATE;
  let isDisposed = false;

  function hasActiveRequest(): boolean {
    return Array.from(entries.values()).some(
      (entry) => entry.source === "request" && entry.creation.phase !== "failed",
    );
  }

  /** One at a time: while only the host knows the new id, reconcile holds back every new tab. */
  function canRunRequest(): boolean {
    return !isDisposed && !hasActiveRequest();
  }

  function publish(): void {
    state = {
      pendingTerminalIds: new Set(entries.keys()),
      hasActivePendingTerminalCreate: hasActiveRequest(),
    };
    subscribers.notify();
  }

  function moveTo(terminalId: string, phase: PendingCreationPhase): void {
    const entry = entries.get(terminalId);
    if (!entry) {
      return;
    }
    const { label } = entry.creation;
    entries.set(terminalId, { ...entry, creation: { terminalId, label, ...phase } });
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
    try {
      await host.terminals.kill({ serverId, terminalId: hostTerminalId });
    } catch (error) {
      host.terminals.notify({ kind: "failed", reason: toErrorMessage(error) });
    } finally {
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
    moveTo(terminalId, { phase: "failed", failure });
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

  async function create(
    terminalId: string,
    request: TerminalCreationRequest,
    directory: string,
  ): Promise<void> {
    const target = { serverId, workspaceId, directory };
    moveTo(terminalId, { phase: "creating", isCancelled: false });
    try {
      const terminal = await host.terminals.create({
        ...target,
        ...(request.profile ? { profile: request.profile } : {}),
      });
      if (terminal) {
        await finish(terminalId, request, target, terminal);
      } else {
        remove(terminalId);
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
    const conditions = observer.current();
    if (conditions?.readyDirectory) {
      void create(terminalId, entry.request, conditions.readyDirectory);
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
      if (!canRunRequest()) {
        return null;
      }
      const terminalId = crypto.randomUUID();
      const label = request.profile?.name ?? "Terminal";
      add({ source: "request", request, creation: { terminalId, label, phase: "waiting" } });
      run(terminalId);
      return terminalId;
    },
    get: (terminalId) => entries.get(terminalId)?.creation ?? null,
    retry(terminalId) {
      if (!canRunRequest() || entries.get(terminalId)?.creation.phase !== "failed") {
        return;
      }
      moveTo(terminalId, { phase: "waiting" });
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
      const listed = new Set(liveIds);
      for (const [terminalId, entry] of Array.from(entries)) {
        if (entry.source !== "script" || isCancelled(terminalId)) {
          continue;
        }
        if (listed.has(terminalId) || listedAt > entry.listedAt) {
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

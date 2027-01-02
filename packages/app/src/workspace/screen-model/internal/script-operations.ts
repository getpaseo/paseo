import { toErrorMessage } from "@/utils/error-messages";
import { FOCUSED_PANE_PLACEMENT } from "@/stores/workspace-layout-store";
import type { WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceTabCommands } from "./commands";
import type { WorkspaceHostPort, WorkspaceScript } from "./host";
import { createObserverSlot } from "./observer-slot";
import type { PendingCreationsOwner } from "./pending-creations";
import { createSubscribers, type Readable } from "./readable";

/** The part of a script that an operation addresses. Operations never look a script up later. */
export type ScriptTarget = Pick<WorkspaceScript, "scriptName" | "terminalId">;

/** Where script operations stand. Every collection is replaced, never changed in place. */
export interface ScriptOperationsState {
  /** A start request is waiting for the daemon. */
  isStarting: boolean;
  /** A stop request is waiting for the daemon. */
  isStopping: boolean;
  /** Scripts that were stopped to start again, and have not been reported stopped yet. */
  restarting: ReadonlySet<string>;
  openingTunnels: ReadonlySet<string>;
  closingTunnels: ReadonlySet<string>;
  /** The last tunnel failure of each script, until the script stops or its tunnel is ready. */
  tunnelErrors: Readonly<Record<string, string>>;
}

/** What the mounted screen knows that scripts depend on. */
export interface ScriptObservation {
  scripts: readonly WorkspaceScript[];
  /** Increments when the host's daemon client is replaced; invalidates pending restarts. */
  clientGeneration?: number;
  terminals: {
    /** The directory the terminal list was requested for. */
    directory: string | null;
    liveIds: readonly string[];
    /** When the terminal list was last updated. A terminal the list missed since then is gone. */
    listedAt: number;
  };
}

/** Script operations of one workspace, as the mounted screen uses them. */
export interface ScriptOperations extends Readable<ScriptOperationsState> {
  /**
   * Reports the scripts and terminal list of the mounted screen. Pending restarts advance and
   * stale tunnel errors clear. Nothing advances without an observer, so a restart waits until a
   * screen observes again. Returns the function that stops observing.
   */
  observe(observation: ScriptObservation): () => void;
  start(scriptName: string): void;
  stop(script: ScriptTarget): void;
  /** Stops the script, then starts it again once an observation reports it no longer running. */
  restart(script: ScriptTarget): void;
  openTunnel(script: ScriptTarget, providerId: string): void;
  closeTunnel(script: ScriptTarget): void;
  /** Shows a script's terminal in the focused pane. Starting a script does the same. */
  viewTerminal(terminalId: string): void;
}

export interface ScriptOperationsOwner extends ScriptOperations {
  /** Forgets pending restarts and stops observing. Requests already sent still finish. */
  dispose(): void;
}

const INITIAL_STATE: ScriptOperationsState = {
  isStarting: false,
  isStopping: false,
  restarting: new Set(),
  openingTunnels: new Set(),
  closingTunnels: new Set(),
  tunnelErrors: {},
};

/**
 * How long a restart stays pending from the moment Restart is requested while waiting for the
 * daemon to report the script stopped. After this window the pending restart expires so a later
 * stop cannot resurrect an auto-start the user no longer asked for.
 */
const PENDING_RESTART_TTL_MS = 10_000;

interface PendingRestart {
  token: symbol;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

function withMember(set: ReadonlySet<string>, member: string): ReadonlySet<string> {
  return set.has(member) ? set : new Set(set).add(member);
}

function withoutMember(set: ReadonlySet<string>, member: string): ReadonlySet<string> {
  if (!set.has(member)) {
    return set;
  }
  const next = new Set(set);
  next.delete(member);
  return next;
}

function withoutError(
  errors: Readonly<Record<string, string>>,
  scriptName: string,
): Readonly<Record<string, string>> {
  if (!(scriptName in errors)) {
    return errors;
  }
  const { [scriptName]: _removed, ...rest } = errors;
  return rest;
}

/**
 * The script operations of one workspace. Each operation carries the host and workspace it
 * targets, so a restart, tunnel spinner or tunnel error of one workspace's "dev" never reaches
 * another workspace's "dev".
 */
export function createScriptOperations(
  workspace: WorkspaceRef,
  host: WorkspaceHostPort,
  tabs: Pick<WorkspaceTabCommands, "open">,
  pendingCreations: Pick<PendingCreationsOwner, "trackScriptTerminal" | "observeTerminalList">,
): ScriptOperationsOwner {
  const { serverId, workspaceId } = workspace;
  const target = { serverId, workspaceId };
  const subscribers = createSubscribers();
  let state = INITIAL_STATE;
  const observer = createObserverSlot<ScriptObservation>();
  let isDisposed = false;
  let startsInFlight = 0;
  let stopsInFlight = 0;
  let observedClientGeneration: number | undefined;
  const pendingRestarts = new Map<string, PendingRestart>();

  function update(patch: Partial<ScriptOperationsState>): void {
    state = { ...state, ...patch };
    subscribers.notify();
  }

  function publishRestarting(): void {
    const next = new Set(pendingRestarts.keys());
    if (
      next.size === state.restarting.size &&
      Array.from(next).every((scriptName) => state.restarting.has(scriptName))
    ) {
      return;
    }
    update({ restarting: next });
  }

  function clearPendingRestart(scriptName: string): void {
    const pending = pendingRestarts.get(scriptName);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    pendingRestarts.delete(scriptName);
    publishRestarting();
  }

  function clearAllPendingRestarts(): void {
    if (pendingRestarts.size === 0) {
      return;
    }
    for (const pending of pendingRestarts.values()) {
      clearTimeout(pending.timer);
    }
    pendingRestarts.clear();
    publishRestarting();
  }

  function pruneExpiredRestarts(now: number): void {
    let removed = false;
    for (const [scriptName, pending] of pendingRestarts) {
      if (pending.expiresAt <= now) {
        clearTimeout(pending.timer);
        pendingRestarts.delete(scriptName);
        removed = true;
      }
    }
    if (removed) {
      publishRestarting();
    }
  }

  function viewTerminal(terminalId: string): void {
    tabs.open({ kind: "terminal", terminalId }, { placement: FOCUSED_PANE_PLACEMENT });
  }

  function recordStartedTerminal(terminalId: string, scriptName: string): void {
    const observed = observer.current();
    if (observed) {
      const { listedAt } = observed.terminals;
      pendingCreations.trackScriptTerminal({ terminalId, label: scriptName, listedAt });
    }
    viewTerminal(terminalId);
    if (observed) {
      host.terminals.refreshTerminals({ ...target, directory: observed.terminals.directory });
    }
  }

  async function runStart(scriptName: string): Promise<void> {
    startsInFlight += 1;
    update({ isStarting: true });
    try {
      const { terminalId } = await host.scripts.start({ ...target, scriptName });
      if (terminalId) {
        recordStartedTerminal(terminalId, scriptName);
      }
    } catch (error) {
      host.scripts.notifyFailure(toErrorMessage(error));
    } finally {
      startsInFlight -= 1;
      update({ isStarting: startsInFlight > 0 });
    }
  }

  async function runStop(script: ScriptTarget, restartToken?: symbol): Promise<void> {
    stopsInFlight += 1;
    update({ isStopping: true });
    try {
      await host.scripts.stop({
        serverId,
        scriptName: script.scriptName,
        terminalId: script.terminalId ?? null,
      });
    } catch (error) {
      if (
        restartToken !== undefined &&
        pendingRestarts.get(script.scriptName)?.token === restartToken
      ) {
        clearPendingRestart(script.scriptName);
      }
      host.scripts.notifyFailure(toErrorMessage(error));
    } finally {
      stopsInFlight -= 1;
      update({ isStopping: stopsInFlight > 0 });
    }
  }

  async function runTunnel(input: {
    scriptName: string;
    busy: "openingTunnels" | "closingTunnels";
    run: () => Promise<void>;
  }): Promise<void> {
    const { scriptName, busy, run } = input;
    update({
      [busy]: withMember(state[busy], scriptName),
      tunnelErrors: withoutError(state.tunnelErrors, scriptName),
    });
    try {
      await run();
    } catch (error) {
      const message = toErrorMessage(error);
      update({ tunnelErrors: { ...state.tunnelErrors, [scriptName]: message } });
      host.scripts.notifyFailure(message);
    } finally {
      update({ [busy]: withoutMember(state[busy], scriptName) });
    }
  }

  /** A tunnel error is stale once its script stopped, disappeared or got its tunnel ready. */
  function clearStaleTunnelErrors(scripts: readonly WorkspaceScript[]): void {
    let errors = state.tunnelErrors;
    for (const scriptName of Object.keys(errors)) {
      const script = scripts.find((entry) => entry.scriptName === scriptName);
      if (!script || script.lifecycle !== "running" || script.tunnel?.state === "ready") {
        errors = withoutError(errors, scriptName);
      }
    }
    if (errors !== state.tunnelErrors) {
      update({ tunnelErrors: errors });
    }
  }

  function startRestartsThatStopped(scripts: readonly WorkspaceScript[]): void {
    pruneExpiredRestarts(Date.now());
    for (const script of scripts) {
      if (!pendingRestarts.has(script.scriptName) || script.lifecycle === "running") {
        continue;
      }
      clearPendingRestart(script.scriptName);
      void runStart(script.scriptName);
    }
  }

  return {
    getSnapshot: () => state,
    subscribe: subscribers.subscribe,
    start(scriptName) {
      if (isDisposed) {
        return;
      }
      clearPendingRestart(scriptName);
      void runStart(scriptName);
    },
    stop(script) {
      if (isDisposed) {
        return;
      }
      clearPendingRestart(script.scriptName);
      void runStop(script);
    },
    restart(script) {
      if (isDisposed) {
        return;
      }
      const existing = pendingRestarts.get(script.scriptName);
      if (existing) {
        clearTimeout(existing.timer);
      }
      const token = Symbol(script.scriptName);
      const timer = setTimeout(() => {
        if (pendingRestarts.get(script.scriptName)?.token !== token) {
          return;
        }
        clearPendingRestart(script.scriptName);
      }, PENDING_RESTART_TTL_MS);
      pendingRestarts.set(script.scriptName, {
        token,
        expiresAt: Date.now() + PENDING_RESTART_TTL_MS,
        timer,
      });
      publishRestarting();
      void runStop(script, token);
    },
    openTunnel(script, providerId) {
      if (isDisposed) {
        return;
      }
      const { scriptName } = script;
      void runTunnel({
        scriptName,
        busy: "openingTunnels",
        run: () => host.scripts.openTunnel({ ...target, scriptName, providerId }),
      });
    },
    closeTunnel(script) {
      if (isDisposed) {
        return;
      }
      const { scriptName } = script;
      void runTunnel({
        scriptName,
        busy: "closingTunnels",
        run: () => host.scripts.closeTunnel({ ...target, scriptName }),
      });
    },
    viewTerminal,
    observe(observation) {
      if (isDisposed) {
        return () => {};
      }
      if (observation.clientGeneration !== undefined) {
        if (
          observedClientGeneration !== undefined &&
          observation.clientGeneration !== observedClientGeneration
        ) {
          clearAllPendingRestarts();
        }
        observedClientGeneration = observation.clientGeneration;
      }
      const release = observer.observe(observation);
      pendingCreations.observeTerminalList(observation.terminals);
      clearStaleTunnelErrors(observation.scripts);
      startRestartsThatStopped(observation.scripts);
      return release;
    },
    dispose() {
      isDisposed = true;
      observer.clear();
      clearAllPendingRestarts();
    },
  };
}

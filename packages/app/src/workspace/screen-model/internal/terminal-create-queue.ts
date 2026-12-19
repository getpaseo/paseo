import { paneLocalPlacement } from "@/stores/workspace-layout-store";
import type { WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceTabCommands } from "./commands";
import type { WorkspaceHostPort, WorkspaceTerminalCreateRequest } from "./host";
import type { Readable } from "./readable";

/** What the mounted screen knows that decides whether a terminal can be created now. */
export interface TerminalCreateConditions {
  isFocused: boolean;
  /** A daemon client exists for the host and it is connected. */
  isConnected: boolean;
  directory: string | null;
  /** Workspaces are hydrated and this one has no directory, so a queued create can never run. */
  directoryUnavailable: boolean;
}

export type TerminalCreateState =
  | { tag: "idle" }
  | { tag: "queued"; request: WorkspaceTerminalCreateRequest }
  | { tag: "creating"; request: WorkspaceTerminalCreateRequest };

export interface TerminalCreateQueue extends Readable<TerminalCreateState> {
  /**
   * Creates a terminal now, or keeps one request until the conditions allow it. A request made
   * while another is queued or running is ignored.
   */
  request(request: WorkspaceTerminalCreateRequest): void;
  /**
   * Reports the conditions of the mounted screen and runs a queued request they allow. Nothing
   * runs without an observer, so a queued request waits until a screen observes again.
   * Returns the function that stops observing.
   */
  observe(conditions: TerminalCreateConditions): () => void;
  /** Drops a queued request and stops observing. A create already running still finishes. */
  dispose(): void;
}

const IDLE: TerminalCreateState = { tag: "idle" };

function canCreateNow(conditions: TerminalCreateConditions): boolean {
  return conditions.isFocused && conditions.isConnected && conditions.directory !== null;
}

/**
 * The terminal creation of one workspace. Each create carries the directory and workspace it
 * targets, so its result lands in that workspace's terminal list and tab strip whatever the screen
 * shows when the daemon answers.
 */
export function createTerminalCreateQueue(
  workspace: WorkspaceRef,
  host: WorkspaceHostPort,
  tabs: Pick<WorkspaceTabCommands, "open" | "replace">,
): TerminalCreateQueue {
  const { serverId, workspaceId } = workspace;
  const listeners = new Set<() => void>();
  let state: TerminalCreateState = IDLE;
  let conditions: TerminalCreateConditions | null = null;
  let isDisposed = false;

  function setState(next: TerminalCreateState): void {
    state = next;
    for (const listener of Array.from(listeners)) {
      listener();
    }
  }

  function openCreatedTerminal(terminalId: string, request: WorkspaceTerminalCreateRequest): void {
    const target = { kind: "terminal", terminalId } as const;
    if (request.destination.kind === "replace") {
      tabs.replace(request.destination.tabId, target);
      return;
    }
    tabs.open(target, { placement: paneLocalPlacement(request.destination.paneId) });
  }

  async function create(request: WorkspaceTerminalCreateRequest, directory: string): Promise<void> {
    const target = { serverId, workspaceId, directory };
    setState({ tag: "creating", request });
    try {
      const terminal = await host.terminals.create({
        ...target,
        ...(request.profile ? { profile: request.profile } : {}),
      });
      if (terminal) {
        host.terminals.cacheCreated({ ...target, terminal });
        openCreatedTerminal(terminal.id, request);
      }
    } catch (error) {
      host.terminals.notify({
        kind: "failed",
        reason: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setState(IDLE);
    }
  }

  function drain(): void {
    if (state.tag !== "queued" || !conditions) {
      return;
    }
    if (canCreateNow(conditions) && conditions.directory !== null) {
      void create(state.request, conditions.directory);
      return;
    }
    if (conditions.directoryUnavailable) {
      setState(IDLE);
      host.terminals.notify({ kind: "directoryUnavailable" });
    }
  }

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    request(request) {
      if (isDisposed || state.tag !== "idle") {
        return;
      }
      if (conditions && canCreateNow(conditions) && conditions.directory !== null) {
        void create(request, conditions.directory);
        return;
      }
      if (conditions?.directoryUnavailable) {
        host.terminals.notify({ kind: "directoryUnavailable" });
        return;
      }
      setState({ tag: "queued", request });
      host.terminals.notify({ kind: "queued" });
    },
    observe(next) {
      if (isDisposed) {
        return () => {};
      }
      conditions = next;
      drain();
      return () => {
        if (conditions === next) {
          conditions = null;
        }
      };
    },
    dispose() {
      isDisposed = true;
      conditions = null;
      listeners.clear();
      if (state.tag === "queued") {
        state = IDLE;
      }
    },
  };
}

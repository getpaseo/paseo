import { paneLocalPlacement } from "@/stores/workspace-layout-store";
import type { WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceTabCommands } from "./commands";
import type { WorkspaceHostPort, WorkspaceTerminalCreateRequest } from "./host";
import type { Readable } from "./readable";

/** What the mounted screen knows that decides whether a terminal can be created now. */
export interface TerminalCreateConditions {
  /**
   * The directory to create in, when the screen can create a terminal now: the route is focused,
   * the host is connected and the workspace has a directory. Null otherwise.
   */
  readyDirectory: string | null;
  /** Workspaces are hydrated and this one has no directory, so a queued create can never run. */
  directoryUnavailable: boolean;
}

/** Where terminal creation stands. The request itself stays inside the queue. */
export type TerminalCreateState = { tag: "idle" } | { tag: "queued" } | { tag: "creating" };

/** What the mounted screen sees of the queue: its state, and the conditions it reports. */
export interface TerminalCreateView extends Readable<TerminalCreateState> {
  /**
   * Reports the conditions of the mounted screen and runs a queued request they allow. Nothing
   * runs without an observer, so a queued request waits until a screen observes again.
   * Returns the function that stops observing.
   */
  observe(conditions: TerminalCreateConditions): () => void;
}

export interface TerminalCreateQueue extends TerminalCreateView {
  /**
   * Creates a terminal now, or keeps one request until the conditions allow it. A request made
   * while another is queued or running is ignored. Commands own this entry point.
   */
  request(request: WorkspaceTerminalCreateRequest): void;
  /** Drops a queued request and stops observing. A create already running still finishes. */
  dispose(): void;
}

/** The queue's own state: the queued variant keeps the request that the published phase hides. */
type QueueState =
  | { tag: "idle" }
  | { tag: "queued"; request: WorkspaceTerminalCreateRequest }
  | { tag: "creating" };

const IDLE: QueueState = { tag: "idle" };
const CREATING: QueueState = { tag: "creating" };
const PHASES = {
  idle: { tag: "idle" },
  queued: { tag: "queued" },
  creating: { tag: "creating" },
} as const satisfies Record<TerminalCreateState["tag"], TerminalCreateState>;

type CreateDecision = { kind: "start"; directory: string } | { kind: "wait" } | { kind: "drop" };

/** Whether a request can start in `conditions`, must keep waiting, or can never run. */
function decide(conditions: TerminalCreateConditions | null): CreateDecision {
  if (conditions?.readyDirectory) {
    return { kind: "start", directory: conditions.readyDirectory };
  }
  return conditions?.directoryUnavailable ? { kind: "drop" } : { kind: "wait" };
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
  let state: QueueState = IDLE;
  let observer: { conditions: TerminalCreateConditions } | null = null;
  let isDisposed = false;

  function setState(next: QueueState): void {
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
    setState(CREATING);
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
    if (state.tag !== "queued") {
      return;
    }
    const decision = decide(observer?.conditions ?? null);
    if (decision.kind === "start") {
      void create(state.request, decision.directory);
    } else if (decision.kind === "drop") {
      setState(IDLE);
      host.terminals.notify({ kind: "directoryUnavailable" });
    }
  }

  return {
    getSnapshot: () => PHASES[state.tag],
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
      const decision = decide(observer?.conditions ?? null);
      if (decision.kind === "start") {
        void create(request, decision.directory);
      } else if (decision.kind === "drop") {
        host.terminals.notify({ kind: "directoryUnavailable" });
      } else {
        setState({ tag: "queued", request });
        host.terminals.notify({ kind: "queued" });
      }
    },
    observe(next) {
      if (isDisposed) {
        return () => {};
      }
      const registration = { conditions: next };
      observer = registration;
      drain();
      return () => {
        if (observer === registration) {
          observer = null;
        }
      };
    },
    dispose() {
      isDisposed = true;
      observer = null;
      if (state.tag === "queued") {
        setState(IDLE);
      }
    },
  };
}

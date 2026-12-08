import type { StartupBlocker } from "@/navigation/host-runtime-bootstrap";

export interface OpenProjectHostChoiceReadiness {
  readonly isWaitingForHost: boolean;
  readonly daemonStartIsRunning: boolean;
  readonly hasDaemonStartError: boolean;
  readonly startupBlocker: StartupBlocker;
}

export type OpenProjectLaunchState =
  | { readonly kind: "idle" }
  | { readonly kind: "awaiting-host"; readonly id: number; readonly path: string }
  | { readonly kind: "awaiting-first-host"; readonly id: number; readonly path: string }
  | { readonly kind: "choosing-host"; readonly id: number; readonly path: string }
  | {
      readonly kind: "awaiting-connection";
      readonly id: number;
      readonly serverId: string;
      readonly path: string;
    }
  | {
      readonly kind: "submitting";
      readonly id: number;
      readonly serverId: string;
      readonly path: string;
    };

export type OpenProjectChooseHost = (input: {
  title: string;
  onChooseHost: (serverId: string) => void;
  onDismiss?: () => void;
}) => boolean;

export interface OpenProjectLaunchSyncInput {
  readonly canChooseHost: boolean;
  readonly hasHosts: boolean;
  readonly isHostConnected: boolean;
  readonly chooseHost: OpenProjectChooseHost;
  readonly openProject: (path: string) => Promise<unknown>;
}

export interface OpenProjectLaunchCoordinator {
  getState(): OpenProjectLaunchState;
  subscribe(listener: () => void): () => void;
  queuePath(rawPath: string): void;
  sync(input: OpenProjectLaunchSyncInput): void;
}

export function canChooseOpenProjectHost(input: OpenProjectHostChoiceReadiness): boolean {
  return (
    !input.isWaitingForHost &&
    !input.daemonStartIsRunning &&
    !input.hasDaemonStartError &&
    input.startupBlocker.kind === "none"
  );
}

export function getOpenProjectTargetServerId(state: OpenProjectLaunchState): string | null {
  if (state.kind === "awaiting-connection" || state.kind === "submitting") {
    return state.serverId;
  }
  return null;
}

export function createOpenProjectLaunchCoordinator(): OpenProjectLaunchCoordinator {
  let nextId = 1;
  let state: OpenProjectLaunchState = { kind: "idle" };
  const listeners = new Set<() => void>();

  function setState(next: OpenProjectLaunchState): void {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  }

  function startHostChoice(
    current: Extract<OpenProjectLaunchState, { kind: "awaiting-host" | "awaiting-first-host" }>,
    chooseHost: OpenProjectChooseHost,
  ): void {
    const { id, path } = current;
    setState({ kind: "choosing-host", id, path });
    const started = chooseHost({
      title: "Choose host",
      onChooseHost: (serverId) => {
        if (state.kind === "choosing-host" && state.id === id) {
          setState({ kind: "awaiting-connection", id, serverId, path });
        }
      },
      onDismiss: () => {
        if (state.kind === "choosing-host" && state.id === id) {
          setState({ kind: "idle" });
        }
      },
    });
    if (!started && state.kind === "choosing-host" && state.id === id) {
      setState({ kind: "awaiting-first-host", id, path });
    }
  }

  function startSubmit(
    current: Extract<OpenProjectLaunchState, { kind: "awaiting-connection" }>,
    openProject: (path: string) => Promise<unknown>,
  ): void {
    const { id, serverId, path } = current;
    setState({ kind: "submitting", id, serverId, path });
    void openProject(path)
      .catch(() => undefined)
      .finally(() => {
        if (state.kind === "submitting" && state.id === id) {
          setState({ kind: "idle" });
        }
      });
  }

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    queuePath: (rawPath) => {
      const path = rawPath.trim();
      if (!path) {
        return;
      }
      setState({ kind: "awaiting-host", id: nextId++, path });
    },
    sync: (input) => {
      if (state.kind === "awaiting-host" && input.canChooseHost) {
        startHostChoice(state, input.chooseHost);
        return;
      }
      if (state.kind === "awaiting-first-host" && input.canChooseHost && input.hasHosts) {
        startHostChoice(state, input.chooseHost);
        return;
      }
      if (state.kind === "awaiting-connection" && input.isHostConnected) {
        startSubmit(state, input.openProject);
      }
    },
  };
}

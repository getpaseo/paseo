import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import type { StartupBlocker } from "@/navigation/host-runtime-bootstrap";

export interface OpenProjectHostChoiceReadiness {
  readonly isWaitingForHost: boolean;
  readonly daemonStartIsRunning: boolean;
  readonly hasDaemonStartError: boolean;
  readonly startupBlocker: StartupBlocker;
}

export type OpenProjectHostChoiceMode = "wait" | "auto" | "explicit";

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
      readonly retried: boolean;
    }
  | {
      readonly kind: "awaiting-reconnect";
      readonly id: number;
      readonly serverId: string;
      readonly path: string;
      readonly retried: boolean;
    }
  | {
      readonly kind: "submitting";
      readonly id: number;
      readonly serverId: string;
      readonly path: string;
      readonly retried: boolean;
    };

export type OpenProjectChooseHost = (input: {
  title: string;
  requireExplicitChoice?: boolean;
  onChooseHost: (serverId: string) => void;
  onDismiss?: () => void;
}) => boolean;

export interface OpenProjectLaunchSyncInput {
  readonly hostChoiceMode: OpenProjectHostChoiceMode;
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

export function resolveOpenProjectHostChoiceMode(
  input: OpenProjectHostChoiceReadiness,
): OpenProjectHostChoiceMode {
  if (
    input.isWaitingForHost ||
    input.daemonStartIsRunning ||
    input.startupBlocker.kind !== "none"
  ) {
    return "wait";
  }
  return input.hasDaemonStartError ? "explicit" : "auto";
}

export function isDaemonConnectionLostError(error: unknown): boolean {
  return error instanceof DaemonConnectionError && error.code === "DAEMON_CONNECTION_LOST";
}

export function getOpenProjectTargetServerId(state: OpenProjectLaunchState): string | null {
  if (
    state.kind === "awaiting-connection" ||
    state.kind === "awaiting-reconnect" ||
    state.kind === "submitting"
  ) {
    return state.serverId;
  }
  return null;
}

export function createOpenProjectLaunchCoordinator(): OpenProjectLaunchCoordinator {
  let nextId = 1;
  let state: OpenProjectLaunchState = { kind: "idle" };
  let lastIsHostConnected = false;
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
    requireExplicitChoice: boolean,
  ): void {
    const { id, path } = current;
    setState({ kind: "choosing-host", id, path });
    const started = chooseHost({
      title: "Choose host",
      requireExplicitChoice,
      onChooseHost: (serverId) => {
        if (state.kind === "choosing-host" && state.id === id) {
          setState({ kind: "awaiting-connection", id, serverId, path, retried: false });
        }
      },
      onDismiss: () => {
        if (
          (state.kind === "choosing-host" || state.kind === "awaiting-first-host") &&
          state.id === id
        ) {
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
    const { id, serverId, path, retried } = current;
    setState({ kind: "submitting", id, serverId, path, retried });
    void (async () => {
      try {
        await openProject(path);
        if (state.kind === "submitting" && state.id === id) {
          setState({ kind: "idle" });
        }
      } catch (error: unknown) {
        if (state.kind !== "submitting" || state.id !== id) {
          return;
        }
        // Retry at most once on transport drops; daemon rejections resolve `{ ok: false }` above,
        // and `project.add.request` is idempotent on the daemon by resolved root path.
        if (!retried && isDaemonConnectionLostError(error)) {
          setState({
            kind: lastIsHostConnected ? "awaiting-reconnect" : "awaiting-connection",
            id,
            serverId,
            path,
            retried: true,
          });
          return;
        }
        setState({ kind: "idle" });
      }
    })();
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
      lastIsHostConnected = input.isHostConnected;
      if (state.kind === "awaiting-host" && input.hostChoiceMode !== "wait") {
        startHostChoice(state, input.chooseHost, input.hostChoiceMode === "explicit");
        return;
      }
      if (
        state.kind === "awaiting-first-host" &&
        input.hostChoiceMode !== "wait" &&
        input.hasHosts
      ) {
        startHostChoice(state, input.chooseHost, input.hostChoiceMode === "explicit");
        return;
      }
      if (state.kind === "awaiting-reconnect" && !input.isHostConnected) {
        setState({
          kind: "awaiting-connection",
          id: state.id,
          serverId: state.serverId,
          path: state.path,
          retried: state.retried,
        });
        return;
      }
      if (state.kind === "awaiting-connection" && input.isHostConnected) {
        startSubmit(state, input.openProject);
      }
    },
  };
}

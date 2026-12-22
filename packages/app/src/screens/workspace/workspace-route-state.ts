import type { DaemonHelloRejection } from "@getpaseo/client/internal/daemon-client";
import type { HostRuntimeConnectionStatus } from "@/runtime/host-runtime";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import type { WorkspaceRecoveryModel } from "@/workspace-recovery/model";

export type WorkspaceRouteState =
  | { kind: "ready" }
  | {
      kind: "reconnecting";
      hostName: string;
      connectionStatus: Exclude<HostRuntimeConnectionStatus, "online">;
      lastError: string | null;
      helloRejection: DaemonHelloRejection | null;
    }
  | {
      kind: "unreachable";
      hostName: string;
      connectionStatus: Extract<HostRuntimeConnectionStatus, "offline" | "error">;
      lastError: string | null;
      helloRejection: DaemonHelloRejection | null;
    }
  | { kind: "loading"; hostName: string; waitingFor: WorkspaceLoadingSource }
  | { kind: "missing"; hostName: string }
  | { kind: "needsHostUpgrade"; hostName: string }
  | {
      kind: "archived";
      hostName: string;
      recovery: Extract<WorkspaceRecoveryModel, { kind: "recoverable" }>;
    }
  | { kind: "recoveryUnavailable"; hostName: string; message: string }
  | { kind: "recoveryInspectionFailed"; hostName: string; error: string };

/**
 * What a missing workspace is waiting on. The local cache answers without the host; "connection"
 * and "workspace" wait on the host, first for it to connect, then for it to send the workspace.
 */
export type WorkspaceLoadingSource = "cache" | "connection" | "workspace";

/** The route states that cover the workspace with a gate view. */
export type GatedWorkspaceRouteState = Exclude<
  WorkspaceRouteState,
  { kind: "ready" | "reconnecting" }
>;

/** The state to cover the workspace with, or null when the workspace can be shown. */
export function selectGatedRouteState(state: WorkspaceRouteState): GatedWorkspaceRouteState | null {
  return state.kind === "ready" || state.kind === "reconnecting" ? null : state;
}

export function resolveWorkspaceRouteState(input: {
  hostName: string;
  connectionStatus: HostRuntimeConnectionStatus;
  lastError: string | null;
  helloRejection?: DaemonHelloRejection | null;
  workspace: WorkspaceDescriptor | null;
  hasHydratedWorkspaces: boolean;
  /** The host's cached directory has been read, so a workspace it holds is in the store. */
  hasRestoredCachedDirectory: boolean;
  recovery: WorkspaceRecoveryModel;
  /** The host has not yet said whether it holds this workspace archived. */
  isLookingUpArchive: boolean;
}): WorkspaceRouteState {
  const helloRejection = input.helloRejection ?? null;
  if (input.workspace) {
    if (input.connectionStatus === "online") {
      if (input.recovery.kind === "recoverable" && input.recovery.phase === "unarchiving") {
        return { kind: "archived", hostName: input.hostName, recovery: input.recovery };
      }
      return { kind: "ready" };
    }

    return {
      kind: "reconnecting",
      hostName: input.hostName,
      connectionStatus: input.connectionStatus,
      lastError: input.lastError,
      helloRejection,
    };
  }

  if (!input.hasRestoredCachedDirectory) {
    return { kind: "loading", hostName: input.hostName, waitingFor: "cache" };
  }

  // A host that is still connecting has not failed yet, so the workspace is still loading.
  if (input.connectionStatus === "connecting" || input.connectionStatus === "idle") {
    return { kind: "loading", hostName: input.hostName, waitingFor: "connection" };
  }

  if (input.connectionStatus !== "online") {
    return {
      kind: "unreachable",
      hostName: input.hostName,
      connectionStatus: input.connectionStatus,
      lastError: input.lastError,
      helloRejection,
    };
  }

  if (!input.hasHydratedWorkspaces) {
    return { kind: "loading", hostName: input.hostName, waitingFor: "workspace" };
  }
  if (input.recovery.kind === "idle") {
    if (input.isLookingUpArchive) {
      return { kind: "loading", hostName: input.hostName, waitingFor: "workspace" };
    }
    return { kind: "missing", hostName: input.hostName };
  }

  switch (input.recovery.kind) {
    case "checking":
      return { kind: "loading", hostName: input.hostName, waitingFor: "workspace" };
    case "needsHostUpgrade":
      return { kind: "needsHostUpgrade", hostName: input.hostName };
    case "recoverable":
      return { kind: "archived", hostName: input.hostName, recovery: input.recovery };
    case "unavailable":
      return {
        kind: "recoveryUnavailable",
        hostName: input.hostName,
        message: input.recovery.recovery.message,
      };
    case "unsupportedAction":
      return {
        kind: "recoveryUnavailable",
        hostName: input.hostName,
        message: "Update Paseo to unarchive this workspace.",
      };
    case "inspectionFailed":
      return {
        kind: "recoveryInspectionFailed",
        hostName: input.hostName,
        error: input.recovery.error,
      };
  }
}

import type { WorkspaceRecoveryState as AuthoritativeWorkspaceRecoveryState } from "@getpaseo/protocol/messages";

type AuthoritativeRecoverableWorkspace = Extract<
  AuthoritativeWorkspaceRecoveryState,
  { kind: "recoverable" }
>;

export type SupportedWorkspaceRecoveryAction = "unarchive" | "restore" | "recreate_directory";

const SUPPORTED_RECOVERY_ACTIONS: readonly SupportedWorkspaceRecoveryAction[] = [
  "unarchive",
  "restore",
  "recreate_directory",
];

function isSupportedRecoveryAction(action: string): action is SupportedWorkspaceRecoveryAction {
  return SUPPORTED_RECOVERY_ACTIONS.some((supported) => supported === action);
}

type SupportedRecoverableWorkspace = Omit<AuthoritativeRecoverableWorkspace, "action"> & {
  action: SupportedWorkspaceRecoveryAction;
};

export type WorkspaceRecoveryModel =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "needsHostUpgrade" }
  | {
      kind: "recoverable";
      recovery: SupportedRecoverableWorkspace;
      phase: "ready" | "unarchiving" | "failed";
      error: string | null;
    }
  | { kind: "unsupportedAction"; action: string }
  | {
      kind: "unavailable";
      recovery: Extract<AuthoritativeWorkspaceRecoveryState, { kind: "unavailable" }>;
    }
  | { kind: "inspectionFailed"; error: string };

export interface WorkspaceRecoveryController {
  state: WorkspaceRecoveryModel;
  unarchive: () => void;
  retryInspection: () => void;
}

function resolveRecoveryPhase(input: {
  pending: boolean;
  error: string | null;
}): "ready" | "unarchiving" | "failed" {
  if (input.pending) {
    return "unarchiving";
  }
  if (input.error) {
    return "failed";
  }
  return "ready";
}

function getSupportedRecovery(
  recovery: AuthoritativeWorkspaceRecoveryState | undefined,
): SupportedRecoverableWorkspace | null {
  if (recovery?.kind !== "recoverable") {
    return null;
  }
  if (!isSupportedRecoveryAction(recovery.action)) {
    return null;
  }
  return { ...recovery, action: recovery.action };
}

export function resolveWorkspaceRecoveryModel(input: {
  enabled: boolean;
  connected: boolean;
  hasClient: boolean;
  hasServerInfo: boolean;
  supportsRecovery: boolean;
  inspection: {
    pending: boolean;
    error: string | null;
    data: AuthoritativeWorkspaceRecoveryState | undefined;
  };
  unarchive: { pending: boolean; error: string | null };
}): WorkspaceRecoveryModel {
  const supportedRecovery = getSupportedRecovery(input.inspection.data);
  if (input.unarchive.pending && supportedRecovery) {
    return {
      kind: "recoverable",
      recovery: supportedRecovery,
      phase: "unarchiving",
      error: null,
    };
  }
  if (!input.enabled || !input.connected || !input.hasClient) {
    return { kind: "idle" };
  }
  if (!input.hasServerInfo) {
    return { kind: "checking" };
  }
  if (!input.supportsRecovery) {
    return { kind: "needsHostUpgrade" };
  }
  if (input.inspection.pending) {
    return { kind: "checking" };
  }
  if (input.inspection.error) {
    return { kind: "inspectionFailed", error: input.inspection.error };
  }
  if (input.inspection.data?.kind === "unavailable") {
    return { kind: "unavailable", recovery: input.inspection.data };
  }
  if (input.inspection.data?.kind === "recoverable" && !supportedRecovery) {
    return { kind: "unsupportedAction", action: input.inspection.data.action };
  }
  if (supportedRecovery) {
    return {
      kind: "recoverable",
      recovery: supportedRecovery,
      phase: resolveRecoveryPhase(input.unarchive),
      error: input.unarchive.error,
    };
  }
  return { kind: "checking" };
}

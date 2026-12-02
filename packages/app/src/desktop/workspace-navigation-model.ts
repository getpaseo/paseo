import type { WorkspaceDescriptor } from "@/stores/session-store";
import {
  readWorkspaceDeepLinkTarget,
  type WorkspaceDeepLinkTarget,
} from "@getpaseo/protocol/workspace-deep-link";

export function createWorkspaceLinkSelection(
  onChange: (target: WorkspaceDeepLinkTarget | null) => void,
) {
  let current: WorkspaceDeepLinkTarget | null = null;
  let closeConnection: (() => void) | null = null;

  function clearConnection() {
    const close = closeConnection;
    closeConnection = null;
    close?.();
  }

  function replace(target: WorkspaceDeepLinkTarget | null) {
    current = target;
    clearConnection();
    onChange(target);
  }

  return {
    accept(payload: unknown) {
      if (payload === null) {
        replace(null);
        return;
      }
      const next = readWorkspaceDeepLinkTarget(payload);
      if (!next || (current?.serverId === next.serverId && current.path === next.path)) return;
      replace(next);
    },
    isCurrent: (target: WorkspaceDeepLinkTarget | null) => current === target,
    replace,
    requestConnection(target: WorkspaceDeepLinkTarget, open: () => () => void) {
      if (current === target && !closeConnection) closeConnection = open();
    },
    isConnecting: (target: WorkspaceDeepLinkTarget) =>
      current === target && closeConnection !== null,
    handleReadError(target: WorkspaceDeepLinkTarget, report: () => void) {
      if (current !== target) return;
      replace(null);
      report();
    },
    reset() {
      current = null;
      clearConnection();
    },
  };
}

export type WorkspaceDeepLinkAction =
  | { kind: "connect-host" }
  | { kind: "wait-for-directory" }
  | { kind: "open-workspace"; workspaceId: string }
  | { kind: "register-project" };

export async function registerLinkedProject<T>(input: {
  confirm: () => Promise<boolean>;
  isCurrent: () => boolean;
  register: () => Promise<T>;
}): Promise<T | null> {
  if (!(await input.confirm()) || !input.isCurrent()) return null;
  return input.register();
}

export function resolveWorkspaceDeepLinkAction(input: {
  target: WorkspaceDeepLinkTarget;
  hostExists: boolean;
  directoryReady: boolean;
  workspaces: Iterable<WorkspaceDescriptor>;
}): WorkspaceDeepLinkAction {
  if (!input.hostExists) return { kind: "connect-host" };
  if (!input.directoryReady) return { kind: "wait-for-directory" };

  for (const workspace of input.workspaces) {
    if (workspace.workspaceDirectory === input.target.path) {
      return { kind: "open-workspace", workspaceId: workspace.id };
    }
  }

  return { kind: "register-project" };
}

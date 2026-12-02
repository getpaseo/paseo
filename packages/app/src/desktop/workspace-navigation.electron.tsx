import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkspaceDeepLinkTarget } from "@getpaseo/protocol/workspace-deep-link";
import { getDesktopHost } from "@/desktop/host";
import { listenToDesktopEvent } from "@/desktop/electron/events";
import { useAddHost } from "@/hosts/add-host";
import { useOpenProject } from "@/hooks/use-open-project";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useDirectoryDemand } from "@/hooks/use-directory-demand";
import { useToast } from "@/contexts/toast-context";
import { useHostRegistryLoaded, useHostRuntimeIsConnected, useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { confirmDialog } from "@/utils/confirm-dialog";
import {
  createWorkspaceLinkSelection,
  registerLinkedProject,
  resolveWorkspaceDeepLinkAction,
} from "./workspace-navigation-model";

function WorkspaceTargetResolver({
  target,
  isCurrent,
  onHandled,
  onDirectoryReadError,
}: {
  target: WorkspaceDeepLinkTarget;
  isCurrent: () => boolean;
  onHandled: () => void;
  onDirectoryReadError: () => void;
}) {
  const isConnected = useHostRuntimeIsConnected(target.serverId);
  const hasLiveDirectory = useSessionStore(
    (state) => state.sessions[target.serverId]?.hasLiveWorkspaceDirectory ?? false,
  );
  const handleReadError = useCallback(() => {
    if (!useSessionStore.getState().sessions[target.serverId]?.hasLiveWorkspaceDirectory) {
      onDirectoryReadError();
    }
  }, [onDirectoryReadError, target]);
  useDirectoryDemand(target.serverId, handleReadError);
  const workspaces = useSessionStore(
    (state) => state.sessions[target.serverId]?.workspaces ?? EMPTY_WORKSPACES,
  );
  const openProject = useStableEvent(useOpenProject(target.serverId));
  const toast = useToast();
  const attemptRef = useRef<WorkspaceDeepLinkTarget | null>(null);
  const action = resolveWorkspaceDeepLinkAction({
    target,
    hostExists: true,
    directoryReady: isConnected && hasLiveDirectory,
    workspaces: workspaces.values(),
  });
  const workspaceId = action.kind === "open-workspace" ? action.workspaceId : null;

  useEffect(() => {
    if (!isCurrent()) return;
    if (workspaceId) {
      navigateToWorkspace({ serverId: target.serverId, workspaceId });
      onHandled();
      return;
    }
    if (action.kind !== "register-project") return;
    if (attemptRef.current === target) return;
    attemptRef.current = target;
    void (async () => {
      try {
        const result = await registerLinkedProject({
          confirm: () =>
            confirmDialog({
              title: "Add project from link?",
              message: `Host: ${target.serverId}\nDirectory: ${target.path}`,
              confirmLabel: "Add project",
              defaultToCancel: true,
            }),
          isCurrent,
          register: async () => {
            const latest = useSessionStore.getState().sessions[target.serverId];
            const latestAction = resolveWorkspaceDeepLinkAction({
              target,
              hostExists: !!latest,
              directoryReady: latest?.hasLiveWorkspaceDirectory === true,
              workspaces: latest?.workspaces.values() ?? [],
            });
            if (latestAction.kind === "open-workspace") {
              navigateToWorkspace({
                serverId: target.serverId,
                workspaceId: latestAction.workspaceId,
              });
              return null;
            }
            if (latestAction.kind === "register-project") return openProject(target.path);
            toast.error("The workspace directory changed. Open the link again to retry.");
            return null;
          },
        });
        if (result && !result.ok) toast.error(result.error ?? "Could not open the linked project.");
      } catch {
        toast.error("Could not open the linked project.");
      } finally {
        onHandled();
      }
    })();
  }, [action.kind, isCurrent, onHandled, openProject, target, toast, workspaceId]);

  return null;
}

const EMPTY_WORKSPACES = new Map();

export function WorkspaceNavigationListener() {
  const hosts = useHosts();
  const hostRegistryLoaded = useHostRegistryLoaded();
  const [target, setTarget] = useState<WorkspaceDeepLinkTarget | null>(null);
  const toast = useToast();
  const dismissDirectoryError = useRef<(() => void) | null>(null);
  const [selection] = useState(() =>
    createWorkspaceLinkSelection((next) => {
      dismissDirectoryError.current?.();
      dismissDirectoryError.current = null;
      setTarget(next);
    }),
  );
  const isCurrent = useCallback(() => selection.isCurrent(target), [selection, target]);
  const handleTargetHandled = useCallback(() => {
    if (isCurrent()) selection.replace(null);
  }, [isCurrent, selection]);
  const handleDirectoryReadError = useCallback(() => {
    if (!target) return;
    selection.handleReadError(target, () => {
      dismissDirectoryError.current = toast.show(
        "Could not load workspaces from this host. Open the link again to retry.",
        { variant: "error", durationMs: null },
      );
    });
  }, [selection, target, toast]);
  const handleAddedHost = useCallback(
    (serverId: string) => {
      if (!target || !isCurrent()) return;
      if (serverId !== target.serverId) {
        toast.error("The connected host does not match the workspace link.");
        handleTargetHandled();
        return;
      }
      selection.replace({ ...target });
    },
    [handleTargetHandled, isCurrent, selection, target, toast],
  );
  const addRemoteSshHost = useAddHost({
    method: "ssh",
    onAdded: handleAddedHost,
    onDismiss: handleTargetHandled,
  });
  const hostExists = !!target && hosts.some((host) => host.serverId === target.serverId);

  useEffect(() => {
    if (hostRegistryLoaded && target && !hostExists) {
      selection.requestConnection(target, addRemoteSshHost);
    }
  }, [addRemoteSshHost, hostExists, hostRegistryLoaded, selection, target]);

  useEffect(() => {
    const host = getDesktopHost();
    const ready = host?.workspaceNavigation?.ready;
    if (typeof host?.events?.on !== "function" || typeof ready !== "function") return;

    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void (async () => {
      const dispose = await listenToDesktopEvent("open-workspace", (payload) => {
        if (!disposed) selection.accept(payload);
      });
      if (disposed) {
        dispose();
        return;
      }
      unsubscribe = dispose;
      await ready();
    })().catch(() => undefined);

    return () => {
      disposed = true;
      unsubscribe?.();
      selection.reset();
      dismissDirectoryError.current?.();
      dismissDirectoryError.current = null;
    };
  }, [selection]);

  if (!target || !hostRegistryLoaded || !hostExists || selection.isConnecting(target)) return null;
  return (
    <WorkspaceTargetResolver
      key={`${target.serverId}\u0000${target.path}`}
      target={target}
      isCurrent={isCurrent}
      onHandled={handleTargetHandled}
      onDirectoryReadError={handleDirectoryReadError}
    />
  );
}

import { useCallback } from "react";
import { router } from "expo-router";
import { useActionHandler } from "@/actions";
import { resolveOpenNewWorkspaceRoute } from "@/components/sidebar/sidebar-nav-rows";
import { useHosts } from "@/runtime/host-runtime";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";

export function useGlobalNewWorkspaceAction() {
  const selection = useActiveWorkspaceSelection();
  const serverId = selection?.serverId ?? null;
  const workspaceId = selection?.workspaceId ?? null;
  const hosts = useHosts();

  const handle = useCallback(() => {
    if (hosts.length === 0) {
      return { handled: false } as const;
    }
    router.navigate(
      resolveOpenNewWorkspaceRoute(useSessionStore.getState(), serverId, workspaceId) as never,
    );
  }, [hosts.length, serverId, workspaceId]);

  useActionHandler("paseo/workspace.new", handle, { enabled: hosts.length > 0 });
}

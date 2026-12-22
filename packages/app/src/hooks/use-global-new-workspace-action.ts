import { useCallback } from "react";
import { router } from "expo-router";
import { useActionHandler } from "@/actions";
import { resolveOpenNewWorkspaceRoute } from "@/components/sidebar/sidebar-nav-rows";
import { useGetCurrentRouteLocation } from "@/navigation/route-location";
import { useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";

export function useGlobalNewWorkspaceAction() {
  const getRouteLocation = useGetCurrentRouteLocation();
  const hosts = useHosts();

  const handle = useCallback(() => {
    if (hosts.length === 0) {
      return { handled: false } as const;
    }
    const selection = getRouteLocation().activeWorkspace;
    router.navigate(
      resolveOpenNewWorkspaceRoute(
        useSessionStore.getState(),
        selection?.serverId ?? null,
        selection?.workspaceId ?? null,
      ) as never,
    );
  }, [getRouteLocation, hosts.length]);

  useActionHandler("paseo/workspace.new", handle, { enabled: hosts.length > 0 });
}

import { useCallback } from "react";
import { useActionHandler } from "@/actions";
import { useOpenNewWorkspace } from "@/components/sidebar/sidebar-nav-rows";
import { useHosts } from "@/runtime/host-runtime";

export function useGlobalNewWorkspaceAction() {
  const openNewWorkspace = useOpenNewWorkspace();
  const hosts = useHosts();

  const handle = useCallback(() => {
    if (hosts.length === 0) {
      return { handled: false } as const;
    }
    openNewWorkspace();
  }, [openNewWorkspace, hosts.length]);

  useActionHandler("paseo.workspace.new", handle, { enabled: hosts.length > 0 });
}

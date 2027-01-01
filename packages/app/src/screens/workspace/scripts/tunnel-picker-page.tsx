import { useCallback, useEffect, useMemo, type ReactElement } from "react";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { TunnelProviderMenuItems, type TunnelProvidersLoad } from "@/tunnels/provider-picker";
import type { WorkspaceScriptActions } from "./use-workspace-script-actions";

type WorkspaceScript = WorkspaceDescriptor["scripts"][number];

function providersLoad(actions: WorkspaceScriptActions): TunnelProvidersLoad {
  const { tunnelProvidersStatus, tunnelProviders } = actions;
  if (tunnelProvidersStatus === "error") {
    return { status: "error", message: actions.tunnelProvidersError };
  }
  if (
    tunnelProvidersStatus === "loading" ||
    (tunnelProvidersStatus === "idle" && tunnelProviders.length === 0)
  ) {
    return { status: "loading" };
  }
  return { status: "ready", providers: tunnelProviders };
}

/**
 * Shared tunnel provider picker page rendered inside both the desktop Scripts popover flyout
 * and the compact Workspace actions bottom sheet.
 */
export function TunnelProvidersPage({
  script,
  actions,
}: {
  script: WorkspaceScript;
  actions: WorkspaceScriptActions;
}): ReactElement {
  const { loadTunnelProviders, openTunnel } = actions;

  useEffect(() => {
    loadTunnelProviders();
  }, [loadTunnelProviders]);

  const load = useMemo(() => providersLoad(actions), [actions]);
  const handleSelect = useCallback(
    (providerId: string) => openTunnel(script, providerId),
    [openTunnel, script],
  );

  return (
    <TunnelProviderMenuItems
      load={load}
      onRetry={loadTunnelProviders}
      onSelect={handleSelect}
      disabled={actions.isOpeningTunnel(script.scriptName)}
      // The menu stays open to show the tunnel connecting.
      closeOnSelect={false}
      testID={`workspace-scripts-tunnel-${script.scriptName}`}
    />
  );
}

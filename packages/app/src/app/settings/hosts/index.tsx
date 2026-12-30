import { Redirect } from "expo-router";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { useLastSettingsServerId } from "@/navigation/settings-presentation/entry-route";
import { useHosts } from "@/runtime/host-runtime";
import { useLastWorkspaceServerId } from "@/stores/navigation-active-workspace-store";
import { resolveActiveHostServerId } from "@/types/host-connection";
import { buildSettingsHostSectionRoute, buildSettingsRoute } from "@/utils/host-routes";

function ActiveHostRedirect() {
  const hosts = useHosts();
  const lastSettingsServerId = useLastSettingsServerId();
  const workspaceServerId = useLastWorkspaceServerId();
  const localServerId = useLocalDaemonServerId();
  const serverId = resolveActiveHostServerId({
    preferred: [lastSettingsServerId, workspaceServerId, localServerId],
    hosts,
  });
  return (
    <Redirect
      href={serverId ? buildSettingsHostSectionRoute(serverId, "connection") : buildSettingsRoute()}
    />
  );
}

export default function SettingsHostsRoute() {
  return (
    <HostRouteBootstrapBoundary allowDaemonError>
      <ActiveHostRedirect />
    </HostRouteBootstrapBoundary>
  );
}

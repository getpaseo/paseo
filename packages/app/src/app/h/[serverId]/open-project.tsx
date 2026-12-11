// COMPAT(hostOpenProjectRoute): added 2026-06-11, remove after 2026-12-11.
import { Redirect } from "expo-router";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { useHostRouteServerId } from "@/navigation/host-route-context";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";

export default function HostOpenProjectRoute() {
  const serverId = useHostRouteServerId();
  return (
    <HostRouteBootstrapBoundary>
      <Redirect href={buildNewWorkspaceRoute(serverId ? { serverId } : undefined)} />
    </HostRouteBootstrapBoundary>
  );
}

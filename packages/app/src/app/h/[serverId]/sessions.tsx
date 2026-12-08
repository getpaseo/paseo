import { Redirect } from "expo-router";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { useHostRouteServerId } from "@/navigation/host-route-context";
import { buildHostRootRoute } from "@/utils/host-routes";

export default function LegacyHostSessionsRoute() {
  const serverId = useHostRouteServerId();
  return (
    <HostRouteBootstrapBoundary>
      <Redirect href={serverId ? buildHostRootRoute(serverId) : "/"} />
    </HostRouteBootstrapBoundary>
  );
}

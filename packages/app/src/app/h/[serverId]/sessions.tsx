// COMPAT(sessionsRoute): added in v0.21.0, remove after 2027-06-08 once stored links and paseo://sessions links are retired.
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

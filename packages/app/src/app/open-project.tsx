// COMPAT(openProjectRoute): added 2026-12-10, remove after 2027-06-10 once stored links and paseo://open-project links are retired.
import { Redirect } from "expo-router";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";

export default function OpenProjectRoute() {
  return (
    <HostRouteBootstrapBoundary>
      <Redirect href={buildNewWorkspaceRoute()} />
    </HostRouteBootstrapBoundary>
  );
}

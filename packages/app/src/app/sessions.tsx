// COMPAT(sessionsRoute): added in v0.21.0, remove after 2027-06-08 once stored links and paseo://sessions links are retired.
import { Redirect } from "expo-router";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";

export default function LegacySessionsRoute() {
  return (
    <HostRouteBootstrapBoundary>
      <Redirect href="/" />
    </HostRouteBootstrapBoundary>
  );
}

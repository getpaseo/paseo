import { Redirect } from "expo-router";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";

export default function LegacySessionsRoute() {
  return (
    <HostRouteBootstrapBoundary>
      <Redirect href="/" />
    </HostRouteBootstrapBoundary>
  );
}

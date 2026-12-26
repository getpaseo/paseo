import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { PluginsScreen } from "@/plugins/gallery";

export default function PluginsRoute() {
  return (
    <HostRouteBootstrapBoundary>
      <PluginsScreen />
    </HostRouteBootstrapBoundary>
  );
}

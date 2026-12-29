import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { LazySettingsScreen } from "@/screens/lazy-settings-screen";

const HOSTS_VIEW = { kind: "section" as const, section: "hosts" as const };

export default function SettingsHostsSectionRoute() {
  return (
    <HostRouteBootstrapBoundary allowDaemonError>
      <LazySettingsScreen view={HOSTS_VIEW} />
    </HostRouteBootstrapBoundary>
  );
}

import { useLocalSearchParams } from "expo-router";
import { useMemo } from "react";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { LazySettingsScreen } from "@/screens/lazy-settings-screen";
import { normalizeProjectSettingsRouteId } from "@/utils/host-routes";

export default function SettingsHostProjectsRoute() {
  const params = useLocalSearchParams<{ serverId?: string | string[]; returnToDraft?: string }>();
  const serverId = normalizeProjectSettingsRouteId(params.serverId);
  const returnToDraft = params.returnToDraft === "1";
  const view = useMemo(
    () => ({ kind: "host" as const, serverId, section: "projects" as const, returnToDraft }),
    [serverId, returnToDraft],
  );

  return (
    <HostRouteBootstrapBoundary>
      <LazySettingsScreen view={view} />
    </HostRouteBootstrapBoundary>
  );
}

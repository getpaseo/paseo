import { useLocalSearchParams } from "expo-router";
import { useMemo } from "react";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { LazySettingsScreen } from "@/screens/lazy-settings-screen";
import { NEW_AGENT_PROFILE_ROUTE_ID, normalizeProjectSettingsRouteId } from "@/utils/host-routes";

export default function SettingsHostAgentProfileRoute() {
  const params = useLocalSearchParams<{
    serverId?: string | string[];
    profileId?: string | string[];
  }>();
  const serverId = normalizeProjectSettingsRouteId(params.serverId);
  const routeId = normalizeProjectSettingsRouteId(params.profileId);
  const view = useMemo(
    () => ({
      kind: "agentProfile" as const,
      serverId,
      profileId: routeId === NEW_AGENT_PROFILE_ROUTE_ID ? null : routeId,
    }),
    [routeId, serverId],
  );

  return (
    <HostRouteBootstrapBoundary>
      <LazySettingsScreen view={view} />
    </HostRouteBootstrapBoundary>
  );
}

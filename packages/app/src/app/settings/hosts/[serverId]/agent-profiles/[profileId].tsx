import { useRoute } from "expo-router";
import { useMemo } from "react";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { LazySettingsScreen } from "@/screens/lazy-settings-screen";
import {
  agentProfileIdFromRouteSegment,
  normalizeProjectSettingsRouteId,
} from "@/utils/host-routes";

export default function SettingsHostAgentProfileRoute() {
  // The route's params arrive decoded from the path. `useLocalSearchParams` decodes them a second
  // time, which turns a stored ID's `%2F` into `/`.
  const params = useRoute().params as { serverId?: string; profileId?: string } | undefined;
  const serverId = normalizeProjectSettingsRouteId(params?.serverId);
  const profileId = agentProfileIdFromRouteSegment(
    normalizeProjectSettingsRouteId(params?.profileId),
  );
  const view = useMemo(
    () => ({ kind: "agentProfile" as const, serverId, profileId }),
    [profileId, serverId],
  );

  return (
    <HostRouteBootstrapBoundary>
      <LazySettingsScreen view={view} />
    </HostRouteBootstrapBoundary>
  );
}

import { Redirect, useLocalSearchParams } from "expo-router";
import { useMemo } from "react";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { useIsCompactFormFactor } from "@/constants/layout";
import { LazySettingsScreen } from "@/screens/lazy-settings-screen";
import { buildSettingsHostSectionRoute, buildSettingsRoute } from "@/utils/host-routes";

export default function SettingsHostIndexRoute() {
  const params = useLocalSearchParams<{ serverId?: string }>();
  const serverId = typeof params.serverId === "string" ? params.serverId.trim() : "";
  const isCompactLayout = useIsCompactFormFactor();
  const view = useMemo(() => ({ kind: "hostRoot" as const, serverId }), [serverId]);

  if (!serverId) {
    return <Redirect href={buildSettingsRoute()} />;
  }

  // The rail lists the host's pages in a wide window.
  if (!isCompactLayout) {
    return <Redirect href={buildSettingsHostSectionRoute(serverId, "connection")} />;
  }

  return (
    <HostRouteBootstrapBoundary allowDaemonError>
      <LazySettingsScreen view={view} />
    </HostRouteBootstrapBoundary>
  );
}

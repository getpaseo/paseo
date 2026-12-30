import { Redirect, useLocalSearchParams } from "expo-router";
import { useMemo } from "react";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { LazySettingsScreen } from "@/screens/lazy-settings-screen";
import {
  buildPluginsRoute,
  buildSettingsHostSectionRoute,
  isHostSectionSlug,
  normalizeHostSectionSlug,
} from "@/utils/host-routes";

export default function SettingsHostSectionRoute() {
  const params = useLocalSearchParams<{ serverId?: string; hostSection?: string }>();
  const serverId = typeof params.serverId === "string" ? params.serverId.trim() : "";
  const rawSection = typeof params.hostSection === "string" ? params.hostSection : "";
  const normalized = normalizeHostSectionSlug(rawSection);
  const section = normalized ?? "daemon";
  const view = useMemo(
    () => (section === "plugins" ? null : { kind: "host" as const, serverId, section }),
    [serverId, section],
  );

  if (normalized && !isHostSectionSlug(rawSection) && serverId) {
    return <Redirect href={buildSettingsHostSectionRoute(serverId, normalized)} />;
  }

  if (!view) return <Redirect href={buildPluginsRoute()} />;

  // The connection page works without the host, so it stays open when the daemon fails to start.
  return (
    <HostRouteBootstrapBoundary allowDaemonError={section === "connection"}>
      <LazySettingsScreen view={view} />
    </HostRouteBootstrapBoundary>
  );
}

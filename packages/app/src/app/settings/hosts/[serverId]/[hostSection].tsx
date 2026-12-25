import { Redirect, useLocalSearchParams } from "expo-router";
import { useMemo } from "react";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { PluginSettingsRedirect } from "@/plugins/gallery";
import { LazySettingsScreen } from "@/screens/lazy-settings-screen";
import {
  buildClientHostSettingsRoute,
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

  if (rawSection === "connections" && serverId) {
    return <Redirect href={buildClientHostSettingsRoute(serverId)} />;
  }

  if (normalized && !isHostSectionSlug(rawSection) && serverId) {
    return <Redirect href={buildSettingsHostSectionRoute(serverId, normalized)} />;
  }

  if (!view) return <PluginSettingsRedirect serverId={serverId} href={buildPluginsRoute()} />;

  return (
    <HostRouteBootstrapBoundary>
      <LazySettingsScreen view={view} />
    </HostRouteBootstrapBoundary>
  );
}

import { useLocalSearchParams } from "expo-router";
import { useMemo } from "react";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { PluginScreen } from "@/plugins/gallery";

/** An installed plugin's page. A settings tab chosen on it arrives as `screenId`. */
export default function PluginPageRoute() {
  const { serverId, pluginId, screenId } = useLocalSearchParams<{
    serverId: string;
    pluginId: string;
    screenId?: string;
  }>();
  const subject = useMemo(
    () => ({ kind: "installed" as const, serverId, pluginId, screenId }),
    [serverId, pluginId, screenId],
  );
  return (
    <HostRouteBootstrapBoundary>
      <PluginScreen subject={subject} />
    </HostRouteBootstrapBoundary>
  );
}

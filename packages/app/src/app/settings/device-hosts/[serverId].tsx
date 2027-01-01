import { Redirect, useLocalSearchParams } from "expo-router";
import { buildSettingsHostSectionRoute, buildSettingsHostsRoute } from "@/utils/host-routes";

/** The host's connection page before it moved in with the host's other pages. */
export default function LegacyDeviceHostRoute() {
  const params = useLocalSearchParams<{ serverId?: string }>();
  const serverId = typeof params.serverId === "string" ? params.serverId.trim() : "";
  return (
    <Redirect
      href={
        serverId ? buildSettingsHostSectionRoute(serverId, "connection") : buildSettingsHostsRoute()
      }
    />
  );
}

import { Redirect, useLocalSearchParams } from "expo-router";
import { buildPluginPageRoute } from "@/plugins/gallery";
import { buildPluginSettingsRoute } from "@/plugins/settings/routes";

export default function SettingsPluginRoute() {
  const { serverId, pluginId, screenId } = useLocalSearchParams<{
    serverId: string;
    pluginId: string;
    screenId?: string;
  }>();
  return (
    <Redirect
      href={
        screenId
          ? buildPluginSettingsRoute(serverId, pluginId, screenId)
          : buildPluginPageRoute(serverId, pluginId)
      }
    />
  );
}

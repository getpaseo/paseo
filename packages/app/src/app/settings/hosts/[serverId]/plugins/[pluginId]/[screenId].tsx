import { Redirect, useLocalSearchParams } from "expo-router";
import { buildPluginSettingsRoute } from "@/plugins/settings/routes";

export default function SettingsPluginScreenRoute() {
  const { serverId, pluginId, screenId } = useLocalSearchParams<{
    serverId: string;
    pluginId: string;
    screenId: string;
  }>();
  return <Redirect href={buildPluginSettingsRoute(serverId, pluginId, screenId)} />;
}

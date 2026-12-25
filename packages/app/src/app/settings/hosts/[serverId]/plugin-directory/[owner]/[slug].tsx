import { useLocalSearchParams } from "expo-router";
import { buildPluginListingRoute, PluginSettingsRedirect } from "@/plugins/gallery";

export default function SettingsPluginListingRoute() {
  const { serverId, owner, slug } = useLocalSearchParams<{
    serverId: string;
    owner: string;
    slug: string;
  }>();
  return (
    <PluginSettingsRedirect
      serverId={serverId}
      href={buildPluginListingRoute(`${owner}/${slug}`, serverId)}
    />
  );
}

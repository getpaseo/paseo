import { Redirect, useLocalSearchParams } from "expo-router";
import { buildPluginListingRoute } from "@/plugins/gallery";

export default function SettingsPluginListingRoute() {
  const { serverId, owner, slug } = useLocalSearchParams<{
    serverId: string;
    owner: string;
    slug: string;
  }>();
  return <Redirect href={buildPluginListingRoute(`${owner}/${slug}`, serverId)} />;
}

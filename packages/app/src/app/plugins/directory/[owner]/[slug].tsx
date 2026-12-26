import { useLocalSearchParams } from "expo-router";
import { useMemo } from "react";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { PluginScreen } from "@/plugins/gallery";

/** A plugin directory listing's page, by its `owner/slug` ID. */
export default function PluginListingRoute() {
  const { owner, slug, serverId } = useLocalSearchParams<{
    owner: string;
    slug: string;
    serverId?: string;
  }>();
  const subject = useMemo(
    () => ({ kind: "listing" as const, listingId: `${owner}/${slug}`, serverId }),
    [owner, slug, serverId],
  );
  return (
    <HostRouteBootstrapBoundary>
      <PluginScreen subject={subject} />
    </HostRouteBootstrapBoundary>
  );
}

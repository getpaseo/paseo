import { useLocalSearchParams } from "expo-router";
import { useMemo } from "react";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { PluginScreen } from "@/plugins/gallery";

/** A plugin directory listing's page, by its `owner/slug` ID. */
export default function PluginListingRoute() {
  const { owner, slug } = useLocalSearchParams<{ owner: string; slug: string }>();
  const subject = useMemo(
    () => ({ kind: "listing" as const, listingId: `${owner}/${slug}` }),
    [owner, slug],
  );
  return (
    <HostRouteBootstrapBoundary>
      <PluginScreen subject={subject} />
    </HostRouteBootstrapBoundary>
  );
}

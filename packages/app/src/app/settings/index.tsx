import { Redirect, type Href } from "expo-router";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { useIsCompactFormFactor } from "@/constants/layout";
import { LazySettingsScreen } from "@/screens/lazy-settings-screen";
import { useSettingsEntryRoute } from "@/navigation/settings-presentation/entry-route";

const ROOT_VIEW = { kind: "root" as const };

function SettingsIndexRouteContent() {
  const isCompactLayout = useIsCompactFormFactor();
  const entryRoute = useSettingsEntryRoute();

  if (!isCompactLayout) {
    return <Redirect href={entryRoute as Href} />;
  }

  return <LazySettingsScreen view={ROOT_VIEW} />;
}

export default function SettingsIndexRoute() {
  return (
    <HostRouteBootstrapBoundary allowDaemonError>
      <SettingsIndexRouteContent />
    </HostRouteBootstrapBoundary>
  );
}

import { Redirect } from "expo-router";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { useIsCompactFormFactor } from "@/constants/layout";
import { LazySettingsScreen } from "@/screens/lazy-settings-screen";
import { buildSettingsSectionRoute } from "@/utils/host-routes";

const ROOT_VIEW = { kind: "root" as const };

function SettingsIndexRouteContent() {
  const isCompactLayout = useIsCompactFormFactor();

  if (!isCompactLayout) {
    return <Redirect href={buildSettingsSectionRoute("general")} />;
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

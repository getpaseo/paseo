import { Redirect } from "expo-router";
import { useIsCompactFormFactor } from "@/constants/layout";
import { LazySettingsScreen } from "@/screens/lazy-settings-screen";
import { buildSettingsSectionRoute } from "@/utils/host-routes";

const ROOT_VIEW = { kind: "root" as const };

export default function SettingsIndexRoute() {
  const isCompactLayout = useIsCompactFormFactor();

  if (!isCompactLayout) {
    return <Redirect href={buildSettingsSectionRoute("general")} />;
  }

  return <LazySettingsScreen view={ROOT_VIEW} />;
}

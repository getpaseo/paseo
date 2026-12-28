import { LazySettingsScreen } from "@/screens/lazy-settings-screen";

const HOSTS_VIEW = { kind: "section" as const, section: "hosts" as const };

export default function SettingsHostsSectionRoute() {
  return <LazySettingsScreen view={HOSTS_VIEW} />;
}

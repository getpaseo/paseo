import { createLazyPanel } from "@/panels/lazy-panel";
import { PanelLoading } from "@/panels/panel-loading";
import type { SettingsScreenProps } from "@/screens/settings-screen";

// SettingsScreen pulls in all settings sections and project/host pages, so load it on first
// visit to any settings route instead of shipping it in the initial entry bundle.
export const LazySettingsScreen = createLazyPanel<SettingsScreenProps>(
  async () => (await import("@/screens/settings-screen")).default,
  <PanelLoading testID="settings-screen-loading" />,
);

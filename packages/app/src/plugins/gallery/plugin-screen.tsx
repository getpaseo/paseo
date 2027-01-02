import { router } from "expo-router";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PageLayout } from "@/components/page-layout";
import { SettingsBackLink } from "@/components/settings";
import { useIsCompactFormFactor } from "@/constants/layout";
import { buildPluginsRoute } from "@/utils/host-routes";
import type { PluginPageSubject } from "./page-settings";
import { PluginPage } from "./plugin-page";
import { usePluginGallery } from "./use-plugin-gallery";

function backToPlugins() {
  router.dismissTo(buildPluginsRoute());
}

/** One plugin's page, for every host. */
export function PluginScreen({ subject }: { subject: PluginPageSubject }) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const gallery = usePluginGallery();
  return (
    <PageLayout keyboardAware width="wide" onBack={backToPlugins} testID="plugin-page">
      {compact ? null : (
        <View style={styles.top}>
          <SettingsBackLink
            label={t("settings.plugins.screens.backToPlugins")}
            onPress={backToPlugins}
          />
        </View>
      )}
      <PluginPage
        // Another plugin starts on its own tab.
        key={
          subject.kind === "installed"
            ? `${subject.serverId}/${subject.pluginId}`
            : subject.listingId
        }
        gallery={gallery}
        subject={subject}
        onBack={backToPlugins}
      />
    </PageLayout>
  );
}

const styles = StyleSheet.create((theme) => ({
  top: { flexDirection: "row", marginBottom: theme.spacing[4] },
}));

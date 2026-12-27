import { isIOS } from "@/constants/platform";
import { useCallback, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, Text, useWindowDimensions, View } from "react-native";
import { useRouter } from "expo-router";
import Settings from "lucide-react-native/icons/settings";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { PaseoLogo } from "@/components/icons/paseo-logo";
import { mapLayout } from "@/components/ui/control-geometry";
import {
  iconButtonChromeGlyphSize,
  iconButtonChromeHang,
  mutedIconColorMapping,
} from "@/components/ui/icon-button-chrome";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { useIsCompactFormFactor } from "@/constants/layout";
import { formatVersionWithPrefix } from "@/desktop/updates/desktop-updates";
import type { Theme } from "@/styles/theme";
import { resolveAppVersion } from "@/utils/app-version";
import { WindowChromeRegion, WindowChromeSafeArea } from "@/utils/desktop-window";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import { ConnectButtons } from "./internal/connect-buttons";
import { InstallGuide } from "./internal/install-guide";
import { useFirstOnlineHost } from "./internal/use-first-online-host";

const LOGO_SIZE = 72;
// On a short phone the logo gives up its room so the steps and the buttons fit without scrolling.
const SHORT_LOGO_SIZE = 48;
const SHORT_WINDOW_HEIGHT = 700;
const COLUMN_WIDTH = 420;

/** The first screen of an app with no hosts: how to run Paseo on a computer, and how to connect. */
export function WelcomeScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const isCompact = useIsCompactFormFactor();
  const { height } = useWindowDimensions();
  const logoSize = isCompact && height < SHORT_WINDOW_HEIGHT ? SHORT_LOGO_SIZE : LOGO_SIZE;
  const onlineServerId = useFirstOnlineHost();

  useEffect(() => {
    if (!onlineServerId) return;
    router.replace(buildNewWorkspaceRoute({ serverId: onlineServerId }));
  }, [onlineServerId, router]);

  const openNewWorkspace = useCallback(
    (serverId: string) => router.replace(buildNewWorkspaceRoute({ serverId })),
    [router],
  );

  const contentContainerStyle = useMemo(
    () => ({
      flexGrow: 1,
      paddingTop: insets.top,
      paddingBottom: insets.bottom,
      paddingLeft: insets.left,
      paddingRight: insets.right,
    }),
    [insets.top, insets.bottom, insets.left, insets.right],
  );

  return (
    <View style={styles.root}>
      {/* The settings button sits in the top trailing corner, so only controls there push it down. */}
      <WindowChromeRegion corners="top-right">
        <WindowChromeSafeArea placement="below" />
      </WindowChromeRegion>
      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={contentContainerStyle}
        showsVerticalScrollIndicator={false}
        testID="welcome-screen"
      >
        <View style={[styles.page, isCompact && styles.pageCompact]}>
          <View style={styles.column}>
            <View style={[styles.hero, isCompact && styles.heroCompact]}>
              <PaseoLogo size={logoSize} cropped />
              <Text style={styles.title}>{t("onboarding.title")}</Text>
              <Text style={styles.subtitle}>{t("onboarding.subtitle")}</Text>
            </View>
            <InstallGuide />
            <View style={styles.divider}>
              <View style={styles.dividerLine} />
              <Text style={styles.dividerText}>{t("onboarding.alreadyRunning")}</Text>
              <View style={styles.dividerLine} />
            </View>
            <ConnectButtons onAdded={openNewWorkspace} />
          </View>
          <Text style={styles.version}>{formatVersionWithPrefix(resolveAppVersion())}</Text>
          <SettingsButton isCompact={isCompact} />
        </View>
      </ScrollView>
    </View>
  );
}

const ThemedSettings = withUnistyles(Settings);
const foregroundIconColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });

function SettingsButton({ isCompact }: { isCompact: boolean }) {
  const { t } = useTranslation();
  const router = useRouter();
  const openSettings = useCallback(() => router.push("/settings"), [router]);
  return (
    <View style={styles.settings}>
      <ToolbarButton
        size="large"
        compact={isCompact}
        label={t("onboarding.actions.settings")}
        onPress={openSettings}
        testID="welcome-open-settings"
      >
        <ThemedSettings
          size={iconButtonChromeGlyphSize("large", isCompact)}
          uniProps={isCompact ? foregroundIconColorMapping : mutedIconColorMapping}
        />
      </ToolbarButton>
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  // Puts the gear, not its button frame, on the page's padding.
  const settingsInset = mapLayout(iconButtonChromeHang("large"), (hang) => theme.spacing[6] + hang);
  return {
    root: {
      flex: 1,
      backgroundColor: theme.colors.surface0,
    },
    scrollView: {
      flex: 1,
    },
    page: {
      flexGrow: 1,
      alignItems: "center",
      padding: theme.spacing[6],
      gap: theme.spacing[4],
    },
    // The version line is the last thing on a phone, so it can sit close to the edge.
    pageCompact: {
      paddingTop: theme.spacing[4],
      paddingBottom: theme.spacing[2],
      gap: theme.spacing[2],
    },
    settings: {
      position: "absolute",
      top: settingsInset,
      right: settingsInset,
    },
    column: {
      width: "100%",
      maxWidth: COLUMN_WIDTH,
      flexGrow: 1,
      justifyContent: "center",
    },
    hero: {
      alignItems: "center",
      marginBottom: theme.spacing[8],
    },
    // On a phone the steps and buttons dock to the bottom, and the hero centres in what is left.
    heroCompact: {
      flexGrow: 1,
      justifyContent: "center",
      marginBottom: theme.spacing[6],
    },
    title: {
      // Line height adds the rest of the 30px the eye sees between the mark and the letters.
      marginTop: theme.spacing[6],
      color: theme.colors.foreground,
      fontSize: theme.fontSize["4xl"],
      lineHeight: theme.fontSize["4xl"] * 1.3,
      fontWeight: isIOS ? "600" : theme.fontWeight.medium,
      textAlign: "center",
    },
    subtitle: {
      marginTop: isIOS ? 10 : theme.spacing[1],
      color: theme.colors.foregroundMuted,
      fontSize: isIOS ? 17 : theme.fontSize.base,
      textAlign: "center",
    },
    divider: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[3],
      marginVertical: theme.spacing[6],
    },
    dividerLine: {
      flex: 1,
      height: isIOS ? StyleSheet.hairlineWidth : theme.borderWidth[1],
      backgroundColor: theme.colors.border,
    },
    dividerText: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
    },
    version: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
      textAlign: "center",
    },
  };
});

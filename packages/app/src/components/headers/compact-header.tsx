import { useCallback, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { router } from "expo-router";
import ArrowLeft from "lucide-react-native/icons/arrow-left";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { TitlebarDragSurface } from "@/components/desktop/titlebar-drag-surface";
import { HeaderToggleButton } from "@/components/headers/header-toggle-button";
import { SidebarMenuToggle } from "@/components/headers/sidebar-menu-toggle";
import {
  IconButtonChromeProvider,
  iconButtonChromeGlyphSize,
  mutedIconColorMapping,
} from "@/components/ui/icon-button-chrome";
import {
  HEADER_INNER_HEIGHT,
  compactHeaderInnerHeight,
  HEADER_TOP_PADDING_MOBILE,
} from "@/constants/layout";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import { WindowChromeSafeArea } from "@/utils/desktop-window";
import type { ShortcutKey } from "@/utils/format-shortcut";
import { useTopBand } from "@/window-layout";

const ThemedArrowLeft = withUnistyles(ArrowLeft);

const NO_SHORTCUT: ShortcutKey[] = [];

interface CompactHeaderProps {
  /** The leading island: the sidebar menu, or a back button. */
  navigation: "menu" | "back";
  inDesktopTitlebar?: boolean;
  /** Back button action. Defaults to navigating back. */
  onBack?: () => void;
  title?: string;
  titleTestID?: string;
  /** A line under the title. */
  subtitle?: ReactNode;
  /** Show a placeholder instead of the title while it loads. */
  loading?: boolean;
  /** Icon actions inherit the island chrome through the shared button primitives. */
  actions?: ReactNode;
  testID?: string;
}

/**
 * The phone header: the navigation button and the screen's actions sit in islands, with the title
 * left-aligned between them. Neither the header nor its islands draw a background, so it reads the
 * same in flow and floating over content (see `FloatingHeaderLayout`, whose fade gives the icons
 * contrast). The mobile row height comes from the window font scale, the same value the shell
 * layout reserves for it.
 * In a window's top band it takes the top bar's place, like the full header. The column hosting
 * it reserves any window-chrome corner it owns.
 */
export function CompactHeader({
  navigation,
  inDesktopTitlebar = false,
  onBack,
  title,
  titleTestID,
  subtitle,
  loading = false,
  actions,
  testID,
}: CompactHeaderProps) {
  const insets = useSafeAreaInsets();
  const { fontScale } = useViewportSnapshot();
  const inTopBand = useTopBand() !== null;
  const usesTitlebarHeight = inTopBand || inDesktopTitlebar;
  const rootStyle = useMemo(
    () => [
      styles.root,
      {
        paddingTop: insets.top + (usesTitlebarHeight ? 0 : HEADER_TOP_PADDING_MOBILE),
        marginLeft: insets.left,
        marginRight: insets.right,
      },
    ],
    [usesTitlebarHeight, insets.top, insets.left, insets.right],
  );

  return (
    <IconButtonChromeProvider value="header-island">
      <TitlebarDragSurface style={styles.chromeContainer}>
        <WindowChromeSafeArea placement="inline">
          <View style={rootStyle} testID={testID}>
            <View
              style={[
                usesTitlebarHeight
                  ? styles.titlebarRow
                  : [styles.row, { height: compactHeaderInnerHeight(fontScale) }],
                inDesktopTitlebar && styles.desktopTitlebarDividerSpace,
              ]}
            >
              <View style={styles.island}>
                {navigation === "menu" ? <SidebarMenuToggle /> : <BackButton onBack={onBack} />}
              </View>
              <View style={styles.titleGroup}>
                <CompactHeaderTitle
                  loading={loading}
                  title={title}
                  titleTestID={titleTestID}
                  subtitle={subtitle}
                />
              </View>
              {actions ? <View style={styles.actionsIsland}>{actions}</View> : null}
            </View>
          </View>
        </WindowChromeSafeArea>
      </TitlebarDragSurface>
    </IconButtonChromeProvider>
  );
}

function CompactHeaderTitle({
  loading,
  title,
  titleTestID,
  subtitle,
}: Pick<CompactHeaderProps, "title" | "titleTestID" | "subtitle"> & {
  loading: boolean;
}) {
  if (loading) {
    return <View style={styles.titleSkeleton} />;
  }
  return (
    <>
      {title ? (
        <Text
          style={subtitle ? styles.title : styles.singleLineTitle}
          numberOfLines={1}
          testID={titleTestID}
        >
          {title}
        </Text>
      ) : null}
      {subtitle}
    </>
  );
}

function BackButton({ onBack }: { onBack?: () => void }) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => {
    if (onBack) {
      onBack();
      return;
    }
    router.back();
  }, [onBack]);
  return (
    <HeaderToggleButton
      onPress={handlePress}
      tooltipLabel={t("common.actions.back")}
      tooltipKeys={NO_SHORTCUT}
      tooltipSide="right"
      testID="header-back-button"
      accessibilityRole="button"
      accessibilityLabel={t("common.actions.back")}
    >
      <ThemedArrowLeft size={iconButtonChromeGlyphSize("large")} uniProps={mutedIconColorMapping} />
    </HeaderToggleButton>
  );
}

const styles = StyleSheet.create((theme) => ({
  chromeContainer: {
    position: "relative",
  },
  root: {
    paddingHorizontal: theme.spacing[3],
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  titlebarRow: {
    height: HEADER_INNER_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  desktopTitlebarDividerSpace: {
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: "transparent",
  },
  titleGroup: {
    flex: 1,
    minWidth: 0,
    // Both title lines receive the remaining width; text alignment does not size the slot.
    alignItems: "stretch",
  },
  island: {
    flexDirection: "row",
    alignItems: "center",
  },
  actionsIsland: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 1,
    minWidth: 0,
  },
  title: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
    textAlign: "left",
  },
  // A title without a subtitle has the header to itself, so it reads one step larger.
  singleLineTitle: {
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
    textAlign: "left",
  },
  titleSkeleton: {
    width: 140,
    maxWidth: "100%",
    height: 22,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface3,
    opacity: 0.25,
  },
}));

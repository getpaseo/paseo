import { Fragment, useCallback, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { router } from "expo-router";
import ArrowLeft from "lucide-react-native/icons/arrow-left";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { TitlebarDragSurface } from "@/components/desktop/titlebar-drag-surface";
import { HeaderToggleButton } from "@/components/headers/header-toggle-button";
import { SidebarMenuToggle } from "@/components/headers/sidebar-menu-toggle";
import { FLOATING_GAP, FLOATING_RAIL } from "@/components/ui/floating-control";
import {
  iconButtonChromeGlyphSize,
  mutedIconColorMapping,
  useIconButtonChromeColorMapping,
} from "@/components/ui/icon-button-chrome";
import {
  ToolbarCapsule,
  ToolbarGroup,
  ToolbarPill,
  useToolbarStyle,
} from "@/components/ui/toolbar-chrome";
import {
  HEADER_INNER_HEIGHT,
  compactHeaderInnerHeight,
  HEADER_TOP_PADDING_MOBILE,
} from "@/constants/layout";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import { WindowChromeSafeArea } from "@/utils/desktop-window";
import type { ShortcutKey } from "@/utils/format-shortcut";
import {
  CenterVerticalBarSlot,
  useTopBand,
  useVerticalBarUse,
  type VerticalBarGroup,
} from "@/window-layout";

const ThemedArrowLeft = withUnistyles(ArrowLeft);

const NO_SHORTCUT: ShortcutKey[] = [];

export interface CompactHeaderProps {
  /** The leading navigation button: the sidebar menu, or a back button. */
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
  /**
   * Labelled controls that always stay in the horizontal top row (such as New workspace's
   * `Import session`, `PluginHostFilter`, or `PageLayout`'s `<Button>`).
   */
  actions?: ReactNode;
  /**
   * Icon/menu trigger groups. Rendered as a horizontal pill/capsule cluster on phones (bare icons
   * on pointer), or moved to the bottom of `VerticalBarSlot` on folded Duo.
   */
  barGroups?: readonly VerticalBarGroup[];
  /** Explicit route-focus override for `VerticalBarSlot`; defaults to the enclosing route's focus. */
  barActive?: boolean;
  testID?: string;
}

/**
 * The phone header: on regular phones and tablets the navigation control and icon groups render
 * as 48pt pills/capsules (`ToolbarChrome`), while pointer devices keep bare icons unchanged. On
 * folded Duo (`verticalBarEdge !== "none"`), the navigation control moves to the top of
 * `VerticalBarSlot` and icon groups stack at its bottom while the title and labelled controls sit
 * cleanly in the horizontal top bar guide (`y = 26..70`, centred on `y = 48`).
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
  barGroups,
  barActive,
  testID,
}: CompactHeaderProps) {
  const insets = useSafeAreaInsets();
  const { fontScale } = useViewportSnapshot();
  const inTopBand = useTopBand() !== null;
  const barUse = useVerticalBarUse("center");
  const toolbarStyle = useToolbarStyle();
  const isPillStyle = toolbarStyle === "pill";
  const usesVerticalBar = barUse === "everything";
  const usesTitlebarHeight = inTopBand || usesVerticalBar || inDesktopTitlebar;

  const rootStyle = useMemo(
    () => [
      isPillStyle ? styles.rootPill : styles.rootBare,
      {
        paddingTop: insets.top + (usesTitlebarHeight ? 0 : HEADER_TOP_PADDING_MOBILE),
      },
    ],
    [isPillStyle, usesTitlebarHeight, insets.top],
  );

  const rowHeightStyle = useMemo(
    () => (usesTitlebarHeight ? null : { height: compactHeaderInnerHeight(fontScale) }),
    [fontScale, usesTitlebarHeight],
  );

  const navigationNode = useMemo(
    () => (navigation === "menu" ? <SidebarMenuToggle /> : <BackButton onBack={onBack} />),
    [navigation, onBack],
  );

  const hasBarGroups = Boolean(barGroups && barGroups.length > 0);

  return (
    <>
      <TitlebarDragSurface style={styles.chromeContainer}>
        <WindowChromeSafeArea placement="inline">
          <View style={rootStyle} testID={testID}>
            <View
              style={[
                usesTitlebarHeight ? styles.titlebarRow : styles.row,
                isPillStyle && styles.rowPillGap,
                rowHeightStyle,
                inDesktopTitlebar && styles.desktopTitlebarDividerSpace,
              ]}
            >
              {usesVerticalBar ? null : (
                <View style={styles.island}>
                  <ToolbarPill floating={false}>{navigationNode}</ToolbarPill>
                </View>
              )}
              <View style={styles.titleGroup}>
                <CompactHeaderTitle
                  loading={loading}
                  title={title}
                  titleTestID={titleTestID}
                  subtitle={subtitle}
                />
              </View>
              {actions || (!usesVerticalBar && hasBarGroups) ? (
                <View style={[styles.actionsIsland, isPillStyle && styles.actionsIslandPill]}>
                  {actions}
                  {!usesVerticalBar && barGroups && barGroups.length > 0 ? (
                    <HorizontalBarGroups groups={barGroups} />
                  ) : null}
                </View>
              ) : null}
            </View>
          </View>
        </WindowChromeSafeArea>
      </TitlebarDragSurface>
      {usesVerticalBar ? (
        <CenterVerticalBarSlot
          active={barActive}
          navigation={navigationNode}
          bottomGroups={barGroups}
        />
      ) : null}
    </>
  );
}

function HorizontalBarGroups({ groups }: { groups: readonly VerticalBarGroup[] }) {
  const nonEmptyGroups = groups.filter((group) => group.triggers.length > 0);
  if (nonEmptyGroups.length === 0) {
    return null;
  }
  return (
    <ToolbarGroup orientation="horizontal" testID="compact-header-bar-groups">
      {nonEmptyGroups.map((group) =>
        group.chrome === "standalone" ? (
          <Fragment key={group.id}>
            {group.triggers.map((trigger) => (
              <Fragment key={trigger.id}>{trigger.node}</Fragment>
            ))}
          </Fragment>
        ) : (
          <ToolbarCapsule
            key={group.id}
            orientation="horizontal"
            floating={false}
            testID={`compact-header-group-${group.id}`}
          >
            {group.triggers.map((trigger) => (
              <Fragment key={trigger.id}>{trigger.node}</Fragment>
            ))}
          </ToolbarCapsule>
        ),
      )}
    </ToolbarGroup>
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
  const iconColorMapping = useIconButtonChromeColorMapping(mutedIconColorMapping);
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
      <ThemedArrowLeft size={iconButtonChromeGlyphSize("large")} uniProps={iconColorMapping} />
    </HeaderToggleButton>
  );
}

const styles = StyleSheet.create((theme) => ({
  chromeContainer: {
    position: "relative",
  },
  rootBare: {
    paddingHorizontal: theme.spacing[3],
  },
  rootPill: {
    paddingHorizontal: FLOATING_RAIL,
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
  rowPillGap: {
    gap: FLOATING_GAP,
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
    gap: theme.spacing[2],
  },
  actionsIslandPill: {
    gap: FLOATING_GAP,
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

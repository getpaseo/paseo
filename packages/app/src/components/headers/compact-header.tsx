import {
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { router } from "expo-router";
import { NavigationContext } from "expo-router/react-navigation";
import ArrowLeft from "lucide-react-native/icons/arrow-left";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { TitlebarDragSurface } from "@/components/desktop/titlebar-drag-surface";
import { HeaderToggleButton } from "@/components/headers/header-toggle-button";
import { SidebarMenuToggle } from "@/components/headers/sidebar-menu-toggle";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { FLOATING_RAIL } from "@/components/ui/floating-control";
import {
  mutedIconColorMapping,
  useIconButtonChromeGlyphSize,
} from "@/components/ui/icon-button-chrome";
import {
  hasRenderableChild,
  resolveWideTouchTopRowPadding,
  ToolbarCapsule,
  ToolbarChrome,
  ToolbarPill,
  ToolbarPillGroup,
  useToolbarStyle,
} from "@/components/ui/toolbar-chrome";
import { desktopWindowChromeHost } from "@/desktop/window-chrome-host";
import {
  BAR_HEIGHT,
  compactHeaderInnerHeight,
  HEADER_TOP_PADDING_MOBILE,
  useIsCompactFormFactor,
} from "@/constants/layout";
import { usesCompactHeaderTitlebarHeight } from "@/shell-layout/solver";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import { selectPresentedMobilePanel, usePanelStore } from "@/stores/panel-store";
import {
  useHasOwnedWindowChromeObstruction,
  useOwnedTopBandTrailingObstructionWidth,
  WindowChromeSafeArea,
} from "@/utils/desktop-window";
import type { ShortcutKey } from "@/utils/format-shortcut";
import {
  useTopBand,
  useVerticalBarUse,
  VerticalBarSlot,
  type VerticalBarGroupSpec,
  type VerticalBarTriggerItem,
} from "@/window-layout";

const ThemedArrowLeft = withUnistyles(ArrowLeft);

const NO_SHORTCUT: ShortcutKey[] = [];
const EMPTY_BAR_GROUPS: readonly VerticalBarGroupSpec<ReactNode>[] = [];

function useOptionalRouteFocused(): boolean {
  const navigation = useContext(NavigationContext);
  const [focused, setFocused] = useState(() => (navigation ? navigation.isFocused() : true));
  useEffect(() => {
    if (!navigation) {
      setFocused(true);
      return;
    }
    setFocused(navigation.isFocused());
    const unsubFocus = navigation.addListener("focus", () => setFocused(true));
    const unsubBlur = navigation.addListener("blur", () => setFocused(false));
    return () => {
      unsubFocus();
      unsubBlur();
    };
  }, [navigation]);
  return focused;
}

/**
 * Isolated vertical-bar owner for center screens so panel store opens/closes (sidebar or Explorer
 * overlay) toggle the portaled slot without re-rendering the enclosing header or screen.
 */
export const CenterVerticalBarSlot = memo(function CenterVerticalBarSlot({
  activeOverride,
  navigation,
  bottomGroups,
}: {
  activeOverride?: boolean;
  navigation?: ReactNode;
  bottomGroups: readonly VerticalBarGroupSpec<ReactNode>[];
}) {
  const isCompact = useIsCompactFormFactor();
  const routeFocused = useOptionalRouteFocused();
  const retainedActive = useRetainedPanelActive();
  const panelVisible = usePanelStore(
    (state) => !isCompact || selectPresentedMobilePanel(state) === "agent",
  );
  const active = (activeOverride ?? (routeFocused && retainedActive)) && panelVisible;
  return <VerticalBarSlot active={active} navigation={navigation} bottomGroups={bottomGroups} />;
});

function filterPresentBarGroups(
  groups: readonly VerticalBarGroupSpec<ReactNode>[],
): readonly VerticalBarGroupSpec<ReactNode>[] {
  let present: VerticalBarGroupSpec<ReactNode>[] | null = null;
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    let filteredTriggers: VerticalBarTriggerItem<ReactNode>[] | null = null;
    for (let j = 0; j < group.triggers.length; j++) {
      const trigger = group.triggers[j];
      if (!hasRenderableChild(trigger.node)) {
        if (filteredTriggers === null) {
          filteredTriggers = group.triggers.slice(0, j);
        }
      } else if (filteredTriggers !== null) {
        filteredTriggers.push(trigger);
      }
    }
    const resolvedTriggers = filteredTriggers ?? group.triggers;
    if (resolvedTriggers.length === 0) {
      if (present === null) present = groups.slice(0, i);
      continue;
    }
    const resolvedGroup =
      filteredTriggers === null ? group : { ...group, triggers: resolvedTriggers };
    if (present !== null) {
      present.push(resolvedGroup);
    } else if (resolvedGroup !== group) {
      present = groups.slice(0, i);
      present.push(resolvedGroup);
    }
  }
  return present ?? groups;
}

function InlineBarGroups({ groups }: { groups: readonly VerticalBarGroupSpec<ReactNode>[] }) {
  const presentGroups = useMemo(() => filterPresentBarGroups(groups), [groups]);

  if (presentGroups.length === 0) return null;

  return (
    <ToolbarPillGroup orientation="horizontal" testID="compact-header-bar-groups">
      {presentGroups.map((group) => {
        const items = group.triggers.map((trigger) => (
          <Fragment key={trigger.id}>{trigger.node}</Fragment>
        ));
        const groupTestID = `compact-header-bar-group-${group.id}`;
        if (group.chrome === "standalone") {
          return (
            <View key={group.id} style={styles.standaloneRowGroup} testID={groupTestID}>
              {items}
            </View>
          );
        }
        return (
          <ToolbarCapsule
            key={group.id}
            floating={false}
            orientation="horizontal"
            testID={groupTestID}
          >
            {items}
          </ToolbarCapsule>
        );
      })}
    </ToolbarPillGroup>
  );
}

/** Renders `barGroups` inline as 48pt capsules on wide touch, or bare controls on pointer. */
export function WideHeaderBarGroups({
  rightContent,
  barGroups,
}: {
  rightContent?: ReactNode;
  barGroups?: readonly VerticalBarGroupSpec<ReactNode>[];
}) {
  const toolbarStyle = useToolbarStyle();
  const presentGroups = useMemo(
    () => (barGroups ? filterPresentBarGroups(barGroups) : EMPTY_BAR_GROUPS),
    [barGroups],
  );
  if (!rightContent && presentGroups.length === 0) return null;
  return (
    <>
      {rightContent}
      {toolbarStyle === "pill" ? (
        <InlineBarGroups groups={presentGroups} />
      ) : (
        presentGroups.map((group) => (
          <Fragment key={group.id}>
            {group.triggers.map((trigger) => (
              <Fragment key={trigger.id}>{trigger.node}</Fragment>
            ))}
          </Fragment>
        ))
      )}
    </>
  );
}

interface CompactHeaderProps {
  /** The leading navigation control: the sidebar menu, or a back button. */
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
  /** Labelled controls kept in the horizontal top row (e.g. Import session, filters, PageLayout buttons). */
  actions?: ReactNode;
  /**
   * Icon/menu trigger groups rendered as horizontal pills/capsules on regular touch phones (bare
   * icons on pointer) and stacked from the bottom of `VerticalBarSlot` on folded Duo.
   */
  barGroups?: readonly VerticalBarGroupSpec<ReactNode>[];
  /** Explicit focus override when a retained container (e.g. WorkspaceSwitchDeck) owns activity. */
  verticalBarActive?: boolean;
  testID?: string;
}

/**
 * The phone header: on regular touch phones navigation and icon/menu triggers render as 48pt pills
 * and capsules in the horizontal top row (bare icons on narrow desktop windows). On folded Duo
 * (portrait and landscape), navigation moves to the top of `VerticalBarSlot` and icon/menu groups
 * stack from its bottom while titles and labelled controls stay in the horizontal top row.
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
  verticalBarActive,
  testID,
}: CompactHeaderProps) {
  const insets = useSafeAreaInsets();
  const { fontScale } = useViewportSnapshot();
  const isCompactFormFactor = useIsCompactFormFactor();
  const inTopBand = useTopBand() !== null;
  const topBandTrailingObstructionWidth = useOwnedTopBandTrailingObstructionWidth();
  const hasTopLeftObstruction = useHasOwnedWindowChromeObstruction("top-left");
  const hasTopRightObstruction = useHasOwnedWindowChromeObstruction("top-right");
  const barUse = useVerticalBarUse("center");
  const toolbarStyle = useToolbarStyle();
  const navigationInBar = barUse === "everything";
  const actionsInBar = barUse !== "nothing";
  const usesTitlebarHeight = usesCompactHeaderTitlebarHeight({
    inTopBand,
    inDesktopTitlebar,
    barUse,
  });
  const usesPillRail = toolbarStyle === "pill" || actionsInBar;
  const usesWideTouchClearance =
    !isCompactFormFactor && toolbarStyle === "pill" && usesTitlebarHeight;
  const titlebarHeight = toolbarStyle === "pill" ? BAR_HEIGHT.touch : BAR_HEIGHT.pointer;
  const rootStyle = useMemo(() => {
    const padding = usesWideTouchClearance
      ? resolveWideTouchTopRowPadding(insets.top)
      : { paddingTop: insets.top + (usesTitlebarHeight ? 0 : HEADER_TOP_PADDING_MOBILE) };
    return [
      styles.root,
      usesPillRail && styles.pillRoot,
      usesPillRail && topBandTrailingObstructionWidth > 0 && styles.pillRootFlushTrailing,
      padding,
    ];
  }, [
    insets.top,
    topBandTrailingObstructionWidth,
    usesPillRail,
    usesTitlebarHeight,
    usesWideTouchClearance,
  ]);
  const navigationNode = useMemo(() => {
    if (!navigationInBar && navigation === "menu") return null;
    return navigation === "menu" ? <SidebarMenuToggle /> : <BackButton onBack={onBack} />;
  }, [navigation, navigationInBar, onBack]);
  const inlineNavigationNode = useMemo(() => {
    if (navigationInBar) return null;
    if (navigation === "menu") {
      return <SidebarMenuToggle pill pillTestID="compact-header-navigation" />;
    }
    return (
      <View style={styles.island}>
        <ToolbarPill floating={false} testID="compact-header-navigation">
          {navigationNode}
        </ToolbarPill>
      </View>
    );
  }, [navigation, navigationInBar, navigationNode]);
  const resolvedBarGroups = barGroups ?? EMPTY_BAR_GROUPS;

  const rowStyle = useMemo(
    () => [
      usesTitlebarHeight
        ? [styles.titlebarRow, { height: titlebarHeight }]
        : [styles.row, { height: compactHeaderInnerHeight(fontScale) }],
      inDesktopTitlebar && styles.desktopTitlebarDividerSpace,
    ],
    [fontScale, inDesktopTitlebar, titlebarHeight, usesTitlebarHeight],
  );

  let headerBody: ReactNode = (
    <View style={rootStyle} testID={testID}>
      <View style={rowStyle}>
        {inlineNavigationNode}
        <View style={styles.titleGroup}>
          <CompactHeaderTitle
            loading={loading}
            title={title}
            titleTestID={titleTestID}
            subtitle={subtitle}
          />
        </View>
        {actions || (!actionsInBar && resolvedBarGroups.length > 0) ? (
          <View style={styles.actionsIsland}>
            {actions}
            {!actionsInBar && resolvedBarGroups.length > 0 ? (
              <InlineBarGroups groups={resolvedBarGroups} />
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );

  if (hasTopLeftObstruction || hasTopRightObstruction) {
    headerBody = <WindowChromeSafeArea placement="inline">{headerBody}</WindowChromeSafeArea>;
  }
  if (inDesktopTitlebar || desktopWindowChromeHost.getSnapshot().mode !== null) {
    headerBody = (
      <TitlebarDragSurface style={styles.chromeContainer}>{headerBody}</TitlebarDragSurface>
    );
  }

  return (
    <>
      <ToolbarChrome toolbarStyle={toolbarStyle} bareChromeScope="header-island">
        {headerBody}
      </ToolbarChrome>
      {actionsInBar ? (
        <CenterVerticalBarSlot
          activeOverride={verticalBarActive}
          navigation={navigationInBar ? navigationNode : null}
          bottomGroups={resolvedBarGroups}
        />
      ) : null}
    </>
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
  const glyphSize = useIconButtonChromeGlyphSize("large");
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
      <ThemedArrowLeft size={glyphSize} uniProps={mutedIconColorMapping} />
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
  pillRoot: {
    paddingHorizontal: FLOATING_RAIL,
  },
  pillRootFlushTrailing: {
    paddingRight: 0,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  titlebarRow: {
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
    gap: theme.spacing[2],
    flexShrink: 1,
    minWidth: 0,
  },
  standaloneRowGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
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

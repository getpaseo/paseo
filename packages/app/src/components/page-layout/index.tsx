import { AppearanceText as Text } from "@/appearance/text";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import { useCallback, useMemo, useRef, type ReactNode, type Ref } from "react";
import {
  Platform,
  ScrollView,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type PressableStateCallbackType,
  type ScrollViewProps,
} from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { TitlebarDragSurface } from "@/components/desktop/titlebar-drag-surface";
import { BackHeader } from "@/components/headers/back-header";
import { MenuHeader } from "@/components/headers/menu-header";
import { PressHighlight } from "@/components/ui/press-highlight";
import { withContentDrag } from "@/components/ui/content-drag";
import { CONTROL_HEIGHTS, TITLE_GAP } from "@/components/ui/control-geometry";
import { HEADER_INNER_HEIGHT, useIsCompactFormFactor } from "@/constants/layout";
import { useDragScrollContainer } from "@/dnd";
import { ICON_SIZE, SPACING, type Theme } from "@/styles/theme";

export const PAGE_LAYOUT_WIDE_MAX_WIDTH = 1080;

// Rows on a page drag to reorder, so the page stops scrolling while a drag holds the touch.
// Typed as the `ScrollView` both are, so a caller can hold a ref to either.
const PageScrollView = (
  Platform.OS === "android" ? withContentDrag(KeyboardAwareScrollView) : withContentDrag(ScrollView)
) as ReturnType<typeof withContentDrag<ScrollViewProps & { bottomOffset?: number }, ScrollView>>;

interface PageLayoutProps {
  title?: string;
  /** The host the page belongs to: before the title on desktop, under it on compact. */
  hostName?: string;
  /**
   * `page` is the heading inside the page. `strip` is a desktop title for a column beside another
   * page: one line as tall as the sidebar's top row, so the two share a bottom edge, with no
   * description. Compact always has the back header.
   */
  titlePlacement?: "page" | "strip";
  /** Short page description shown below the title on desktop and above the body on compact. */
  description?: string;
  /** Compact back button. Defaults to navigating back. */
  onBack?: () => void;
  testID?: string;
  titleTestID?: string;
  descriptionTestID?: string;
  /** Controls for the whole page: right of the title on desktop, in the back header on compact. */
  actions?: ReactNode;
  /** `wide` for pages that lay content out in a grid, such as a gallery. Defaults to a reading column. */
  width?: "default" | "wide";
  /** For a caller that restores where the page was scrolled to. */
  scroll?: Pick<ScrollViewProps, "onScroll" | "onContentSizeChange" | "scrollEventThrottle"> & {
    ref: Ref<ScrollView>;
  };
  /** Around everything that scrolls. */
  contentRef?: Ref<View>;
  /** Around `children` alone, under the title. */
  bodyRef?: Ref<View>;
  children: ReactNode;
}

/** Scrolls the page for a row dragged to its edge, and tells the caller where the page is. */
function usePageScroll(scroll: PageLayoutProps["scroll"]) {
  const internalScrollRef = useRef<ScrollView>(null);
  const externalScrollRef = scroll?.ref;
  const setScrollRef = useCallback(
    (node: ScrollView | null) => {
      internalScrollRef.current = node;
      if (typeof externalScrollRef === "function") {
        externalScrollRef(node);
      } else if (externalScrollRef && "current" in externalScrollRef) {
        externalScrollRef.current = node;
      }
    },
    [externalScrollRef],
  );
  const { scrollProps: dragScrollProps, ScrollScope } = useDragScrollContainer({
    scrollRef: internalScrollRef,
    axis: "vertical",
  });
  const externalOnScroll = scroll?.onScroll;
  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      dragScrollProps.onScroll(event);
      externalOnScroll?.(event);
    },
    [dragScrollProps, externalOnScroll],
  );
  const externalOnContentSizeChange = scroll?.onContentSizeChange;
  const handleContentSizeChange = useCallback(
    (contentWidth: number, contentHeight: number) => {
      dragScrollProps.onContentSizeChange(contentWidth, contentHeight);
      externalOnContentSizeChange?.(contentWidth, contentHeight);
    },
    [dragScrollProps, externalOnContentSizeChange],
  );
  return {
    scrollProps: {
      ref: setScrollRef,
      onScroll: handleScroll,
      onContentSizeChange: handleContentSizeChange,
      onLayout: dragScrollProps.onLayout,
      scrollEventThrottle: scroll?.scrollEventThrottle ?? dragScrollProps.scrollEventThrottle,
    },
    ScrollScope,
  };
}

/**
 * A full-width page with a centered content column. On desktop the title is a
 * document heading inside the page and the header only keeps the titlebar drag
 * region and window controls; on compact the title moves into a back header.
 */
export function PageLayout({
  title,
  hostName,
  titlePlacement = "page",
  description,
  onBack,
  testID,
  titleTestID,
  descriptionTestID,
  actions,
  width = "default",
  scroll,
  contentRef,
  bodyRef,
  children,
}: PageLayoutProps) {
  const isCompact = useIsCompactFormFactor();
  const insets = useSafeAreaInsets();
  const scrollContentStyle = useMemo(() => ({ paddingBottom: insets.bottom }), [insets.bottom]);
  const { scrollProps, ScrollScope } = usePageScroll(scroll);
  const titleActions = useMemo(
    () => (actions ? <View style={styles.titleActions}>{actions}</View> : undefined),
    [actions],
  );
  const hasStrip = !isCompact && titlePlacement === "strip";
  let topBand = <MenuHeader borderless />;
  if (isCompact) {
    topBand = (
      <BackHeader title={title} subtitle={hostName} onBack={onBack} rightContent={actions} />
    );
  } else if (hasStrip) {
    topBand = (
      <TitleStrip title={title} hostName={hostName} actions={actions} testID={titleTestID} />
    );
  }
  let pageHeader: ReactNode = null;
  if (!isCompact && !hasStrip && title !== undefined) {
    pageHeader = (
      <PageTitle
        hostName={hostName}
        title={title}
        description={description}
        actions={titleActions}
        titleTestID={titleTestID}
        descriptionTestID={descriptionTestID}
      />
    );
  } else if (description && !hasStrip) {
    pageHeader = (
      <Text style={styles.compactDescription} testID={descriptionTestID}>
        {description}
      </Text>
    );
  }

  return (
    <View style={styles.container}>
      {topBand}
      <PageScrollView
        {...scrollProps}
        // Leave room for field borders and padding around the focused native input.
        {...(Platform.OS === "android" ? { bottomOffset: SPACING[4] } : {})}
        style={styles.scroll}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={scrollContentStyle}
        testID={testID}
      >
        <ScrollScope>
          <View
            ref={contentRef}
            style={[
              width === "wide" ? styles.contentWide : styles.content,
              hasStrip && styles.contentUnderStrip,
            ]}
          >
            {pageHeader}
            <View ref={bodyRef}>{children}</View>
          </View>
        </ScrollScope>
      </PageScrollView>
    </View>
  );
}

/**
 * A column's title in the window's top band, over the list it names. The band is measured like the
 * Settings sidebar's top row (`SidebarHeaderRow`), so their bottom edges are one line, and it drags
 * the window like every top band.
 */
function TitleStrip({
  title,
  hostName,
  actions,
  testID,
}: Pick<PageLayoutProps, "title" | "hostName" | "actions"> & { testID?: string }) {
  const insets = useSafeAreaInsets();
  const insetStyle = useMemo(() => ({ paddingTop: insets.top }), [insets.top]);
  return (
    <View style={insetStyle}>
      <TitlebarDragSurface style={styles.strip}>
        <View style={styles.stripParts}>
          {hostName ? (
            <>
              <Text style={[styles.stripTitle, styles.hostName]} numberOfLines={1}>
                {hostName}
              </Text>
              <View>
                <ThemedChevronRight size={ICON_SIZE.sm} uniProps={separatorColor} />
              </View>
            </>
          ) : null}
          <Text style={[styles.stripTitle, styles.titleLeaf]} numberOfLines={1} testID={testID}>
            {title}
          </Text>
        </View>
        {actions}
      </TitlebarDragSurface>
    </View>
  );
}

/** The page that holds this one. Its name is the first part of the title and goes back to it. */
export interface PageTitleParent {
  label: string;
  /** What the press does, such as "Back to providers". */
  accessibilityLabel: string;
  onPress: () => void;
  testID?: string;
}

interface PageTitleProps {
  /** The host the page belongs to, before the title. It gives way first when room is short. */
  hostName?: string;
  parent?: PageTitleParent;
  /** Drawn before the title and as large as it, such as the icon of the thing the page is about. */
  icon?: ReactNode;
  title?: string;
  /** Short page description rendered directly below the title on the same leading rail. */
  description?: string;
  /** A control that belongs to the title, drawn right after it. */
  adornment?: ReactNode;
  /** Controls for the whole page, drawn at the trailing edge. */
  actions?: ReactNode;
  /** A line under the title saying how the thing the page is about is doing. */
  status?: ReactNode;
  testID?: string;
  titleTestID?: string;
  descriptionTestID?: string;
}

/**
 * The heading of a desktop page. A page that opens from another page, such as one provider from
 * Providers, names that page first: "Providers > Antigravity".
 */
export function PageTitle({
  hostName,
  parent,
  icon,
  title,
  description,
  adornment,
  actions,
  status,
  testID,
  titleTestID = "page-title",
  descriptionTestID,
}: PageTitleProps) {
  return (
    <View style={styles.titleBlock}>
      <View style={styles.titleRow}>
        <View style={styles.titleParts} testID={testID}>
          {hostName ? (
            <Text style={[styles.title, styles.hostName]} numberOfLines={1}>
              {hostName}
            </Text>
          ) : null}
          {parent ? (
            <PressHighlight
              accessibilityRole="button"
              accessibilityLabel={parent.accessibilityLabel}
              onPress={parent.onPress}
              testID={parent.testID}
            >
              {({ hovered }: PressableStateCallbackType & { hovered?: boolean }) => (
                <Text style={[styles.title, styles.parent, hovered && styles.parentHovered]}>
                  {parent.label}
                </Text>
              )}
            </PressHighlight>
          ) : null}
          {/* A View does not shrink, so a long title truncates instead of squeezing the glyphs. */}
          {(parent || hostName) && title !== undefined ? (
            <View testID="title-chevron">
              <ThemedChevronRight size={ICON_SIZE.lg} uniProps={separatorColor} />
            </View>
          ) : null}
          {icon ? <View testID="title-icon">{icon}</View> : null}
          {title !== undefined ? (
            <Text style={[styles.title, styles.titleLeaf]} numberOfLines={1} testID={titleTestID}>
              {title}
            </Text>
          ) : null}
          {adornment}
        </View>
        {actions}
      </View>
      {status ? (
        <View style={[styles.status, icon && !parent ? styles.statusAfterIcon : null]}>
          {status}
        </View>
      ) : null}
      {description ? (
        <Text style={styles.description} testID={descriptionTestID}>
          {description}
        </Text>
      ) : null}
    </View>
  );
}

const ThemedChevronRight = withUnistyles(ChevronRight);
const separatorColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  scroll: {
    flex: 1,
    // A page that grows past the window must not shift sideways when its scrollbar appears.
    _web: { scrollbarGutter: "stable" },
  },
  content: {
    padding: theme.spacing[4],
    paddingTop: theme.spacing[6],
    width: "100%",
    maxWidth: 720,
    alignSelf: "center",
  },
  contentWide: {
    padding: theme.spacing[4],
    paddingTop: theme.spacing[6],
    width: "100%",
    maxWidth: PAGE_LAYOUT_WIDE_MAX_WIDTH,
    alignSelf: "center",
  },
  // The strip already sets the page off from the window's edge.
  contentUnderStrip: {
    paddingTop: theme.spacing[4],
  },
  titleBlock: {
    marginBottom: theme.spacing[6],
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[4],
  },
  // As tall as the button it holds, so the page stays put when an action comes and goes.
  titleActions: {
    minHeight: CONTROL_HEIGHTS.md,
    justifyContent: "center",
  },
  status: {
    marginLeft: theme.spacing[1],
    marginTop: theme.spacing[1.5],
  },
  // The first name in the title is the rail, past the icon when that leads.
  statusAfterIcon: {
    marginLeft: theme.spacing[1] + theme.fontSize["4xl"] + TITLE_GAP,
  },
  description: {
    marginLeft: theme.spacing[1],
    marginTop: theme.spacing[1.5],
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.45),
  },
  compactDescription: {
    marginBottom: theme.spacing[4],
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.45),
  },
  titleParts: {
    // Line up with the section titles, which sit inset from their cards.
    marginLeft: theme.spacing[1],
    flexDirection: "row",
    alignItems: "center",
    gap: TITLE_GAP,
    flexShrink: 1,
    minWidth: 0,
  },
  title: {
    fontSize: theme.fontSize["4xl"],
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  titleLeaf: {
    flexShrink: 1,
  },
  // The page's own name stays whole for as long as the host's has anything left to give.
  hostName: {
    flexShrink: 1000,
    color: theme.colors.foregroundMuted,
  },
  strip: {
    height: HEADER_INNER_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
    userSelect: "none",
    // The scrollbar room the column under it keeps, so its actions end where the cards do.
    _web: { overflow: "hidden", scrollbarGutter: "stable" },
  },
  stripParts: {
    flexShrink: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  stripTitle: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  parent: {
    color: theme.colors.foregroundMuted,
  },
  parentHovered: {
    color: theme.colors.foreground,
  },
}));

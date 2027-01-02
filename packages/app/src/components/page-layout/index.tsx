import { AppearanceText as Text } from "@/appearance/text";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import { useCallback, useEffect, useMemo, useRef, type ReactNode, type Ref } from "react";
import {
  Platform,
  ScrollView,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type PressableStateCallbackType,
  type ScrollViewProps,
  type ViewStyle,
} from "react-native";
import {
  KeyboardAwareScrollView,
  KeyboardEvents,
  type KeyboardAwareScrollViewRef,
} from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { TitlebarDragSurface } from "@/components/desktop/titlebar-drag-surface";
import { BackHeader } from "@/components/headers/back-header";
import { MenuHeader } from "@/components/headers/menu-header";
import { PressHighlight } from "@/components/ui/press-highlight";
import { withContentDrag } from "@/components/ui/content-drag";
import {
  CONTROL_HEIGHTS,
  PAGE_TITLE_GAP,
  pageTitleLineHeight,
  TEXT_RAIL_INSET,
} from "@/components/ui/control-geometry";
import { TitleRowGap } from "@/components/ui/title-edit-button";
import { HEADER_INNER_HEIGHT, useIsCompactFormFactor } from "@/constants/layout";
import { useDragScrollContainer } from "@/dnd";
import { HostGlyph } from "@/hosts/host-glyph";
import { ICON_SIZE, SPACING, type Theme } from "@/styles/theme";

export const PAGE_LAYOUT_WIDE_MAX_WIDTH = 1080;

// Rows on a page drag to reorder, so the page stops scrolling while a drag holds the touch.
const DragKeyboardAwareScrollView = withContentDrag(KeyboardAwareScrollView) as ReturnType<
  typeof withContentDrag<ScrollViewProps & { bottomOffset?: number }, ScrollView>
>;
const DragScrollView = withContentDrag(ScrollView);

// After a deep link, iOS can skip the keyboard movement events that scroll the
// field into view. Next also fires keyboardDidShow and already scrolls the field.
function trackKeyboardShow(scroll: KeyboardAwareScrollViewRef | null) {
  if (!scroll) return;
  let visible = false;
  const shown = KeyboardEvents.addListener("keyboardDidShow", () => {
    if (visible) return;
    visible = true;
    scroll.assureFocusedInputVisible();
  });
  const hidden = KeyboardEvents.addListener("keyboardDidHide", () => {
    visible = false;
  });
  return () => {
    shown.remove();
    hidden.remove();
  };
}

/** The saved host a page belongs to. */
export interface PageHost {
  serverId: string;
  name: string;
}

interface PageLayoutProps {
  title?: string;
  /** Its icon and name: before the title on desktop, under it on compact. */
  host?: PageHost;
  /**
   * `page` is the heading inside the page. `strip` is a desktop title for a column beside another
   * page: one line as tall as the sidebar's top row, so the two share a bottom edge, with no
   * description. Compact always has the back header.
   */
  titlePlacement?: "page" | "strip";
  /** Short page description shown below the title on desktop and above the body on compact. */
  description?: string;
  /** How the thing the page is about is doing. Shown where `description` is, above it. */
  status?: ReactNode;
  /** Compact back button. Defaults to navigating back. */
  onBack?: () => void;
  testID?: string;
  titleTestID?: string;
  descriptionTestID?: string;
  /** Controls for the whole page: right of the title on desktop, in the back header on compact. */
  actions?: ReactNode;
  /** Enable keyboard-aware scrolling on iOS for pages with editable content. */
  keyboardAware?: boolean;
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
function usePageScroll(scroll: PageLayoutProps["scroll"], keyboardAware: boolean) {
  const internalScrollRef = useRef<ScrollView>(null);
  const iosKeyboardAware = Platform.OS === "ios" && keyboardAware;
  const aware = Platform.OS === "android" || iosKeyboardAware;
  const PageScrollView = aware ? DragKeyboardAwareScrollView : DragScrollView;
  useEffect(() => {
    if (iosKeyboardAware)
      return trackKeyboardShow(internalScrollRef.current as KeyboardAwareScrollViewRef | null);
  }, [iosKeyboardAware]);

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
    aware,
    PageScrollView,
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
  host,
  titlePlacement = "page",
  description,
  status,
  onBack,
  testID,
  titleTestID,
  descriptionTestID,
  actions,
  keyboardAware = false,
  width = "default",
  scroll,
  contentRef,
  bodyRef,
  children,
}: PageLayoutProps) {
  const isCompact = useIsCompactFormFactor();
  const insets = useSafeAreaInsets();
  const scrollContentStyle = useMemo(() => ({ paddingBottom: insets.bottom }), [insets.bottom]);
  const { scrollProps, ScrollScope, aware, PageScrollView } = usePageScroll(scroll, keyboardAware);
  const hostServerId = host?.serverId;
  const compactHostIcon = useMemo(
    () => (hostServerId ? <HostGlyph serverId={hostServerId} size={ICON_SIZE.xs} /> : undefined),
    [hostServerId],
  );
  const hasStrip = !isCompact && titlePlacement === "strip";
  let topBand = <MenuHeader borderless />;
  if (isCompact) {
    topBand = (
      <BackHeader
        title={title}
        subtitle={host?.name}
        subtitleIcon={compactHostIcon}
        onBack={onBack}
        rightContent={actions}
      />
    );
  } else if (hasStrip) {
    topBand = <TitleStrip title={title} host={host} actions={actions} testID={titleTestID} />;
  }
  let pageHeader: ReactNode = null;
  if (!isCompact && !hasStrip && title !== undefined) {
    pageHeader = (
      <PageTitle
        host={host}
        title={title}
        description={description}
        status={status}
        actions={actions}
        titleTestID={titleTestID}
        descriptionTestID={descriptionTestID}
      />
    );
  } else if ((description || status) && !hasStrip) {
    // The back header is the compact title; these are the lines under it.
    pageHeader = (
      <TitleLines
        style={styles.compactTitleLines}
        status={status}
        description={description}
        descriptionTestID={descriptionTestID}
      />
    );
  }
  return (
    <View style={styles.container}>
      {topBand}
      <PageScrollView
        {...scrollProps}
        // Leave room for field borders and padding around the focused native input.
        {...(aware ? { bottomOffset: SPACING[4] } : {})}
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
  host,
  actions,
  testID,
}: Pick<PageLayoutProps, "title" | "host" | "actions"> & { testID?: string }) {
  const insets = useSafeAreaInsets();
  const insetStyle = useMemo(() => ({ paddingTop: insets.top }), [insets.top]);
  return (
    <View style={insetStyle}>
      <TitlebarDragSurface style={styles.strip}>
        <View style={styles.stripParts}>
          {host ? (
            <>
              <View style={[styles.stripGlyph, styles.stripHostIcon]} testID="title-host-icon">
                <HostGlyph serverId={host.serverId} size={ICON_SIZE.sm} />
              </View>
              <Text style={[styles.stripTitle, styles.hostName]} numberOfLines={1}>
                {host.name}
              </Text>
              <View style={[styles.stripGlyph, styles.stripChevron]}>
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
  /** The host the page belongs to, before the title. Its name gives way first when room is short. */
  host?: PageHost;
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
  host,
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
          {host ? (
            <>
              <TitleIcon testID="title-host-icon">
                <TitleHostGlyph serverId={host.serverId} uniProps={titleGlyphSize} />
              </TitleIcon>
              <Text style={[styles.title, styles.hostName]} numberOfLines={1}>
                {host.name}
              </Text>
            </>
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
          {(parent || host) && title !== undefined ? (
            <View style={styles.titleChevron} testID="title-chevron">
              <ThemedChevronRight size={ICON_SIZE.lg} uniProps={separatorColor} />
            </View>
          ) : null}
          {icon ? <TitleIcon testID="title-icon">{icon}</TitleIcon> : null}
          {title !== undefined ? (
            <Text style={[styles.title, styles.titleLeaf]} numberOfLines={1} testID={titleTestID}>
              {title}
            </Text>
          ) : null}
          {adornment ? (
            <View style={styles.titleAdornment}>
              <TitleRowGap value={PAGE_TITLE_GAP}>{adornment}</TitleRowGap>
            </View>
          ) : null}
        </View>
        {actions}
      </View>
      {status || description ? (
        <TitleLines
          style={styles.wideTitleLines}
          status={status}
          description={description}
          descriptionTestID={descriptionTestID}
        />
      ) : null}
    </View>
  );
}

/** The status and description under a page's title, however that title is drawn. */
function TitleLines({
  style,
  status,
  description,
  descriptionTestID,
}: Pick<PageTitleProps, "status" | "description" | "descriptionTestID"> & {
  /** The space around the lines, which depends on what draws the title. */
  style: ViewStyle;
}) {
  return (
    <View style={[styles.titleLines, style]}>
      {status}
      {description ? (
        <Text style={styles.description} testID={descriptionTestID}>
          {description}
        </Text>
      ) : null}
    </View>
  );
}

/** An icon in a title. It stands on the title's baseline by its own box, whatever it draws. */
function TitleIcon({ testID, children }: { testID: string; children: ReactNode }) {
  return (
    <View style={styles.titleIcon} testID={testID}>
      {/* The first child sets a box's baseline. Without this one, the letter of a project that has
          no image would set it, and the tile would hang below the line. */}
      <View style={styles.titleIconBaseline} />
      {children}
    </View>
  );
}

const ThemedChevronRight = withUnistyles(ChevronRight);
const separatorColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const TitleHostGlyph = withUnistyles(HostGlyph);
/** As large as the title it leads. */
const titleGlyphSize = (theme: Theme) => ({ size: theme.fontSize["4xl"] });

/**
 * A title row sets its glyphs on the text's baseline. This drops one so that it centres 0.3em above
 * it, between the middle of the lowercase letters and the middle of the capitals, in whatever font
 * draws the title. Whole pixels, because a glyph at half a pixel paints at the next one down. A tall
 * glyph also takes a negative top margin, so that standing on the baseline does not push the text
 * down.
 */
function opticalDrop(glyphSize: number, fontSize: number): number {
  return Math.floor(glyphSize / 2 - fontSize * 0.3);
}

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
    marginBottom: theme.spacing[8],
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[4],
    // As tall as an action, which is taller than the title's line under a touch pointer. An action
    // that comes and goes then moves nothing.
    minHeight: CONTROL_HEIGHTS.md,
  },
  titleLines: {
    marginLeft: TEXT_RAIL_INSET,
    gap: theme.spacing[2],
  },
  wideTitleLines: {
    marginTop: theme.spacing[2],
  },
  description: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.45),
  },
  compactTitleLines: {
    marginBottom: theme.spacing[6],
  },
  titleParts: {
    marginLeft: TEXT_RAIL_INSET,
    flexDirection: "row",
    alignItems: "baseline",
    gap: PAGE_TITLE_GAP,
    flexShrink: 1,
    minWidth: 0,
  },
  title: {
    fontSize: theme.fontSize["4xl"],
    lineHeight: pageTitleLineHeight(theme.fontSize["4xl"]),
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  // Every icon centres on the same line: a larger one overflows the slot evenly.
  titleIcon: {
    height: theme.fontSize["4xl"],
    flexDirection: "row",
    alignItems: "center",
    position: "relative",
    top: opticalDrop(theme.fontSize["4xl"], theme.fontSize["4xl"]),
    marginTop: -theme.spacing[1],
  },
  titleIconBaseline: {
    alignSelf: "stretch",
  },
  titleChevron: {
    position: "relative",
    top: opticalDrop(ICON_SIZE.lg, theme.fontSize["4xl"]),
    marginTop: -theme.spacing[1],
    // Optical: the chevron's box is mostly empty at its sides.
    marginHorizontal: -theme.spacing[1],
  },
  // An adornment holds controls, which centre on the line.
  titleAdornment: {
    alignSelf: "center",
  },
  titleLeaf: {
    flexShrink: 1,
  },
  // The page's own name stays whole for as long as the host's has anything left to give. The ratio
  // is this large because a fraction of a pixel taken from a name already draws an ellipsis.
  hostName: {
    flexShrink: 1_000_000,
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
    alignItems: "baseline",
    gap: theme.spacing[1],
  },
  // With the strip's own gap, the icon sits as far from the name as it does in a header row.
  stripHostIcon: {
    marginRight: theme.spacing[0.5],
  },
  stripGlyph: {
    position: "relative",
    top: opticalDrop(ICON_SIZE.sm, theme.fontSize.base),
    marginTop: -theme.spacing[1],
  },
  stripChevron: {
    marginHorizontal: -theme.spacing[0.5],
  },
  stripTitle: {
    fontSize: theme.fontSize.base,
    lineHeight: Math.round(theme.fontSize.base * 1.2),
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

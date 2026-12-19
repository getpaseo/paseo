import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ComponentProps,
  type ReactNode,
} from "react";
import { ScrollView, View, type CellRendererProps, type ViewStyle } from "react-native";
import { NestableScrollContainer } from "react-native-draggable-flatlist";
import { StyleSheet } from "react-native-unistyles";
import { AppearanceStyleBoundary } from "@/components/appearance-style-boundary";
import { EdgeFade } from "@/components/ui/edge-fade";
import { SidebarToastClearance } from "@/components/sidebar/sidebar-toast-region";
import { isNative } from "@/constants/platform";

const RevealContext = createContext<((block: View) => Promise<void>) | null>(null);

/** The native container is a one-cell list, and that cell has to fill it like the content does. */
function FillingCell({ children, style, onLayout }: CellRendererProps<number>) {
  return (
    <View style={[style, FILL]} onLayout={onLayout}>
      {children}
    </View>
  );
}

const FILL = { flexGrow: 1 } as const;
const NATIVE_FILL_PROPS = { CellRendererComponent: FillingCell } as object;
// Web vertical ScrollViews default to touch-action: auto, which makes Chromium
// fire pointercancel on horizontal swipes instead of letting closeGesture run.
const WEB_VIEWPORT_TOUCH_STYLE = isNative
  ? undefined
  : ({ touchAction: "pan-y" } as unknown as ViewStyle);

function measure(view: View | null): Promise<{ y: number; height: number } | null> {
  if (!view) return Promise.resolve(null);
  return new Promise((resolve) => {
    view.measureInWindow((_x, y, _width, height) => resolve({ y, height }));
  });
}

/**
 * What floats over the bottom of the sidebar list, in pixels from the list's bottom edge: `list`
 * is the room the list leaves after its last row so that row can scroll clear, and `toasts` is
 * where the toast stage ends.
 */
export interface SidebarListBottomInsets {
  list: number;
  toasts: number;
}

const NO_BOTTOM_INSETS: SidebarListBottomInsets = { list: 0, toasts: 0 };
const BottomInsetsContext = createContext<SidebarListBottomInsets>(NO_BOTTOM_INSETS);
const TopScrimHeightContext = createContext<number>(0);

/** Declares controls floating over the sidebar list's bottom edge. */
export function SidebarListBottomInsetsProvider({
  insets,
  children,
}: {
  insets: SidebarListBottomInsets;
  children: ReactNode;
}) {
  return <BottomInsetsContext.Provider value={insets}>{children}</BottomInsetsContext.Provider>;
}

/** Declares the height of the top dissolve scrim over the sidebar scroll viewport. */
export function SidebarListTopScrimProvider({
  height,
  children,
}: {
  height: number;
  children: ReactNode;
}) {
  return <TopScrimHeightContext.Provider value={height}>{children}</TopScrimHeightContext.Provider>;
}

export function useSidebarListBottomInsets(): SidebarListBottomInsets {
  return useContext(BottomInsetsContext);
}

/** The scrolling body of the sidebar list. */
export function SidebarListScroll({
  leading,
  children,
  testID,
  scrollResetKey,
}: {
  /** Scrolls ahead of the rows, edge to edge: it keeps its own horizontal inset. */
  leading?: ReactNode;
  children: ReactNode;
  testID: string;
  /** Incrementing this resets scroll to top without remounting the persistent native scroll host. */
  scrollResetKey?: number;
}) {
  const viewportRef = useRef<View>(null);
  const contentRef = useRef<View>(null);
  const scrollRef = useRef<ScrollView>(null);
  const prevScrollResetKeyRef = useRef(scrollResetKey);
  useEffect(() => {
    if (scrollResetKey !== undefined && prevScrollResetKeyRef.current !== scrollResetKey) {
      prevScrollResetKeyRef.current = scrollResetKey;
      scrollRef.current?.scrollTo({ y: 0, animated: false });
    }
  }, [scrollResetKey]);
  const bottomInsets = useSidebarListBottomInsets();
  const topScrimHeight = useContext(TopScrimHeightContext);
  const endClearanceStyle = useMemo(() => ({ height: bottomInsets.list }), [bottomInsets.list]);
  const topScrimStyle = useMemo(
    () => (topScrimHeight > 0 ? [styles.topScrim, { height: topScrimHeight }] : null),
    [topScrimHeight],
  );

  const reveal = useCallback(async (block: View) => {
    const [viewport, content, group] = await Promise.all([
      measure(viewportRef.current),
      measure(contentRef.current),
      measure(block),
    ]);
    if (!viewport || !content || !group) return;
    // Scroll until the group's end is in view, but never so far that its header leaves the top.
    const hidden = group.y + group.height - (viewport.y + viewport.height);
    const distance = Math.min(hidden, group.y - viewport.y);
    if (distance <= 0) return;
    const offset = viewport.y - content.y;
    scrollRef.current?.scrollTo({ y: offset + distance, animated: true });
  }, []);

  // Re-lay out the rows when the appearance changes. Unistyles updates native text styles in
  // place without a React render; on Android HyperOS Fabric keeps the old measured width for
  // single-line intrinsic Text when the system font changes with light/dark mode. The scroll
  // host stays outside the boundary so its offset survives. The build also disables Fabric's
  // text measure cache (with-android-react-native-feature-flags) so this remeasure uses the
  // new theme's font instead of the cached width.
  const content = (
    <AppearanceStyleBoundary>
      <View ref={contentRef} style={FILL} collapsable={false}>
        {leading}
        <View style={styles.rows}>
          <RevealContext.Provider value={reveal}>{children}</RevealContext.Provider>
        </View>
        <SidebarToastClearance />
        {bottomInsets.list > 0 ? <View style={endClearanceStyle} /> : null}
      </View>
    </AppearanceStyleBoundary>
  );

  return (
    <View ref={viewportRef} style={styles.viewport} collapsable={false}>
      {isNative ? (
        <NestableScrollContainer
          // Keep vertical scroll and the sidebar close pan mutually exclusive: whichever activates
          // first cancels the other so slow vertical drift during a close drag never scrolls the list.
          {...NATIVE_FILL_PROPS}
          // The container hands out the host scroll view, typed as gesture-handler's.
          ref={scrollRef as unknown as ComponentProps<typeof NestableScrollContainer>["ref"]}
          style={styles.viewport}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          testID={testID}
        >
          {content}
        </NestableScrollContainer>
      ) : (
        <ScrollView
          ref={scrollRef}
          style={[styles.viewport, WEB_VIEWPORT_TOUCH_STYLE]}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          testID={testID}
        >
          {content}
        </ScrollView>
      )}
      {topScrimStyle ? (
        <EdgeFade
          edge="top"
          solidFraction={0}
          backdrop="surfaceSidebar"
          style={topScrimStyle}
          testID="sidebar-top-scrim"
        />
      ) : null}
    </View>
  );
}

/**
 * For a sidebar group that opens from its header: call `expanding` as the user opens it, and
 * put `ref` and `onLayout` on the view holding the header and its rows. Rows that would land
 * below the visible area are scrolled into it.
 */
export function useSidebarGroupReveal() {
  const reveal = useContext(RevealContext);
  const ref = useRef<View>(null);
  // Only a press scrolls: a group restored as open must not move the list on load.
  const pending = useRef(false);
  const expanding = useCallback(() => {
    pending.current = true;
  }, []);
  const onLayout = useCallback(() => {
    if (!pending.current) return;
    pending.current = false;
    if (ref.current) void reveal?.(ref.current);
  }, [reveal]);
  return { ref, onLayout, expanding };
}

const styles = StyleSheet.create((theme) => ({
  viewport: {
    flex: 1,
  },
  // Section headers and group blocks carry their own vertical space, so the list adds none.
  // Room for the sidebar toast comes from SidebarToastClearance at the end of the content.
  listContent: {
    flexGrow: 1,
  },
  rows: {
    paddingHorizontal: theme.spacing[2],
  },
  topScrim: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
  },
}));

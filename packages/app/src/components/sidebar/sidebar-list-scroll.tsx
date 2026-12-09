import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type MutableRefObject,
  type ReactNode,
} from "react";
import {
  ScrollView,
  View,
  type CellRendererProps,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { NestableScrollContainer } from "react-native-draggable-flatlist";
import type { GestureType } from "react-native-gesture-handler";
import { StyleSheet } from "react-native-unistyles";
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

function measure(view: View | null): Promise<{ y: number; height: number } | null> {
  if (!view) return Promise.resolve(null);
  return new Promise((resolve) => {
    view.measureInWindow((_x, y, _width, height) => resolve({ y, height }));
  });
}

/**
 * How far the list's rows run past the bottom of its visible area, in pixels: negative when they
 * end above it. The scroll writes it; whatever covers the list's bottom reads it.
 */
interface RowsPastBottom {
  get: () => number;
  set: (pixels: number) => void;
  subscribe: (listener: () => void) => () => void;
}

function createRowsPastBottom(): RowsPastBottom {
  let pixels = 0;
  const listeners = new Set<() => void>();
  return {
    get: () => pixels,
    set: (next) => {
      if (next === pixels) return;
      pixels = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const RowsPastBottomContext = createContext<RowsPastBottom | null>(null);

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

export function useSidebarListBottomInsets(): SidebarListBottomInsets {
  return useContext(BottomInsetsContext);
}

const FirstLineEndReserveContext = createContext(0);

/**
 * Declares a control drawn over the end of the list's first line, such as the phone sidebar's
 * close button: `reserve` is how much of the line's end it covers.
 */
export function SidebarListFirstLineReserveProvider({
  reserve,
  children,
}: {
  reserve: number;
  children: ReactNode;
}) {
  return (
    <FirstLineEndReserveContext.Provider value={reserve}>
      {children}
    </FirstLineEndReserveContext.Provider>
  );
}

/** What the list's first row leaves free at its end, so nothing of it sits under that control. */
export function useSidebarListFirstLineReserve(): number {
  return useContext(FirstLineEndReserveContext);
}

/** Shares the sidebar list's extent with what is drawn over its bottom, such as Archived. */
export function SidebarListExtentProvider({ children }: { children: ReactNode }) {
  const [rowsPastBottom] = useState(createRowsPastBottom);
  return (
    <RowsPastBottomContext.Provider value={rowsPastBottom}>
      {children}
    </RowsPastBottomContext.Provider>
  );
}

// Layout rounds to fractions of a pixel; a row cut by less than this is not cut.
const CUT_TOLERANCE = 1;

/**
 * Whether the list has rows out of sight under something covering the bottom `cover` pixels of
 * its visible area. A scroll at its end with room to spare has none.
 */
export function useSidebarListRowsCutOff(cover: number): boolean {
  const rowsPastBottom = useContext(RowsPastBottomContext);
  const getSnapshot = useCallback(
    () => (rowsPastBottom ? rowsPastBottom.get() > CUT_TOLERANCE - cover : false),
    [rowsPastBottom, cover],
  );
  return useSyncExternalStore(
    rowsPastBottom?.subscribe ?? subscribeToNothing,
    getSnapshot,
    getSnapshot,
  );
}

function subscribeToNothing() {
  return () => {};
}

/**
 * Keeps the shared extent current: where the rows end, how tall the visible area is, and how far
 * it is scrolled. Native lists report the scroll when it settles; their container owns `onScroll`.
 * A list that shrinks under its scroll position, or one scrolled to a group it reveals, reports
 * no scroll at all, so the offset is capped at the furthest the content can scroll and a reveal
 * records where it scrolled.
 */
function useRowsPastBottomReporter() {
  const rowsPastBottom = useContext(RowsPastBottomContext);
  const extent = useRef({ rowsEnd: 0, viewport: 0, content: 0, scrolled: 0 });
  const report = useCallback(() => {
    const { rowsEnd, viewport, content, scrolled } = extent.current;
    const offset = Math.min(scrolled, Math.max(0, content - viewport));
    rowsPastBottom?.set(rowsEnd - offset - viewport);
  }, [rowsPastBottom]);
  const scrolledTo = useCallback(
    (offset: number) => {
      extent.current.scrolled = offset;
      report();
    },
    [report],
  );
  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      extent.current.content = height;
      report();
    },
    [report],
  );
  const onViewportLayout = useCallback(
    (event: LayoutChangeEvent) => {
      extent.current.viewport = event.nativeEvent.layout.height;
      report();
    },
    [report],
  );
  const onRowsLayout = useCallback(
    (event: LayoutChangeEvent) => {
      extent.current.rowsEnd = event.nativeEvent.layout.y + event.nativeEvent.layout.height;
      report();
    },
    [report],
  );
  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) =>
      scrolledTo(event.nativeEvent.contentOffset.y),
    [scrolledTo],
  );
  return { onViewportLayout, onRowsLayout, onContentSizeChange, onScroll, scrolledTo };
}

/** The scrolling body of the sidebar list. */
export function SidebarListScroll({
  leading,
  children,
  testID,
  parentGestureRef,
}: {
  /** Scrolls ahead of the rows, edge to edge: it keeps its own horizontal inset. */
  leading?: ReactNode;
  children: ReactNode;
  testID: string;
  /** The pan that closes the sidebar. */
  parentGestureRef?: MutableRefObject<GestureType | undefined>;
}) {
  const viewportRef = useRef<View>(null);
  const contentRef = useRef<View>(null);
  const scrollRef = useRef<ScrollView>(null);
  const extent = useRowsPastBottomReporter();
  const { scrolledTo } = extent;
  const bottomInsets = useSidebarListBottomInsets();
  const endClearanceStyle = useMemo(() => ({ height: bottomInsets.list }), [bottomInsets.list]);

  const reveal = useCallback(
    async (block: View) => {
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
      scrolledTo(offset + distance);
    },
    [scrolledTo],
  );

  const content = (
    <View ref={contentRef} style={FILL} collapsable={false}>
      {/* Measured on its own, without the fill and the room left for toasts: where the rows end.
          Web reports a view's layout only when its size changes, so what leads the rows is inside
          this box too. */}
      <View onLayout={extent.onRowsLayout} collapsable={false}>
        {leading}
        <View style={styles.rows}>
          <RevealContext.Provider value={reveal}>{children}</RevealContext.Provider>
        </View>
      </View>
      <SidebarToastClearance />
      {bottomInsets.list > 0 ? <View style={endClearanceStyle} /> : null}
    </View>
  );

  return (
    <View
      ref={viewportRef}
      style={styles.viewport}
      collapsable={false}
      onLayout={extent.onViewportLayout}
    >
      {isNative ? (
        <NestableScrollContainer
          // NestableScrollContainer forwards props to an RNGH FlatList. Keep vertical scroll and
          // the close pan simultaneous: vertical intent scrolls immediately, clear horizontal
          // intent can still activate close from inside the list.
          {...({ simultaneousHandlers: parentGestureRef } as object)}
          {...NATIVE_FILL_PROPS}
          // The container hands out the host scroll view, typed as gesture-handler's.
          ref={scrollRef as unknown as ComponentProps<typeof NestableScrollContainer>["ref"]}
          style={styles.viewport}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          onContentSizeChange={extent.onContentSizeChange}
          onScrollEndDrag={extent.onScroll}
          onMomentumScrollEnd={extent.onScroll}
          testID={testID}
        >
          {content}
        </NestableScrollContainer>
      ) : (
        <ScrollView
          ref={scrollRef}
          style={styles.viewport}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          onContentSizeChange={extent.onContentSizeChange}
          onScroll={extent.onScroll}
          scrollEventThrottle={16}
          testID={testID}
        >
          {content}
        </ScrollView>
      )}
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
}));

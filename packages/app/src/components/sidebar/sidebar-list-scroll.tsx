import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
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
import { createStore } from "zustand/vanilla";
import { NestableScrollContainer } from "react-native-draggable-flatlist";
import type { GestureType } from "react-native-gesture-handler";
import { StyleSheet } from "react-native-unistyles";
import { useSidebarJump } from "./sidebar-jump";
import { SidebarToastClearance } from "@/components/sidebar/sidebar-toast-region";
import { isNative } from "@/constants/platform";

interface RowReveal {
  key: string;
  projectKey?: string;
  complete: boolean;
}

export function createSidebarRowRevealStore() {
  return createStore<{ request: RowReveal | null }>(() => ({ request: null }));
}
export const SidebarRowRevealContext = createContext<ReturnType<
  typeof createSidebarRowRevealStore
> | null>(null);
const RevealContext = createContext<
  ((block: View, isCurrent?: () => boolean) => Promise<boolean>) | null
>(null);

/** A request survives a folded section mounting its row, and is consumed only after layout. */
export function useSidebarRevealRow(key: string, dragRef?: (node: unknown) => void) {
  const store = useContext(SidebarRowRevealContext);
  const readTarget = useCallback(() => {
    const request = store?.getState().request;
    return request?.key === key ? request : null;
  }, [key, store]);
  const target = useSyncExternalStore(
    store?.subscribe ?? subscribeToNothing,
    readTarget,
    readTarget,
  );
  const reveal = useContext(RevealContext);
  const node = useRef<View | null>(null);
  const ref = useCallback(
    (view: View | null) => {
      node.current = view;
      dragRef?.(view);
    },
    [dragRef],
  );
  const retry = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (!target || target.complete || !reveal) return;
    let active = true;
    let frame = 0;
    const measureRow = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(async () => {
        const view = node.current;
        // A newer jump may already be queued before the panel commits its new target.
        const current = () =>
          active &&
          node.current === view &&
          readTarget() === target &&
          !useSidebarJump.getState().pending;
        if (view && !target.complete && (await reveal(view, current))) target.complete = true;
      });
    };
    retry.current = measureRow;
    measureRow();
    return () => {
      active = false;
      retry.current = null;
      cancelAnimationFrame(frame);
    };
  }, [target, reveal, readTarget]);
  const onLayout = useCallback(() => retry.current?.(), []);
  return { ref, onLayout: target ? onLayout : undefined, collapsable: false };
}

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

interface VerticalBounds {
  y: number;
  height: number;
}

function isRowClipped(row: VerticalBounds, viewport: VerticalBounds, bottomOverlap: number) {
  const visibleHeight = viewport.height - bottomOverlap;
  return (
    visibleHeight > 0 &&
    (row.y < viewport.y - 0.5 || row.y + row.height > viewport.y + visibleHeight + 0.5)
  );
}

function measure(view: View | null): Promise<VerticalBounds | null> {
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

/** Shares the sidebar list's extent with what is drawn over its bottom, such as Archived. */
const BottomOverlapContext = createContext(0);

export function SidebarListExtentProvider({
  children,
  bottomOverlap = 0,
}: {
  children: ReactNode;
  bottomOverlap?: number;
}) {
  const [rowsPastBottom] = useState(createRowsPastBottom);
  return (
    <RowsPastBottomContext.Provider value={rowsPastBottom}>
      <BottomOverlapContext.Provider value={bottomOverlap}>
        {children}
      </BottomOverlapContext.Provider>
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
  const tailRef = useRef<View>(null);
  const [tailHeight, setTailHeight] = useState(0);
  const tailStyle = useMemo(() => ({ height: tailHeight }), [tailHeight]);
  const scrollRef = useRef<ScrollView>(null);
  const extent = useRowsPastBottomReporter();
  const bottomOverlap = useContext(BottomOverlapContext) + useSidebarListBottomInsets().list;
  const overlapRef = useRef(bottomOverlap);
  const overlapStyle = useMemo(() => ({ height: bottomOverlap }), [bottomOverlap]);
  const {
    scrolledTo,
    onScroll: reportScroll,
    onViewportLayout: reportViewport,
    onContentSizeChange: reportContentSize,
  } = extent;

  // Opening a workspace can resize the list again after the row first appears (e.g. Archived
  // measures its footer). Keep that row visible across the resize until the user scrolls away.
  const lastReveal = useRef<{
    block: View;
    current: () => boolean;
    offset: number;
    alignTop: boolean;
  } | null>(null);
  const measurement = useRef(0);
  const reveal = useCallback(
    async (block: View, isCurrent?: () => boolean) => {
      const revision = ++measurement.current;
      const [viewport, content, group, tail] = await Promise.all([
        measure(viewportRef.current),
        measure(contentRef.current),
        measure(block),
        isCurrent ? measure(tailRef.current) : null,
      ]);
      if (
        revision !== measurement.current ||
        !viewport?.height ||
        !content ||
        !group?.height ||
        (isCurrent && !isCurrent())
      )
        return false;
      const offset = viewport.y - content.y;
      let next = offset;
      if (isCurrent) {
        if (!tail) return false;
        const alignTop =
          isRowClipped(group, viewport, overlapRef.current) ||
          (lastReveal.current?.current === isCurrent && lastReveal.current.alignTop);
        if (alignTop) next = Math.max(0, group.y - content.y);

        // Without room below the final rows, both scroll views clamp a top-aligned jump.
        const room =
          next > 0.5 ? Math.max(0, Math.ceil(content.y + next + viewport.height - tail.y)) : 0;
        setTailHeight(room);
        // If the scroll range needs to grow, the tail's onLayout retries the jump.
        if (next > content.height - viewport.height + 0.5) next = offset;
        lastReveal.current = { block, current: isCurrent, offset: next, alignTop };
      } else {
        lastReveal.current = null;
        next += Math.max(
          0,
          Math.min(group.y + group.height - viewport.y - viewport.height, group.y - viewport.y),
        );
      }
      if (Math.abs(next - offset) > 0.5) {
        scrollRef.current?.scrollTo({ y: next, animated: !isCurrent });
        scrolledTo(next);
      }
      return true;
    },
    [scrolledTo],
  );

  const followLastReveal = useCallback(() => {
    const last = lastReveal.current;
    if (last?.current()) void reveal(last.block, last.current);
  }, [reveal]);
  useLayoutEffect(() => {
    const previous = overlapRef.current;
    overlapRef.current = bottomOverlap;
    if (bottomOverlap > previous) followLastReveal();
  }, [bottomOverlap, followLastReveal]);

  const onNativeContentSizeChange = useCallback(
    (width: number, height: number) => {
      reportContentSize(width, height);
      // As the native window fills around a distant destination, measured cells replace
      // estimated spacer heights. Re-check the row until the user takes over the scroll.
      followLastReveal();
    },
    [reportContentSize, followLastReveal],
  );
  const stopFollowing = useCallback(() => {
    ++measurement.current;
    lastReveal.current = null;
  }, []);

  const onViewportLayout = useCallback(
    (event: LayoutChangeEvent) => {
      reportViewport(event);
      followLastReveal();
    },
    [reportViewport, followLastReveal],
  );
  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const last = lastReveal.current;
      if (last && Math.abs(event.nativeEvent.contentOffset.y - last.offset) > 1) stopFollowing();
      reportScroll(event);
    },
    [reportScroll, stopFollowing],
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
      {bottomOverlap > 0 ? <View style={overlapStyle} /> : null}
      <View ref={tailRef} style={tailStyle} collapsable={false} onLayout={followLastReveal} />
    </View>
  );

  return (
    <View ref={viewportRef} style={styles.viewport} collapsable={false} onLayout={onViewportLayout}>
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
          onContentSizeChange={onNativeContentSizeChange}
          onScrollBeginDrag={stopFollowing}
          onScrollEndDrag={onScroll}
          onMomentumScrollEnd={onScroll}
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
          onScroll={onScroll}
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

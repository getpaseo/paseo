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
  type ReactNode,
} from "react";
import {
  ScrollView,
  View,
  type CellRendererProps,
  type ViewStyle,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { createStore } from "zustand/vanilla";
import { NestableScrollContainer } from "react-native-draggable-flatlist";
import { StyleSheet } from "react-native-unistyles";
import { finishSidebarJump, useSidebarJump, type SidebarJump } from "./sidebar-jump";
import { EdgeFade } from "@/components/ui/edge-fade";
import { SidebarToastClearance } from "@/components/sidebar/sidebar-toast-region";
import { isNative } from "@/constants/platform";

interface RowReveal {
  jump?: SidebarJump;
  expandIfClipped?: () => boolean;
  key: string;
  projectKey?: string;
  complete: boolean;
  alignTop?: boolean;
}

export function createSidebarRowRevealStore() {
  return createStore<{ request: RowReveal | null }>(() => ({ request: null }));
}
export const SidebarRowRevealContext = createContext<ReturnType<
  typeof createSidebarRowRevealStore
> | null>(null);
interface RowFollow {
  target: RowReveal;
  current: () => boolean;
  retry: () => void;
}

const RevealContext = createContext<((block: View, follow?: RowFollow) => Promise<void>) | null>(
  null,
);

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
        const current = () => {
          const pending = useSidebarJump.getState().pending;
          return (
            active &&
            node.current === view &&
            readTarget() === target &&
            (!pending || pending === target.jump)
          );
        };
        if (view && !target.complete && current())
          await reveal(view, { target, current, retry: measureRow });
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
// Web vertical ScrollViews default to touch-action: auto, which makes Chromium
// fire pointercancel on horizontal swipes instead of letting closeGesture run.
const WEB_VIEWPORT_TOUCH_STYLE = isNative
  ? undefined
  : ({ touchAction: "pan-y" } as unknown as ViewStyle);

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

async function measureRowBounds(viewport: View | null, content: View | null, row: View) {
  const [frame, list, item] = await Promise.all([
    measure(viewport),
    measure(content),
    measure(row),
  ]);
  return frame?.height && list && item?.height
    ? { viewport: frame, content: list, group: item }
    : null;
}

function rowJumpLayout(
  row: VerticalBounds,
  viewport: VerticalBounds,
  content: VerticalBounds,
  tail: VerticalBounds,
  bottomOverlap: number,
  wasAligned: boolean,
) {
  const alignTop = wasAligned || isRowClipped(row, viewport, bottomOverlap);
  const offset = alignTop ? Math.max(0, row.y - content.y) : viewport.y - content.y;
  // Top-aligning the last rows requires extra room beyond the natural content.
  const room =
    offset > 0.5 ? Math.max(0, Math.ceil(content.y + offset + viewport.height - tail.y)) : 0;
  return { alignTop, offset, room, needsLayout: offset > content.height - viewport.height + 0.5 };
}

function measure(view: View | null): Promise<VerticalBounds | null> {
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

/** Shares the sidebar list's extent with what is drawn over its bottom, such as Archived. */
const BottomOverlapContext = createContext(0);

export function SidebarListExtentProvider({
  children,
  bottomOverlap = 0,
}: {
  children: ReactNode;
  bottomOverlap?: number;
}) {
  return (
    <BottomOverlapContext.Provider value={bottomOverlap}>{children}</BottomOverlapContext.Provider>
  );
}

function subscribeToNothing() {
  return () => {};
}

/** The scrolling body of the sidebar list. */
export function SidebarListScroll({
  leading,
  children,
  testID,
}: {
  /** Scrolls ahead of the rows, edge to edge: it keeps its own horizontal inset. */
  leading?: ReactNode;
  children: ReactNode;
  testID: string;
}) {
  const viewportRef = useRef<View>(null);
  const contentRef = useRef<View>(null);
  const tailRef = useRef<View>(null);
  const [tailHeight, setTailHeight] = useState(0);
  const tailStyle = useMemo(() => ({ height: tailHeight }), [tailHeight]);
  const scrollRef = useRef<ScrollView>(null);
  const archivedOverlap = useContext(BottomOverlapContext);
  const bottomInset = useSidebarListBottomInsets().list;
  const bottomOverlap = archivedOverlap + bottomInset;
  const overlapRef = useRef(bottomOverlap);
  const [retainedOverlap, setRetainedOverlap] = useState(archivedOverlap);
  const archivedClearance = Math.max(retainedOverlap, archivedOverlap);
  const excessClearance = archivedClearance - archivedOverlap;
  const overlapHeight = archivedClearance + bottomInset;
  const overlapStyle = useMemo(() => ({ height: overlapHeight }), [overlapHeight]);
  // Native virtualization can shift the target after a jump. Follow rows that actually
  // needed scrolling while their measured cells settle.
  const lastReveal = useRef<{
    block: View;
    follow: RowFollow;
    offset: number;
  } | null>(null);
  const measurement = useRef(0);
  const scrollRevision = useRef(0);
  const rowStore = useContext(SidebarRowRevealContext);
  const reveal = useCallback(async (block: View, follow?: RowFollow) => {
    const revision = ++measurement.current;
    const [bounds, tail] = await Promise.all([
      measureRowBounds(viewportRef.current, contentRef.current, block),
      follow ? measure(tailRef.current) : null,
    ]);
    if (!bounds || revision !== measurement.current || (follow && !follow.current())) return;
    const { viewport, content, group } = bounds;
    const offset = viewport.y - content.y;
    let next = offset;
    if (follow) {
      if (!tail) return;
      const {
        alignTop,
        offset: destination,
        room,
        needsLayout,
      } = rowJumpLayout(
        group,
        viewport,
        content,
        tail,
        overlapRef.current,
        follow.target.alignTop === true,
      );
      follow.target.alignTop = alignTop;
      if (alignTop && !follow.target.complete && follow.target.expandIfClipped?.()) {
        follow.retry();
        return;
      }
      setTailHeight(room);
      if (needsLayout) {
        lastReveal.current = { block, follow, offset };
        return; // Retry once the tail has enlarged the scroll range.
      }
      next = destination;
      lastReveal.current = alignTop ? { block, follow, offset: next } : null;
    } else {
      lastReveal.current = null;
      next += Math.max(
        0,
        Math.min(group.y + group.height - viewport.y - viewport.height, group.y - viewport.y),
      );
    }
    if (Math.abs(next - offset) > 0.5) {
      scrollRef.current?.scrollTo({ y: next, animated: !follow });
    }
    if (follow) {
      follow.target.complete = true;
      finishSidebarJump(follow.target.jump);
    }
  }, []);

  const followLastReveal = useCallback(() => {
    const last = lastReveal.current;
    if (last?.follow.current()) void reveal(last.block, last.follow);
  }, [reveal]);
  useLayoutEffect(() => {
    const previous = overlapRef.current;
    overlapRef.current = bottomOverlap;
    if (bottomOverlap > previous && !lastReveal.current?.follow.target.complete) followLastReveal();
  }, [bottomOverlap, followLastReveal]);

  useLayoutEffect(() => {
    if (archivedOverlap > retainedOverlap) {
      setRetainedOverlap(archivedOverlap);
      return;
    }
    if (excessClearance === 0) return;
    // Keep the old scroll range on close until enough of it is safely below the viewport.
    let current = true;
    const revision = scrollRevision.current;
    async function releaseClearance() {
      const [viewport, content] = await Promise.all([
        measure(viewportRef.current),
        measure(contentRef.current),
      ]);
      if (
        current &&
        revision === scrollRevision.current &&
        viewport?.height &&
        content &&
        viewport.y - content.y <=
          Math.max(0, content.height - viewport.height - excessClearance) + 0.5
      )
        setRetainedOverlap(archivedOverlap);
    }
    void releaseClearance();
    return () => {
      current = false;
    };
  }, [archivedOverlap, retainedOverlap, excessClearance]);

  const stopFollowing = useCallback(() => {
    ++measurement.current;
    lastReveal.current = null;
  }, []);

  const onDragStart = useCallback(() => {
    stopFollowing();
    const request = rowStore?.getState().request;
    if (request) {
      rowStore?.setState({ request: null });
      finishSidebarJump(request.jump);
    }
  }, [rowStore, stopFollowing]);

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      ++scrollRevision.current;
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      const last = lastReveal.current;
      if (last && Math.abs(contentOffset.y - last.offset) > 1) stopFollowing();
      const maxOffset = contentSize.height - layoutMeasurement.height;
      const discardTail = lastReveal.current?.follow.current() ? 0 : tailHeight;
      // Drop the two spacers together only when the remaining range still holds this offset.
      if (contentOffset.y <= Math.max(0, maxOffset - discardTail - excessClearance) + 0.5) {
        if (discardTail) setTailHeight(0);
        if (excessClearance) setRetainedOverlap(archivedOverlap);
      }
    },
    [stopFollowing, tailHeight, archivedOverlap, excessClearance],
  );

  const topScrimHeight = useContext(TopScrimHeightContext);
  const topScrimStyle = useMemo(
    () => (topScrimHeight > 0 ? [styles.topScrim, { height: topScrimHeight }] : null),
    [topScrimHeight],
  );

  const content = (
    <View ref={contentRef} style={FILL} collapsable={false}>
      {leading}
      <View style={styles.rows}>
        <RevealContext.Provider value={reveal}>{children}</RevealContext.Provider>
      </View>
      <SidebarToastClearance />
      {overlapHeight > 0 ? <View style={overlapStyle} /> : null}
      <View ref={tailRef} style={tailStyle} collapsable={false} onLayout={followLastReveal} />
    </View>
  );

  return (
    <View ref={viewportRef} style={styles.viewport} collapsable={false} onLayout={followLastReveal}>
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
          onContentSizeChange={followLastReveal}
          onScrollBeginDrag={onDragStart}
          onScrollEndDrag={onScroll}
          onMomentumScrollEnd={onScroll}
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
          onScroll={onScroll}
          scrollEventThrottle={16}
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

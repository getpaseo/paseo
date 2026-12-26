import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import {
  StyleSheet as RNStyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import type { GestureType } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import type {
  DragAxis,
  DragPayload,
  DragPointer,
  ScrollAxis,
  SortableFeedback,
  SortableListProps,
  SortableListRenderItemInfo,
  WindowRect,
} from "../types";
import { Draggable, DropZone, measureViewNode, useDragRuntime } from "./components";
import {
  handleSortableKey,
  SortableKeyboardHandleContext,
  type KeyboardReorderState,
  type SortableKeyboardBinding,
} from "./keyboard-reorder";
import { sameKeyOrder, useReorderOrderHold } from "./reorder-order-hold";
import type { ActiveDragEvent } from "./session";
import {
  computeDraggedSlotOffset,
  computeInsertionIndicatorOffset,
  computeSiblingDisplacements,
  moveArrayItem,
  resolveSortableTarget,
  type SortableItemRect,
} from "./sortable-math";
import { REQUIRES_TRANSFORM_HOST_EPOCH_RESET, SortablePanScope } from "./sortable-pan-scope";

type SortableItemPayload = Extract<DragPayload, { kind: "sortable-item" }>;
interface IndicatorSnap {
  slot: number;
  offset: number;
}
interface ActiveDrag {
  sourceId: string;
  movedKey: string;
  fromIndex: number;
  targetIndex: number;
  keys: readonly string[];
  rects: SortableItemRect[];
  listRect: WindowRect | null;
  withinBounds: boolean;
}
interface RowRuntime {
  registerDisplacement: (key: string, sv: SharedValue<number>) => () => void;
  registerRowNode: (key: string, node: View | null) => void;
  reportLayout: (key: string, rect: SortableItemRect) => void;
  onDragStart: (sourceId: string, itemKey: string) => void;
  onKeyDown: (itemKey: string, key: string) => boolean;
  onBlur: (itemKey: string) => void;
}
interface RowEnv {
  listId: string;
  groupId: string;
  axis: ScrollAxis;
  draggableAxis: DragAxis;
  feedback: SortableFeedback;
  handleOnly: boolean;
  disabled: boolean;
  simultaneousGestureRef?: RefObject<GestureType | undefined>;
  itemStyle?: StyleProp<ViewStyle>;
  rt: RowRuntime;
}

const RowEnvContext = createContext<RowEnv | null>(null);
const DISPLACE_TIMING = { duration: 160 };
const EDGE_CLAMP_PERP_SLOP_PX = 48;
const NOOP_DROP = () => {};

const rnStyles = RNStyleSheet.create({
  verticalList: { flexDirection: "column", position: "relative" },
  horizontalList: { flexDirection: "row", position: "relative" },
  transformHost: { position: "relative" },
  displaceDrag: { opacity: 0 },
  indicatorDrag: { opacity: 0.3 },
  kbLifted: { zIndex: 10 },
  preview: { opacity: 0.92 },
  indVWrap: { position: "absolute", left: 0, right: 0, top: 0, zIndex: 20, pointerEvents: "none" },
  indHWrap: { position: "absolute", top: 0, bottom: 0, left: 0, zIndex: 20, pointerEvents: "none" },
  indVBar: { height: 2, marginTop: -1, borderRadius: 1 },
  indHBar: { width: 2, marginLeft: -1, borderRadius: 1 },
  srOnly: {
    position: "absolute",
    width: 1,
    height: 1,
    overflow: "hidden",
    opacity: 0,
    pointerEvents: "none",
  },
});
const themedStyles = StyleSheet.create((theme) => ({
  indicatorBar: { backgroundColor: theme.colors.accent },
}));

function makeStore<T>(initial: T) {
  let value = initial;
  const subs = new Set<() => void>();
  return {
    get: () => value,
    set: (next: T) => {
      if (Object.is(value, next)) return;
      value = next;
      subs.forEach((fn) => fn());
    },
    subscribe: (fn: () => void) => (subs.add(fn), () => void subs.delete(fn)),
  };
}

function snapshotRects(
  keys: readonly string[],
  listNode: View | null,
  rowNodes: ReadonlyMap<string, View | null>,
  layouts: ReadonlyMap<string, SortableItemRect>,
  axis: ScrollAxis,
  onMeasured: (rects: SortableItemRect[], listRect: WindowRect) => void,
) {
  let cursor = 0;
  const initial = keys.map((k) => {
    const c = layouts.get(k);
    if (c && c.size > 0) return ((cursor = c.offset + c.size), { offset: c.offset, size: c.size });
    return { offset: cursor, size: 0 };
  });
  if (!listNode || keys.length === 0) return { rects: initial, listRect: null };
  let listRect: WindowRect | null = null;
  const rows = Array.from<WindowRect | null>({ length: keys.length }).fill(null);
  let rem = keys.length + 1;
  let result = initial;
  let resolvedListRect: WindowRect | null = null;
  const done = () => {
    if (--rem > 0 || !listRect) return;
    resolvedListRect = listRect;
    const next: SortableItemRect[] = [];
    for (let i = 0; i < keys.length; i += 1) {
      const r = rows[i];
      if (!r || r.width <= 0 || r.height <= 0) return;
      next.push(
        axis === "vertical"
          ? { offset: r.y - listRect.y, size: r.height }
          : { offset: r.x - listRect.x, size: r.width },
      );
    }
    result = next;
    onMeasured(next, listRect);
  };
  measureViewNode(listNode, (r) => ((listRect = r), done()));
  keys.forEach((k, i) => measureViewNode(rowNodes.get(k) ?? null, (r) => ((rows[i] = r), done())));
  return { rects: result, listRect: resolvedListRect };
}

function inPerpSlop(p: DragPointer, r: WindowRect | null, axis: ScrollAxis, slop: number) {
  if (!r || !Number.isFinite(slop)) return true;
  if (axis === "vertical") return p.x >= r.x - slop && p.x <= r.x + r.width + slop;
  return p.y >= r.y - slop && p.y <= r.y + r.height + slop;
}

function localCoordOf(
  p: DragPointer,
  r: WindowRect | null,
  rects: readonly SortableItemRect[],
  from: number,
  axis: ScrollAxis,
) {
  if (r) return axis === "vertical" ? p.y - r.y : p.x - r.x;
  const base = rects[from] ? rects[from].offset + rects[from].size / 2 : 0;
  return base + (axis === "vertical" ? p.dy : p.dx);
}

const InsertionIndicatorOverlay = memo(function InsertionIndicatorOverlay({
  store,
  axis,
  renderInsertionIndicator,
}: {
  store: ReturnType<typeof makeStore<IndicatorSnap | null>>;
  axis: ScrollAxis;
  renderInsertionIndicator?: (index: number) => ReactElement | null;
}): ReactElement | null {
  const snap = useSyncExternalStore(store.subscribe, store.get, store.get);
  if (!snap) return null;
  const isV = axis === "vertical";
  const content = renderInsertionIndicator ? (
    renderInsertionIndicator(snap.slot)
  ) : (
    <View style={[isV ? rnStyles.indVBar : rnStyles.indHBar, themedStyles.indicatorBar]} />
  );
  if (!content) return null;
  return (
    <View
      collapsable={false}
      style={[
        isV ? rnStyles.indVWrap : rnStyles.indHWrap,
        inlineUnistylesStyle({
          transform: [isV ? { translateY: snap.offset } : { translateX: snap.offset }],
        }),
      ]}
      testID="sortable-insertion-indicator"
    >
      {content}
    </View>
  );
});

const LiveAnnouncementRegion = memo(function LiveAnnouncementRegion({
  store,
}: {
  store: ReturnType<typeof makeStore<string>>;
}): ReactElement {
  const text = useSyncExternalStore(store.subscribe, store.get, store.get);
  return (
    <View
      accessibilityLiveRegion="assertive"
      aria-live="assertive"
      style={rnStyles.srOnly}
      testID="sortable-live-region"
    >
      <Text>{text}</Text>
    </View>
  );
});

/** Bumping `key` on moved rows on native Fabric displace drops avoids 1-frame transform flash (H7/H8). */
const SortableTransformHost = memo(function SortableTransformHost({
  itemKey,
  axis,
  registerDisplacement,
  children,
}: {
  itemKey: string;
  axis: ScrollAxis;
  registerDisplacement: (key: string, sv: SharedValue<number>) => () => void;
  children: ReactNode;
}): ReactElement {
  const translate = useSharedValue(0);
  useLayoutEffect(
    () => registerDisplacement(itemKey, translate),
    [itemKey, registerDisplacement, translate],
  );
  const animStyle = useAnimatedStyle(() => ({
    transform:
      axis === "horizontal" ? [{ translateX: translate.value }] : [{ translateY: translate.value }],
  }));
  return (
    <Animated.View collapsable={false} style={[rnStyles.transformHost, animStyle]}>
      {children}
    </Animated.View>
  );
});

interface SortableRowProps<T> {
  item: T;
  itemKey: string;
  index: number;
  transformEpoch: number;
  isKeyboardDragging: boolean;
  renderItem: (info: SortableListRenderItemInfo<T>) => ReactElement;
  renderPreview?: (item: T) => ReactNode;
}

function SortableRowInner<T>({
  item,
  itemKey,
  index,
  transformEpoch,
  isKeyboardDragging,
  renderItem,
  renderPreview,
}: SortableRowProps<T>): ReactElement {
  const { session } = useDragRuntime();
  const env = useContext(RowEnvContext)!;
  const rowRef = useRef<View>(null);
  const rectRef = useRef<WindowRect | null>(null);
  const sourceId = `sortable:${env.listId}:${itemKey}`;

  useLayoutEffect(() => {
    env.rt.registerRowNode(itemKey, rowRef.current);
    return () => env.rt.registerRowNode(itemKey, null);
  }, [env.rt, itemKey]);

  const onLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const { x, y, width, height } = e.nativeEvent.layout;
      env.rt.reportLayout(
        itemKey,
        env.axis === "vertical" ? { offset: y, size: height } : { offset: x, size: width },
      );
    },
    [env.axis, env.rt, itemKey],
  );
  const onTouchStart = useCallback(() => {
    if (!renderPreview) measureViewNode(rowRef.current, (r) => void (r && (rectRef.current = r)));
  }, [renderPreview]);
  const payload = useMemo<SortableItemPayload>(
    () => ({ kind: "sortable-item", groupId: env.groupId, itemId: itemKey, index }),
    [env.groupId, index, itemKey],
  );
  const onDragStart = useCallback(
    () => env.rt.onDragStart(sourceId, itemKey),
    [env.rt, itemKey, sourceId],
  );
  const renderRowPreview = useCallback((): ReactNode => {
    if (renderPreview) return renderPreview(item);
    let measured = rectRef.current;
    measureViewNode(rowRef.current, (r) => {
      if (r) measured = rectRef.current = r;
    });
    const ptr = session.getActivePointer();
    const anchor =
      measured && ptr
        ? inlineUnistylesStyle({
            width: measured.width,
            height: measured.height,
            transform: [
              { translateX: -(ptr.x - measured.x) },
              { translateY: -(ptr.y - measured.y) },
            ],
          })
        : undefined;
    return (
      <View style={[rnStyles.preview, anchor]}>
        {renderItem({ item, index, isDragging: true })}
      </View>
    );
  }, [index, item, renderItem, renderPreview, session]);

  const kb = useMemo<SortableKeyboardBinding>(
    () => ({
      active: isKeyboardDragging,
      disabled: env.disabled,
      onKeyDown: (key) => env.rt.onKeyDown(itemKey, key),
      onBlur: () => env.rt.onBlur(itemKey),
    }),
    [env.disabled, env.rt, isKeyboardDragging, itemKey],
  );

  return (
    <View
      ref={rowRef}
      collapsable={false}
      onLayout={onLayout}
      onTouchStart={onTouchStart}
      style={[env.itemStyle, isKeyboardDragging ? rnStyles.kbLifted : undefined]}
      testID={`sortable-row-${itemKey}`}
    >
      <SortableTransformHost
        key={transformEpoch}
        itemKey={itemKey}
        axis={env.axis}
        registerDisplacement={env.rt.registerDisplacement}
      >
        <SortableKeyboardHandleContext.Provider value={kb}>
          <Draggable
            id={sourceId}
            payload={payload}
            disabled={env.disabled}
            handleOnly={env.handleOnly}
            axis={env.draggableAxis}
            simultaneousGestureRef={env.simultaneousGestureRef}
            renderPreview={renderRowPreview}
            onDragStart={onDragStart}
          >
            {({ isDragging: ptrDrag }) => {
              let dragStyle: StyleProp<ViewStyle>;
              if (ptrDrag) {
                dragStyle =
                  env.feedback === "indicator" ? rnStyles.indicatorDrag : rnStyles.displaceDrag;
              }
              return (
                <View collapsable={false} style={dragStyle}>
                  {renderItem({ item, index, isDragging: ptrDrag || isKeyboardDragging })}
                </View>
              );
            }}
          </Draggable>
        </SortableKeyboardHandleContext.Provider>
      </SortableTransformHost>
    </View>
  );
}

const SortableRow = memo(SortableRowInner) as typeof SortableRowInner;

export function SortableList<T>({
  data,
  keyExtractor,
  renderItem,
  onReorder,
  axis = "vertical",
  handleOnly = false,
  feedback = "displace",
  groupId,
  disabled = false,
  simultaneousGestureRef,
  renderPreview,
  renderInsertionIndicator,
  style,
  itemStyle,
  testID,
}: SortableListProps<T>): ReactElement {
  const { session } = useDragRuntime();
  const listId = useId();
  const resolvedGroupId = groupId ?? `sortable-group:${listId}`;
  const listZoneId = `sortable-list:${resolvedGroupId}:${listId}`;
  const draggableAxis: DragAxis = groupId ? "both" : axis;
  const edgeSlop = groupId ? EDGE_CLAMP_PERP_SLOP_PX : Number.POSITIVE_INFINITY;
  const bumpTransformEpochs = REQUIRES_TRANSFORM_HOST_EPOCH_RESET && feedback === "displace";

  const { items, displayedKeys, transformHostKeys, commitReorder } = useReorderOrderHold(
    data,
    keyExtractor,
    bumpTransformEpochs,
  );
  const [keyboardActiveKey, setKeyboardActiveKey] = useState<string | null>(null);
  const listContainerRef = useRef<View>(null);

  const [rt] = useState(() => {
    const indicatorStore = makeStore<IndicatorSnap | null>(null);
    const announcementStore = makeStore("");
    const rowNodes = new Map<string, View | null>();
    const layouts = new Map<string, SortableItemRect>();
    const displacements = new Map<string, SharedValue<number>>();
    let activeDrag: ActiveDrag | null = null;
    let kb: KeyboardReorderState | null = null;
    let kbKeys: readonly string[] = [];
    let kbRects: SortableItemRect[] = [];
    let snap = {
      items,
      keys: displayedKeys,
      onReorder,
      commitReorder,
      axis,
      feedback,
      disabled,
      listZoneId,
      edgeSlop,
      bumpTransformEpochs,
    };

    const resetDisplacements = (animate: boolean) =>
      displacements.forEach((sv) => {
        cancelAnimation(sv);
        sv.value = animate ? withTiming(0, DISPLACE_TIMING) : 0;
      });
    const showIndicator = (slot: number, rects: readonly SortableItemRect[]) =>
      indicatorStore.set({ slot, offset: computeInsertionIndicatorOffset(slot, rects) });
    const applyDisplacements = (
      keys: readonly string[],
      rects: readonly SortableItemRect[],
      from: number,
      to: number,
      withDragged: boolean,
    ) => {
      const deltas = computeSiblingDisplacements(rects, from, to);
      if (withDragged && from >= 0 && from < deltas.length) {
        deltas[from] = computeDraggedSlotOffset(rects, from, to);
      }
      keys.forEach((k, i) => {
        const sv = displacements.get(k);
        if (sv) sv.value = withTiming(deltas[i] ?? 0, DISPLACE_TIMING);
      });
    };
    const commitMoved = (
      movedKey: string,
      from: number,
      to: number,
      expectedKeys: readonly string[],
    ) => {
      const {
        items: cur,
        keys,
        commitReorder: hold,
        onReorder: notify,
        bumpTransformEpochs: bump,
      } = snap;
      if (
        !sameKeyOrder(keys, expectedKeys) ||
        from < 0 ||
        to < 0 ||
        from >= cur.length ||
        to >= cur.length ||
        from === to
      ) {
        return resetDisplacements(false);
      }
      if (bump) {
        const lo = Math.min(from, to);
        const hi = Math.max(from, to);
        // Native Fabric displace: moved rows hold old transforms until React unmounts their epoch host.
        keys.forEach((k, i) => {
          if (i >= lo && i <= hi) return;
          const sv = displacements.get(k);
          if (sv) {
            cancelAnimation(sv);
            sv.value = 0;
          }
        });
      } else {
        resetDisplacements(false);
      }
      const nextData = moveArrayItem(cur, from, to);
      hold(from, to);
      notify(nextData, movedKey, from, to);
    };
    const measure = (
      keys: readonly string[],
      cb: (rects: SortableItemRect[], listRect: WindowRect) => void,
    ) => snapshotRects(keys, listContainerRef.current, rowNodes, layouts, snap.axis, cb);

    const handleMove = (drag: ActiveDrag, ptr: DragPointer, hoveredId: string | null) => {
      const { axis: a, feedback: fb, listZoneId: zid, edgeSlop: slop } = snap;
      const within =
        (hoveredId === null || hoveredId === zid) &&
        (hoveredId === zid || inPerpSlop(ptr, drag.listRect, a, slop));
      if (!within) {
        if (drag.withinBounds || drag.targetIndex !== drag.fromIndex) {
          drag.withinBounds = false;
          drag.targetIndex = drag.fromIndex;
          indicatorStore.set(null);
          if (fb === "displace") resetDisplacements(true);
        }
        return;
      }
      drag.withinBounds = true;
      const { slot, targetIndex: next } = resolveSortableTarget(
        localCoordOf(ptr, drag.listRect, drag.rects, drag.fromIndex, a),
        drag.rects,
        drag.fromIndex,
      );
      if (fb === "displace") {
        if (next !== drag.targetIndex) {
          drag.targetIndex = next;
          applyDisplacements(drag.keys, drag.rects, drag.fromIndex, next, false);
        }
        return;
      }
      drag.targetIndex = next;
      if (next === drag.fromIndex) indicatorStore.set(null);
      else showIndicator(slot, drag.rects);
    };

    const handleDrop = (drag: ActiveDrag, ptr: DragPointer, droppedId: string | null) => {
      indicatorStore.set(null);
      const { axis: a, listZoneId: zid, edgeSlop: slop } = snap;
      const within =
        (droppedId === null || droppedId === zid) &&
        (droppedId === zid || (drag.withinBounds && inPerpSlop(ptr, drag.listRect, a, slop)));
      if (!within) return resetDisplacements(false);
      const { targetIndex } = resolveSortableTarget(
        localCoordOf(ptr, drag.listRect, drag.rects, drag.fromIndex, a),
        drag.rects,
        drag.fromIndex,
      );
      if (targetIndex !== drag.fromIndex && targetIndex >= 0) {
        commitMoved(drag.movedKey, drag.fromIndex, targetIndex, drag.keys);
      } else {
        resetDisplacements(false);
      }
    };

    const cancelKeyboard = () => {
      if (!kb) return;
      const res = handleSortableKey(kb, {
        key: "Escape",
        focusedKey: kb.activeKey,
        focusedIndex: kb.fromIndex,
        count: kbKeys.length,
        axis: snap.axis,
      });
      kb = null;
      kbKeys = [];
      setKeyboardActiveKey(null);
      indicatorStore.set(null);
      resetDisplacements(false);
      if (res.consumed) announcementStore.set(res.announcement);
    };

    const handleKey = (itemKey: string, key: string): boolean => {
      if (snap.disabled || activeDrag) return false;
      const keys = kb ? kbKeys : snap.keys;
      const focusedIndex = keys.indexOf(itemKey);
      const res = handleSortableKey(kb, {
        key,
        focusedKey: itemKey,
        focusedIndex,
        count: keys.length,
        axis: snap.axis,
      });
      if (!res.consumed) return false;
      if (res.cancelled) {
        cancelKeyboard();
        return true;
      }
      announcementStore.set(res.announcement);
      if (kb === null && res.next !== null) {
        kb = res.next;
        kbKeys = [...snap.keys];
        kbRects = measure(kbKeys, (m) => void (kbRects = m)).rects;
        setKeyboardActiveKey(kb.activeKey);
        return true;
      }
      if (res.next !== null) {
        kb = res.next;
        if (snap.feedback === "displace") {
          applyDisplacements(kbKeys, kbRects, kb.fromIndex, kb.targetIndex, true);
        } else if (kb.targetIndex === kb.fromIndex) {
          indicatorStore.set(null);
        } else {
          showIndicator(
            kb.targetIndex > kb.fromIndex ? kb.targetIndex + 1 : kb.targetIndex,
            kbRects,
          );
        }
        return true;
      }
      const snapshotKeys = kbKeys;
      kb = null;
      kbKeys = [];
      setKeyboardActiveKey(null);
      indicatorStore.set(null);
      if (res.commit) {
        commitMoved(res.commit.movedKey, res.commit.fromIndex, res.commit.toIndex, snapshotKeys);
      } else {
        resetDisplacements(false);
      }
      return true;
    };

    return {
      indicatorStore,
      announcementStore,
      syncCommitted: (next: typeof snap) => {
        snap = next;
        if (activeDrag && (next.disabled || !sameKeyOrder(next.keys, activeDrag.keys))) {
          activeDrag = null;
          indicatorStore.set(null);
          resetDisplacements(false);
          session.cancel();
        }
        if (kb && (next.disabled || !sameKeyOrder(next.keys, kbKeys))) cancelKeyboard();
      },
      registerDisplacement: (key: string, sv: SharedValue<number>) => {
        displacements.set(key, sv);
        return () => void (displacements.get(key) === sv && displacements.delete(key));
      },
      registerRowNode: (key: string, node: View | null) =>
        void (node ? rowNodes.set(key, node) : rowNodes.delete(key)),
      reportLayout: (key: string, rect: SortableItemRect) => void layouts.set(key, rect),
      onDragStart: (sourceId: string, movedKey: string) => {
        cancelKeyboard();
        const keys = [...snap.keys];
        const fromIndex = keys.indexOf(movedKey);
        if (fromIndex < 0) return;
        const drag: ActiveDrag = {
          sourceId,
          movedKey,
          fromIndex,
          targetIndex: fromIndex,
          keys,
          rects: [],
          listRect: null,
          withinBounds: true,
        };
        activeDrag = drag;
        Object.assign(
          drag,
          measure(keys, (rects, listRect) => {
            if (activeDrag === drag) Object.assign(drag, { rects, listRect });
          }),
        );
      },
      onSessionEvent: (event: ActiveDragEvent) => {
        const drag = activeDrag;
        if (!drag || event.sourceId !== drag.sourceId) return;
        if (event.type === "cancel") {
          activeDrag = null;
          indicatorStore.set(null);
          return resetDisplacements(false);
        }
        const liveRect = session.getTargetRect(snap.listZoneId);
        if (liveRect) drag.listRect = liveRect;
        if (event.type === "move") return handleMove(drag, event.pointer, event.hoveredTargetId);
        activeDrag = null;
        handleDrop(drag, event.pointer, event.droppedTargetId);
      },
      onKeyDown: handleKey,
      onBlur: (itemKey: string) => {
        if (kb && kb.activeKey === itemKey) cancelKeyboard();
      },
    };
  });

  // Publish owner inputs only on commit, never mid-render.
  useLayoutEffect(() => {
    rt.syncCommitted({
      items,
      keys: displayedKeys,
      onReorder,
      commitReorder,
      axis,
      feedback,
      disabled,
      listZoneId,
      edgeSlop,
      bumpTransformEpochs,
    });
  }, [
    axis,
    bumpTransformEpochs,
    commitReorder,
    disabled,
    displayedKeys,
    edgeSlop,
    feedback,
    items,
    listZoneId,
    onReorder,
    rt,
  ]);

  useEffect(() => session.subscribeActiveEvents(rt.onSessionEvent), [rt, session]);

  const rowEnv = useMemo<RowEnv>(
    () => ({
      listId,
      groupId: resolvedGroupId,
      axis,
      draggableAxis,
      feedback,
      handleOnly,
      disabled,
      simultaneousGestureRef,
      itemStyle,
      rt,
    }),
    [
      axis,
      disabled,
      draggableAxis,
      feedback,
      handleOnly,
      itemStyle,
      listId,
      resolvedGroupId,
      rt,
      simultaneousGestureRef,
    ],
  );
  // Match this list's originating sourceId so sibling lists with overlapping local keys never
  // swallow drops meant for an enclosing external drop zone (e.g. split panes).
  const acceptsPayload = useCallback(
    (p: DragPayload): p is SortableItemPayload =>
      p.kind === "sortable-item" &&
      p.groupId === resolvedGroupId &&
      session.isDraggingSource(`sortable:${listId}:${p.itemId}`),
    [listId, resolvedGroupId, session],
  );
  const listStyle = useMemo(
    () => [axis === "horizontal" ? rnStyles.horizontalList : rnStyles.verticalList, style],
    [axis, style],
  );

  return (
    <DropZone
      id={listZoneId}
      accepts={acceptsPayload}
      disabled={disabled}
      onDrop={NOOP_DROP}
      testID={testID}
    >
      <SortablePanScope
        axis={draggableAxis}
        disabled={disabled}
        simultaneousGestureRef={simultaneousGestureRef}
      >
        <RowEnvContext.Provider value={rowEnv}>
          <View ref={listContainerRef} collapsable={false} style={listStyle}>
            {items.map((item, index) => {
              const key = displayedKeys[index];
              return (
                <SortableRow
                  key={key}
                  item={item}
                  itemKey={key}
                  index={index}
                  transformEpoch={transformHostKeys.get(key) ?? 0}
                  isKeyboardDragging={keyboardActiveKey === key}
                  renderItem={renderItem}
                  renderPreview={renderPreview}
                />
              );
            })}
            {feedback === "indicator" ? (
              <InsertionIndicatorOverlay
                store={rt.indicatorStore}
                axis={axis}
                renderInsertionIndicator={renderInsertionIndicator}
              />
            ) : null}
            <LiveAnnouncementRegion store={rt.announcementStore} />
          </View>
        </RowEnvContext.Provider>
      </SortablePanScope>
    </DropZone>
  );
}

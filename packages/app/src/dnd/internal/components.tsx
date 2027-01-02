import {
  createContext,
  memo,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ViewStyle,
} from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";
import { TouchHoldContext, useTouchHolds } from "@/components/ui/touch-hold";
import { isWeb } from "@/constants/platform";
import type {
  DragHandleProps,
  DragPayload,
  DragPayloadMap,
  DragScrollContainerBinding,
  DragScrollContainerOptions,
  DraggableProps,
  DropAccepts,
  DropContext,
  DropZoneProps,
  WindowRect,
} from "../types";
import type { DragHandleKeyboardBinding, DragSourceConfig } from "./driver/controllers";
import { PointerDragHandle, PointerDriverHost } from "./driver/pointer-driver";
import { DragOverlayPortal, DragOverlayPortalHost } from "./overlay-portal";
import {
  createDragSession,
  type DragSession,
  type DropTargetSpec,
  type MatchedDropHandlers,
  type OverlaySnapshot,
  type ScrollContainerSpec,
} from "./session";

interface DragRuntimeValue {
  session: DragSession;
  overlayX: SharedValue<number>;
  overlayY: SharedValue<number>;
}

const DragRuntimeContext = createContext<DragRuntimeValue | null>(null);
const ScrollScopeContext = createContext<readonly string[]>([]);
export const DropDepthContext = createContext<number>(0);
export const DragHandleKeyboardContext = createContext<DragHandleKeyboardBinding | null>(null);

export function useDragRuntime(): DragRuntimeValue {
  const runtime = useContext(DragRuntimeContext);
  if (!runtime) throw new Error("DnD components must be rendered inside <DragProvider>.");
  return runtime;
}

const DragPreviewFrame = memo(function DragPreviewFrame({
  snapshot,
  x,
  y,
}: {
  snapshot: OverlaySnapshot;
  x: SharedValue<number>;
  y: SharedValue<number>;
}): ReactElement {
  const { x: startX, y: startY } = snapshot.startPointer;
  // Position the layout origin at startPointer and animate only the delta from startPointer so
  // frame 1 on Fabric paints at the lifted slot even before Reanimated's UI style attaches.
  const baseStyle = useMemo<ViewStyle>(
    () => ({
      position: "absolute",
      left: startX,
      top: startY,
      pointerEvents: "none",
    }),
    [startX, startY],
  );
  const anim = useAnimatedStyle(
    () => ({
      transform: [{ translateX: x.value - startX }, { translateY: y.value - startY }],
    }),
    [startX, startY, x, y],
  );
  return (
    <Animated.View style={[baseStyle, anim]} testID="dnd-overlay-preview">
      {snapshot.renderPreview()}
    </Animated.View>
  );
});

function DragOverlayHost({ session, overlayX, overlayY }: DragRuntimeValue): ReactElement | null {
  const snap = useSyncExternalStore(
    session.subscribeOverlay,
    session.getOverlaySnapshot,
    session.getOverlaySnapshot,
  );
  return snap ? (
    <DragOverlayPortal>
      <DragPreviewFrame key={snap.dragId} snapshot={snap} x={overlayX} y={overlayY} />
    </DragOverlayPortal>
  ) : null;
}

export function DragProvider({ children }: { children: ReactNode }): ReactElement {
  const [session] = useState(() => createDragSession());
  const overlayX = useSharedValue(0);
  const overlayY = useSharedValue(0);
  useLayoutEffect(() => {
    session.setOverlayPointerListener((x, y) => {
      overlayX.value = x;
      overlayY.value = y;
    });
    return () => session.setOverlayPointerListener(null);
  }, [overlayX, overlayY, session]);
  const value = useMemo(() => ({ session, overlayX, overlayY }), [overlayX, overlayY, session]);
  return (
    <DragRuntimeContext.Provider value={value}>
      {children}
      <DragOverlayHost session={session} overlayX={overlayX} overlayY={overlayY} />
      <DragOverlayPortalHost />
    </DragRuntimeContext.Provider>
  );
}

function readDomRect(cur: object): WindowRect | null {
  if (!("getBoundingClientRect" in cur) || typeof cur.getBoundingClientRect !== "function") {
    return null;
  }
  const r = cur.getBoundingClientRect();
  if (!r || typeof r.left !== "number" || typeof r.top !== "number") return null;
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

function measureInWindowNode(cur: object, cb: (r: WindowRect | null) => void): boolean {
  if (!("measureInWindow" in cur) || typeof cur.measureInWindow !== "function") return false;
  cur.measureInWindow((x: number, y: number, width: number, height: number) =>
    cb({ x, y, width, height }),
  );
  return true;
}

export function measureViewNode(
  node: unknown,
  cb: (r: WindowRect | null) => void,
  options?: { preferDomRect?: boolean },
): void {
  const preferDomRect = options?.preferDomRect ?? isWeb;
  const list: unknown[] = [node];
  if (typeof node === "object" && node !== null) {
    for (const k of ["getScrollableNode", "getNativeScrollRef"] as const) {
      const fn = k in node ? Reflect.get(node, k) : null;
      if (typeof fn === "function") list.push(fn.call(node));
    }
  }
  for (const cur of list) {
    if (typeof cur !== "object" || cur === null) continue;
    // On DOM (web/Electron), getBoundingClientRect is synchronous and reflects live scroll while
    // RNW's measureInWindow defers behind setTimeout(0). On native Fabric hosts, measureInWindow
    // includes live native scroll offsets that Fabric's getBoundingClientRect can lag behind.
    if (preferDomRect) {
      const rect = readDomRect(cur);
      if (rect) return cb(rect);
    }
    if (measureInWindowNode(cur, cb)) return;
    const fallbackRect = readDomRect(cur);
    if (fallbackRect) return cb(fallbackRect);
  }
  cb(null);
}

interface RegistryOps<Spec> {
  register: (s: Spec) => number;
  update: (id: string, token: number, s: Spec) => boolean;
  unregister: (id: string, token: number) => boolean;
}

function useRegistrySlot<Spec>(id: string, spec: Spec, ops: RegistryOps<Spec> | null) {
  const slot = useRef<{
    id: string;
    token: number;
    unregister: RegistryOps<Spec>["unregister"];
  } | null>(null);
  useLayoutEffect(() => {
    if (!ops) {
      if (slot.current) {
        slot.current.unregister(slot.current.id, slot.current.token);
        slot.current = null;
      }
      return;
    }
    if (slot.current?.id === id && slot.current.unregister === ops.unregister) {
      ops.update(id, slot.current.token, spec);
      return;
    }
    if (slot.current) slot.current.unregister(slot.current.id, slot.current.token);
    slot.current = { id, token: ops.register(spec), unregister: ops.unregister };
  }, [id, ops, spec]);
  useLayoutEffect(
    () => () => {
      if (slot.current) slot.current.unregister(slot.current.id, slot.current.token);
      slot.current = null;
    },
    [],
  );
  return slot;
}

export function DraggableHost<P extends DragPayload>({
  id,
  payload,
  disabled = false,
  handleOnly = false,
  axis = "both",
  renderPreview,
  onDragStart,
  onDragEnd,
  simultaneousGestureRef,
  preserveActiveOnUnmount = false,
  style,
  testID,
  children,
}: DraggableProps<P> & { preserveActiveOnUnmount?: boolean }): ReactElement {
  const { session, overlayX, overlayY } = useDragRuntime();
  const keyboard = useContext(DragHandleKeyboardContext);
  const outerTouchHolds = useContext(TouchHoldContext);
  const ownTouchHolds = useTouchHolds();
  // An item with a handle never holds its body, so menus and draggables inside it stay independent.
  const touchHolds = handleOnly ? outerTouchHolds : ownTouchHolds;
  const getDragging = useCallback(() => session.isDraggingSource(id), [id, session]);
  const isDragging = useSyncExternalStore(session.subscribeState, getDragging, getDragging);
  const source = useMemo<DragSourceConfig>(
    () => ({
      id,
      payload,
      disabled,
      handleOnly,
      touchHolds,
      axis,
      renderPreview: renderPreview ? () => renderPreview(payload) : undefined,
      onDragStart: onDragStart ? () => onDragStart(payload) : undefined,
      onDragEnd: onDragEnd ? (r) => onDragEnd({ payload, dropped: r.dropped }) : undefined,
    }),
    [axis, disabled, handleOnly, id, onDragEnd, onDragStart, payload, renderPreview, touchHolds],
  );
  return (
    <PointerDriverHost
      source={source}
      keyboard={handleOnly ? null : keyboard}
      isDragging={isDragging}
      simultaneousGestureRef={simultaneousGestureRef}
      preserveActiveOnUnmount={preserveActiveOnUnmount}
      style={style}
      testID={testID}
      session={session}
      overlayX={overlayX}
      overlayY={overlayY}
    >
      <TouchHoldContext.Provider value={touchHolds}>
        {typeof children === "function" ? children({ isDragging }) : children}
      </TouchHoldContext.Provider>
    </PointerDriverHost>
  );
}

export function Draggable<P extends DragPayload>(props: DraggableProps<P>): ReactElement {
  return <DraggableHost {...props} />;
}

export const DragHandle = (props: DragHandleProps): ReactElement => {
  const keyboard = useContext(DragHandleKeyboardContext);
  return <PointerDragHandle {...props} keyboard={keyboard} />;
};

export const matchesAccepts = <K extends keyof DragPayloadMap>(
  accepts: DropAccepts<K>,
  p: DragPayload,
): p is Extract<DragPayload, { kind: K }> =>
  typeof accepts === "function" ? accepts(p) : accepts.some((k) => k === p.kind);

export interface DropTargetRegistrationOptions<K extends keyof DragPayloadMap> {
  id: string;
  accepts: DropAccepts<K>;
  disabled?: boolean;
  priority?: number;
  viewRef: { current: View | null };
  onEnter?: (ctx: DropContext<Extract<DragPayload, { kind: K }>>) => void;
  onMove?: (ctx: DropContext<Extract<DragPayload, { kind: K }>>) => void;
  onLeave?: () => void;
  onDrop: (ctx: DropContext<Extract<DragPayload, { kind: K }>>) => void;
}

export function useDropTargetRegistration<K extends keyof DragPayloadMap>({
  id,
  accepts,
  disabled = false,
  priority = 0,
  viewRef,
  onEnter,
  onMove,
  onLeave,
  onDrop,
}: DropTargetRegistrationOptions<K>): { depth: number; isOver: boolean; canDrop: boolean } {
  const { session } = useDragRuntime();
  const scrollIds = useContext(ScrollScopeContext);
  const depth = useContext(DropDepthContext);
  const getOver = useCallback(() => session.isTargetOver(id), [id, session]);
  const getCanDrop = useCallback(() => session.canTargetDrop(id), [id, session]);
  const isOver = useSyncExternalStore(session.subscribeState, getOver, getOver);
  const canDrop = useSyncExternalStore(session.subscribeState, getCanDrop, getCanDrop);
  const spec = useMemo<DropTargetSpec>(
    () => ({
      id,
      disabled,
      priority,
      depth,
      scrollContainerIds: scrollIds,
      measure: (cb) => measureViewNode(viewRef.current, cb),
      match: (payload: DragPayload): MatchedDropHandlers | null => {
        if (!matchesAccepts(accepts, payload)) return null;
        return {
          onEnter: onEnter ? (ctx) => onEnter({ ...ctx, payload }) : undefined,
          onMove: onMove ? (ctx) => onMove({ ...ctx, payload }) : undefined,
          onLeave,
          onDrop: (ctx) => onDrop({ ...ctx, payload }),
        };
      },
    }),
    [accepts, depth, disabled, id, onDrop, onEnter, onLeave, onMove, priority, scrollIds, viewRef],
  );
  const targetOps = useMemo<RegistryOps<DropTargetSpec>>(
    () => ({
      register: session.registerTarget,
      update: session.updateTarget,
      unregister: session.unregisterTarget,
    }),
    [session],
  );
  useRegistrySlot(id, spec, targetOps);
  return { depth, isOver, canDrop };
}

export function DropZone<K extends keyof DragPayloadMap>({
  id,
  accepts,
  disabled = false,
  priority = 0,
  onEnter,
  onMove,
  onLeave,
  onDrop,
  style,
  testID,
  children,
}: DropZoneProps<K>): ReactElement {
  const viewRef = useRef<View>(null);
  const { depth, isOver, canDrop } = useDropTargetRegistration({
    id,
    accepts,
    disabled,
    priority,
    viewRef,
    onEnter,
    onMove,
    onLeave,
    onDrop,
  });
  return (
    <View ref={viewRef} collapsable={false} style={style} testID={testID}>
      <DropDepthContext.Provider value={depth + 1}>
        {typeof children === "function" ? children({ isOver, canDrop }) : children}
      </DropDepthContext.Provider>
    </View>
  );
}

const NOOP_SCROLL_PROPS: DragScrollContainerBinding["scrollProps"] = {
  onScroll: () => {},
  onContentSizeChange: () => {},
  onLayout: () => {},
  scrollEventThrottle: 16,
};

function scrollNodeToOffset(
  node: DragScrollContainerOptions["scrollRef"]["current"],
  axis: DragScrollContainerOptions["axis"],
  offset: number,
  animated: boolean,
): boolean {
  if (!node) return false;
  if ("scrollTo" in node && typeof node.scrollTo === "function") {
    node.scrollTo(axis === "vertical" ? { y: offset, animated } : { x: offset, animated });
    return true;
  }
  if ("scrollToOffset" in node && typeof node.scrollToOffset === "function") {
    node.scrollToOffset({ offset, animated });
    return true;
  }
  return false;
}

export function useDragScrollContainer(
  options: DragScrollContainerOptions,
): DragScrollContainerBinding {
  const { scrollRef, axis, edgePx, maxSpeedPx, disabled = false } = options;
  const runtime = useContext(DragRuntimeContext);
  const session = runtime?.session ?? null;
  const id = useId();
  const parentIds = useContext(ScrollScopeContext);
  const chain = useMemo<readonly string[]>(() => [...parentIds, id], [id, parentIds]);
  const [scope] = useState(() => {
    let ids: readonly string[] = chain;
    const subs = new Set<() => void>();
    const subscribe = (fn: () => void) => (subs.add(fn), () => void subs.delete(fn));
    function ScrollScope({ children }: { children: ReactNode }): ReactElement {
      const value = useSyncExternalStore(
        subscribe,
        () => ids,
        () => ids,
      );
      return <ScrollScopeContext.Provider value={value}>{children}</ScrollScopeContext.Provider>;
    }
    return {
      setIds: (next: readonly string[]) => {
        if (ids === next) return;
        ids = next;
        subs.forEach((fn) => fn());
      },
      ScrollScope,
    };
  });
  useLayoutEffect(() => scope.setIds(chain), [chain, scope]);

  const scrollTo = useCallback(
    (offset: number, opts?: { animated?: boolean }) =>
      scrollNodeToOffset(scrollRef.current, axis, offset, opts?.animated ?? false),
    [axis, scrollRef],
  );

  const spec = useMemo<ScrollContainerSpec>(
    () => ({
      id,
      axis,
      edgePx,
      maxSpeedPx,
      disabled,
      parentScrollContainerIds: parentIds,
      measure: (cb) => measureViewNode(scrollRef.current, cb),
      scrollTo: (offset) => scrollTo(offset, { animated: false }),
    }),
    [axis, disabled, edgePx, id, maxSpeedPx, parentIds, scrollRef, scrollTo],
  );
  const containerOps = useMemo<RegistryOps<ScrollContainerSpec> | null>(
    () =>
      session
        ? {
            register: session.registerContainer,
            update: session.updateContainer,
            unregister: session.unregisterContainer,
          }
        : null,
    [session],
  );
  const slotRef = useRegistrySlot(id, spec, containerOps);
  const isV = axis === "vertical";
  const report = useCallback(
    (patch: { offset?: number; contentSize?: number; viewportSize?: number }) => {
      if (session && slotRef.current)
        session.reportContainerScroll(id, slotRef.current.token, patch);
    },
    [id, session, slotRef],
  );
  const reportScrollMetrics = useCallback(
    (metrics: { offset: number; contentSize: number; viewportSize: number }) => {
      report(metrics);
    },
    [report],
  );
  const scrollProps = useMemo(() => {
    if (!session) return NOOP_SCROLL_PROPS;
    return {
      onScroll: (e: NativeSyntheticEvent<NativeScrollEvent>) => {
        const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
        report({
          offset: isV ? contentOffset.y : contentOffset.x,
          contentSize: isV ? contentSize.height : contentSize.width,
          viewportSize: isV ? layoutMeasurement.height : layoutMeasurement.width,
        });
      },
      onContentSizeChange: (w: number, h: number) => report({ contentSize: isV ? h : w }),
      onLayout: (e: LayoutChangeEvent) =>
        report({ viewportSize: isV ? e.nativeEvent.layout.height : e.nativeEvent.layout.width }),
      scrollEventThrottle: 16,
    };
  }, [isV, report, session]);
  return useMemo(
    () => ({ scrollProps, scrollTo, reportScrollMetrics, ScrollScope: scope.ScrollScope }),
    [reportScrollMetrics, scope.ScrollScope, scrollProps, scrollTo],
  );
}

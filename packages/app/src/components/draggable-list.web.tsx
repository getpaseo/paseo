import {
  createContext,
  memo,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type Ref,
} from "react";
import { ScrollView, View } from "react-native";
import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  type Modifier,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type {
  DraggableListDragHandleProps,
  DraggableListHandleProps,
  DraggableListProps,
  DraggableRenderItemInfo,
} from "./draggable-list.types";
import { getDragActivationConstraints, useDragReorderState } from "./drag-reorder";

export type { DraggableListHandleProps, DraggableListProps, DraggableRenderItemInfo };

/** The row's dnd-kit activator, for its handle. Absent unless the list uses drag handles. */
const RowHandleContext = createContext<DraggableListDragHandleProps | undefined>(undefined);

// React Native's style types have no `cursor: "grab"`; react-native-web passes it through.
const GRAB_CURSOR = { cursor: "grab" } as object;

export function DraggableListHandle({
  accessibilityLabel,
  testID,
  style,
  children,
}: DraggableListHandleProps) {
  const handle = useContext(RowHandleContext);
  // The handle is a labelled button; dnd-kit's own role, focus stop and "sortable" description
  // would replace that.
  const {
    role: _role,
    tabIndex: _tabIndex,
    "aria-roledescription": _roleDescription,
    ...attributes
  } = handle?.attributes ?? {};
  const handleStyle = useMemo(() => [GRAB_CURSOR, style], [style]);
  return (
    <View
      {...attributes}
      {...handle?.listeners}
      ref={handle?.setActivatorNodeRef as unknown as Ref<View>}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      style={handleStyle}
      testID={testID}
    >
      {children}
    </View>
  );
}

/**
 * How many rows each list draws in its first render. Later rows hold their place with an
 * estimated height and are drawn once they come within a screen of the visible area, so opening
 * a long list (the sidebar at hundreds of workspaces) costs about a screenful of rows. Every row
 * stays a dnd-kit sortable, so dragging and keyboard reordering see the whole list.
 */
const FIRST_RENDER_ROWS = 24;
const DEFAULT_ROW_HEIGHT = 40;

interface RowWindow {
  /** Calls `onNear` once `node` is within a screen of its scroll container's visible area. */
  watch: (node: HTMLElement, onNear: () => void) => () => void;
  reportHeight: (id: string, height: number) => void;
}

const RowWindowContext = createContext<RowWindow | null>(null);
/** Height for a row not drawn yet: the average of the list's rows drawn so far. */
const RowEstimateContext = createContext(DEFAULT_ROW_HEIGHT);

function RowPlaceholder() {
  const height = useContext(RowEstimateContext);
  const style = useMemo(() => ({ height }), [height]);
  return <div aria-hidden style={style} />;
}

function scrollContainerOf(node: HTMLElement): HTMLElement | null {
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent);
    if (overflowY === "auto" || overflowY === "scroll") return parent;
  }
  return null;
}

/** One IntersectionObserver per scroll container, shared by every list inside it. */
const observersByRoot = new Map<
  HTMLElement | null,
  { observer: IntersectionObserver; callbacks: Map<Element, () => void> }
>();

function watchNearViewport(node: HTMLElement, onNear: () => void): () => void {
  if (typeof IntersectionObserver === "undefined") {
    onNear();
    return () => {};
  }
  const root = scrollContainerOf(node);
  let entry = observersByRoot.get(root);
  if (!entry) {
    const callbacks = new Map<Element, () => void>();
    const observer = new IntersectionObserver(
      (records) => {
        for (const record of records) {
          if (!record.isIntersecting) continue;
          const callback = callbacks.get(record.target);
          callbacks.delete(record.target);
          observer.unobserve(record.target);
          callback?.();
        }
      },
      { root, rootMargin: "100% 0px" },
    );
    entry = { observer, callbacks };
    observersByRoot.set(root, entry);
  }
  const { observer, callbacks } = entry;
  callbacks.set(node, onNear);
  observer.observe(node);
  return () => {
    if (!callbacks.delete(node)) return;
    observer.unobserve(node);
    if (callbacks.size === 0) {
      observer.disconnect();
      observersByRoot.delete(root);
    }
  };
}

function useRowWindow(): { rowWindow: RowWindow; estimate: number } {
  const heightsRef = useRef(new Map<string, number>());
  const [estimate, setEstimate] = useState(DEFAULT_ROW_HEIGHT);
  const reportHeight = useCallback((id: string, height: number) => {
    const heights = heightsRef.current;
    if (height <= 0 || heights.get(id) === height) return;
    heights.set(id, height);
    let total = 0;
    for (const value of heights.values()) total += value;
    const average = Math.round(total / heights.size);
    setEstimate((current) => (Math.abs(current - average) >= 1 ? average : current));
  }, []);
  const rowWindow = useMemo(() => ({ watch: watchNearViewport, reportHeight }), [reportHeight]);
  return { rowWindow, estimate };
}

const restrictToVerticalAxis: Modifier = ({ transform }) => ({
  ...transform,
  x: 0,
});

const DND_MODIFIERS = [restrictToVerticalAxis];
const DRAG_ACTIVATION_CONFIG = {
  movementDistance: 6,
  touchHoldDelayMs: 180,
  touchHoldTolerance: 8,
};

function areRecordsEqual(
  left: Record<string, unknown> | undefined,
  right: Record<string, unknown> | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => Object.is(left[key], right[key]));
}

function useShallowStableRecord(
  value: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const stableRef = useRef(value);
  if (!areRecordsEqual(stableRef.current, value)) {
    stableRef.current = value;
  }
  return stableRef.current;
}

function useStableListenerRecord(
  listeners: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const latestListenersRef = useRef(listeners);
  latestListenersRef.current = listeners;
  const listenerKeys = Object.keys(listeners ?? {}).sort();
  const listenerKeySignature = listenerKeys.join("\u0000");
  const stableListenersRef = useRef<{
    keySignature: string;
    listeners: Record<string, unknown> | undefined;
  }>(undefined);
  if (stableListenersRef.current?.keySignature !== listenerKeySignature) {
    stableListenersRef.current = {
      keySignature: listenerKeySignature,
      listeners:
        listenerKeys.length === 0
          ? undefined
          : Object.fromEntries(
              listenerKeys.map((key) => [
                key,
                (...args: unknown[]) => {
                  const listener = latestListenersRef.current?.[key];
                  if (typeof listener === "function") {
                    return Reflect.apply(listener, undefined, args);
                  }
                },
              ]),
            ),
    };
  }
  return stableListenersRef.current.listeners;
}

interface SortableItemProps<T> {
  id: string;
  item: T;
  index: number;
  renderItem: (info: DraggableRenderItemInfo<T>) => ReactElement;
  activeId: string | null;
  useDragHandle: boolean;
}

function SortableItemInner<T>({
  id,
  item,
  index,
  renderItem,
  activeId,
  useDragHandle,
}: SortableItemProps<T>) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });

  const rowWindow = useContext(RowWindowContext);
  const [drawn, setDrawn] = useState(index < FIRST_RENDER_ROWS || rowWindow === null);
  const nodeRef = useRef<HTMLDivElement | null>(null);
  const setRowRef = useCallback(
    (node: HTMLDivElement | null) => {
      nodeRef.current = node;
      setNodeRef(node);
    },
    [setNodeRef],
  );
  const watch = rowWindow?.watch;
  const reportHeight = rowWindow?.reportHeight;
  useLayoutEffect(() => {
    const node = nodeRef.current;
    if (!node) return;
    if (drawn) {
      reportHeight?.(id, node.offsetHeight);
      return;
    }
    return watch?.(node, () => setDrawn(true));
  }, [drawn, id, reportHeight, watch]);

  const dragRef = useRef<(() => void) | null>(null);

  const drag = useCallback(() => {
    // dnd-kit handles drag initiation via listeners
    // This is a no-op but matches the mobile API
  }, []);

  // Store listeners in ref so drag handle can access them
  dragRef.current = () => {
    // Trigger drag - handled by dnd-kit's listeners
  };

  // dnd-kit can set `scaleX/scaleY` on the active item when dragging over a
  // differently-sized droppable. For variable-height rows this can look like
  // the "ghost" stretches. Keep the dragged item's size stable by zeroing
  // out the dnd-kit scaling component.
  const baseTransform = CSS.Transform.toString(
    transform && isDragging ? { ...transform, scaleX: 1, scaleY: 1 } : transform,
  );
  const scaleTransform = isDragging ? "scale(1.02)" : "";
  const combinedTransform = [baseTransform, scaleTransform].filter(Boolean).join(" ");

  const style = useMemo(
    () => ({
      transform: combinedTransform || undefined,
      transition,
      opacity: isDragging ? 0.9 : 1,
      zIndex: isDragging ? 1000 : 1,
    }),
    [combinedTransform, transition, isDragging],
  );
  const stableAttributes = useShallowStableRecord(attributes as unknown as Record<string, unknown>);
  const stableListeners = useStableListenerRecord(
    listeners as unknown as Record<string, unknown> | undefined,
  );
  const dragHandleProps = useMemo(
    () =>
      useDragHandle
        ? {
            attributes: stableAttributes,
            listeners: stableListeners,
            setActivatorNodeRef: setActivatorNodeRef as unknown as (node: unknown) => void,
          }
        : undefined,
    [setActivatorNodeRef, stableAttributes, stableListeners, useDragHandle],
  );

  const info: DraggableRenderItemInfo<T> = {
    item,
    index,
    drag,
    isActive: activeId === id,
    dragHandleProps,
  };

  const wrapperProps = useDragHandle
    ? { ref: setRowRef }
    : { ref: setRowRef, ...attributes, ...listeners };

  return (
    <div {...wrapperProps} style={style}>
      {drawn || isDragging ? (
        <RowHandleContext.Provider value={dragHandleProps}>
          {renderItem(info)}
        </RowHandleContext.Provider>
      ) : (
        <RowPlaceholder />
      )}
    </div>
  );
}

const SortableItem = memo(SortableItemInner) as typeof SortableItemInner;

export function DraggableList<T>({
  data,
  keyExtractor,
  renderItem,
  onDragEnd,
  style,
  containerStyle,
  contentContainerStyle,
  testID,
  ListFooterComponent,
  ListHeaderComponent,
  ListEmptyComponent,
  showsVerticalScrollIndicator = true,
  scrollEnabled = true,
  extraData: _extraData,
  useDragHandle = false,
  // simultaneousGestureRef is native-only, ignored on web
  onDragBegin,
  nestable: _nestable = false,
}: DraggableListProps<T>) {
  const { activeId, items, handlers } = useDragReorderState({
    data,
    keyExtractor,
    onDragEnd,
    onDragBegin,
  });
  const activationConstraints = getDragActivationConstraints(useDragHandle, DRAG_ACTIVATION_CONFIG);

  const sensors = useSensors(
    useSensor(MouseSensor, {
      activationConstraint: activationConstraints.mouse,
    }),
    useSensor(TouchSensor, {
      activationConstraint: activationConstraints.touch,
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const { rowWindow, estimate } = useRowWindow();

  const ids = useMemo(
    () => items.map((item, index) => keyExtractor(item, index)),
    [items, keyExtractor],
  );
  const wrapperStyle = useMemo(
    () => [
      { position: "relative" as const },
      scrollEnabled ? { flex: 1, minHeight: 0 } : null,
      containerStyle,
    ],
    [scrollEnabled, containerStyle],
  );

  return (
    <View style={wrapperStyle}>
      {scrollEnabled ? (
        <ScrollView
          testID={testID}
          style={style}
          contentContainerStyle={contentContainerStyle}
          showsVerticalScrollIndicator={showsVerticalScrollIndicator}
        >
          {ListHeaderComponent}
          {items.length === 0 && ListEmptyComponent}
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={DND_MODIFIERS}
            onDragStart={handlers.onDragStart}
            onDragCancel={handlers.onDragCancel}
            onDragEnd={handlers.onDragEnd}
          >
            <SortableContext items={ids} strategy={verticalListSortingStrategy}>
              <RowWindowContext.Provider value={rowWindow}>
                <RowEstimateContext.Provider value={estimate}>
                  {items.map((item, index) => {
                    const id = keyExtractor(item, index);
                    return (
                      <SortableItem
                        key={id}
                        id={id}
                        item={item}
                        index={index}
                        renderItem={renderItem}
                        activeId={activeId}
                        useDragHandle={useDragHandle}
                      />
                    );
                  })}
                </RowEstimateContext.Provider>
              </RowWindowContext.Provider>
            </SortableContext>
          </DndContext>
          {ListFooterComponent}
        </ScrollView>
      ) : (
        <>
          {ListHeaderComponent}
          {items.length === 0 && ListEmptyComponent}
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={DND_MODIFIERS}
            onDragStart={handlers.onDragStart}
            onDragCancel={handlers.onDragCancel}
            onDragEnd={handlers.onDragEnd}
          >
            <SortableContext items={ids} strategy={verticalListSortingStrategy}>
              <RowWindowContext.Provider value={rowWindow}>
                <RowEstimateContext.Provider value={estimate}>
                  {items.map((item, index) => {
                    const id = keyExtractor(item, index);
                    return (
                      <SortableItem
                        key={id}
                        id={id}
                        item={item}
                        index={index}
                        renderItem={renderItem}
                        activeId={activeId}
                        useDragHandle={useDragHandle}
                      />
                    );
                  })}
                </RowEstimateContext.Provider>
              </RowWindowContext.Provider>
            </SortableContext>
          </DndContext>
          {ListFooterComponent}
        </>
      )}
    </View>
  );
}

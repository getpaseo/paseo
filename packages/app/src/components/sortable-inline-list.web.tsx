import { useCallback, useId, useMemo, type ReactElement } from "react";
import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  PointerSensor,
  type Modifier,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  horizontalListSortingStrategy,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS, useCombinedRefs } from "@dnd-kit/utilities";
import type { DraggableRenderItemInfo } from "./draggable-list.types";
import { useDragReorderState } from "./drag-reorder";

const restrictToHorizontalAxis: Modifier = ({ transform }) => ({
  ...transform,
  y: 0,
});

const DND_MODIFIERS: Modifier[] = [restrictToHorizontalAxis];

const EXTERNAL_DRAG_ACTIVE_STYLE = { opacity: 0.3, zIndex: 1000 };
const EXTERNAL_DRAG_IDLE_STYLE = { opacity: 1, zIndex: 1 };

function SortableItem<T>({
  id,
  item,
  index,
  renderItem,
  activeId,
  useDragHandle,
  disabled,
  itemData,
}: {
  id: string;
  item: T;
  index: number;
  renderItem: (info: DraggableRenderItemInfo<T>) => ReactElement;
  activeId: string | null;
  useDragHandle: boolean;
  disabled: boolean;
  itemData?: Record<string, unknown>;
}): ReactElement {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled, data: itemData });

  const drag = useCallback(() => {
    // dnd-kit handles drag initiation via listeners
    // This is a no-op but matches the mobile API
  }, []);

  const baseTransform = CSS.Transform.toString(
    transform && isDragging ? { ...transform, scaleX: 1, scaleY: 1 } : transform,
  );
  const scaleTransform = isDragging ? "scale(1.01)" : "";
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

  const info: DraggableRenderItemInfo<T> = {
    item,
    index,
    drag,
    isActive: activeId === id,
    dragHandleProps: useDragHandle
      ? {
          attributes: attributes as unknown as Record<string, unknown>,
          listeners: listeners as unknown as Record<string, unknown>,
          setActivatorNodeRef: setActivatorNodeRef as unknown as (node: unknown) => void,
        }
      : undefined,
  };

  const wrapperProps = useDragHandle
    ? { ref: setNodeRef }
    : { ref: setNodeRef, ...attributes, ...listeners };

  return (
    <div {...wrapperProps} style={style}>
      {renderItem(info)}
    </div>
  );
}

interface ExternalSortableItemProps<T> {
  ids: string[];
  containerId: string;
  item: T;
  index: number;
  renderItem: (info: DraggableRenderItemInfo<T>) => ReactElement;
  activeId: string | null;
  useDragHandle: boolean;
  disabled: boolean;
  itemData?: Record<string, unknown>;
}

const ignoreDrag = () => {};

function ExternalSortableItem<T>({
  ids,
  containerId,
  item,
  index,
  renderItem,
  activeId,
  useDragHandle,
  disabled,
  itemData,
}: ExternalSortableItemProps<T>) {
  const id = ids[index]!;
  // The outer scope owns ordering and the insertion preview. Keep keyboard
  // sensor metadata and share measurements for the rail across all items.
  const data = useMemo(
    () => ({ sortable: { containerId, index, items: ids }, ...itemData }),
    [containerId, ids, index, itemData],
  );
  const draggable = useDraggable({
    id,
    data,
    disabled,
    attributes: { roleDescription: "sortable" },
  });
  const droppable = useDroppable({
    id,
    data,
    disabled,
    resizeObserverConfig: { updateMeasurementsFor: ids },
  });
  const ref = useCombinedRefs(draggable.setNodeRef, droppable.setNodeRef);
  const { attributes, listeners, setActivatorNodeRef } = draggable;
  const dragHandleProps = useMemo<DraggableRenderItemInfo<T>["dragHandleProps"]>(
    () =>
      useDragHandle
        ? {
            attributes: attributes as unknown as Record<string, unknown>,
            listeners: listeners as unknown as Record<string, unknown>,
            setActivatorNodeRef: setActivatorNodeRef as unknown as (node: unknown) => void,
          }
        : undefined,
    [attributes, listeners, setActivatorNodeRef, useDragHandle],
  );
  return (
    <div
      ref={ref}
      {...(useDragHandle ? undefined : attributes)}
      {...(useDragHandle ? undefined : listeners)}
      style={draggable.isDragging ? EXTERNAL_DRAG_ACTIVE_STYLE : EXTERNAL_DRAG_IDLE_STYLE}
    >
      {renderItem({ item, index, drag: ignoreDrag, isActive: activeId === id, dragHandleProps })}
    </div>
  );
}

export function SortableInlineList<T>({
  data,
  keyExtractor,
  renderItem,
  onDragEnd,
  useDragHandle = false,
  disabled = false,
  activationDistance = 8,
  onDragBegin,
  externalDndContext = false,
  activeId: externalActiveId = null,
  getItemData,
}: {
  data: T[];
  keyExtractor: (item: T, index: number) => string;
  renderItem: (info: DraggableRenderItemInfo<T>) => ReactElement;
  onDragEnd?: (data: T[], movedKey: string) => void;
  useDragHandle?: boolean;
  disabled?: boolean;
  activationDistance?: number;
  onDragBegin?: () => void;
  externalDndContext?: boolean;
  activeId?: string | null;
  getItemData?: (item: T, index: number) => Record<string, unknown>;
}): ReactElement {
  const {
    activeId: internalActiveId,
    items: managedItems,
    handlers,
  } = useDragReorderState({
    data,
    keyExtractor,
    onDragEnd,
    onDragBegin,
    disabled,
  });
  const items = externalDndContext ? data : managedItems;
  const activeId = externalDndContext ? externalActiveId : internalActiveId;

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: activationDistance,
      },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const ids = useMemo(
    () => items.map((item, index) => keyExtractor(item, index)),
    [items, keyExtractor],
  );

  const containerId = useId();
  if (externalDndContext) {
    return (
      <>
        {items.map((item, index) => (
          <ExternalSortableItem
            key={ids[index]}
            ids={ids}
            containerId={containerId}
            item={item}
            index={index}
            renderItem={renderItem}
            activeId={activeId}
            useDragHandle={useDragHandle}
            disabled={disabled}
            itemData={getItemData?.(item, index)}
          />
        ))}
      </>
    );
  }

  const renderedItems = (
    <SortableContext items={ids} strategy={horizontalListSortingStrategy}>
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
            disabled={disabled}
            itemData={getItemData?.(item, index)}
          />
        );
      })}
    </SortableContext>
  );

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={DND_MODIFIERS}
      onDragStart={handlers.onDragStart}
      onDragCancel={handlers.onDragCancel}
      onDragEnd={handlers.onDragEnd}
    >
      {renderedItems}
    </DndContext>
  );
}

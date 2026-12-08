import { useCallback, useId, useMemo, type ReactElement } from "react";
import { useDraggable, useDroppable } from "@dnd-kit/core";
import { useCombinedRefs } from "@dnd-kit/utilities";
import type { DraggableRenderItemInfo } from "./draggable-list.types";
import type {
  SortableInlineItemStyle,
  SortableInlineListProps,
} from "./sortable-inline-list.types";

export type { SortableInlineItemStyle } from "./sortable-inline-list.types";

function SortableItem<T>({
  id,
  ids,
  containerId,
  item,
  index,
  renderItem,
  activeId,
  itemData,
  externalDndContext,
  itemStyle,
}: {
  id: string;
  ids: string[];
  containerId: string;
  item: T;
  index: number;
  renderItem: (info: DraggableRenderItemInfo<T>) => ReactElement;
  activeId: string | null;
  itemData?: Record<string, unknown>;
  externalDndContext: boolean;
  itemStyle?: SortableInlineItemStyle;
}): ReactElement {
  const data = useMemo(
    () => ({ sortable: { containerId, index, items: ids }, ...itemData }),
    [containerId, index, ids, itemData],
  );
  const draggable = useDraggable({
    id,
    data,
    disabled: !externalDndContext,
    attributes: { roleDescription: "sortable" },
  });
  const droppable = useDroppable({
    id,
    data,
    disabled: !externalDndContext,
    resizeObserverConfig: { updateMeasurementsFor: ids },
  });
  const { attributes, listeners, setActivatorNodeRef, isDragging } = draggable;
  const setNodeRef = useCombinedRefs(draggable.setNodeRef, droppable.setNodeRef);

  const drag = useCallback(() => {
    // dnd-kit handles drag initiation via listeners
    // This is a no-op but matches the mobile API
  }, []);

  // The drag scope draws the insertion marker and the moving chip, so the row stays put.
  const style = useMemo(
    () => ({
      display: "flex" as const,
      flexDirection: "row" as const,
      flexGrow: 0,
      ...itemStyle,
      opacity: isDragging ? 0.3 : 1,
      zIndex: isDragging ? 1000 : 1,
    }),
    [isDragging, itemStyle],
  );

  const info: DraggableRenderItemInfo<T> = {
    item,
    index,
    drag,
    isActive: activeId === id,
    dragHandleProps: {
      attributes: attributes as unknown as Record<string, unknown>,
      listeners: listeners as unknown as Record<string, unknown>,
      setActivatorNodeRef: setActivatorNodeRef as unknown as (node: unknown) => void,
    },
  };

  return (
    <div ref={setNodeRef} style={style}>
      {renderItem(info)}
    </div>
  );
}

export function SortableInlineList<T>({
  data,
  keyExtractor,
  renderItem,
  externalDndContext = false,
  activeId = null,
  getItemData,
  itemStyle,
}: SortableInlineListProps<T>) {
  const ids = useMemo(
    () => data.map((item, index) => keyExtractor(item, index)),
    [data, keyExtractor],
  );

  const containerId = useId();
  return data.map((item, index) => {
    const id = keyExtractor(item, index);
    return (
      <SortableItem
        key={id}
        id={id}
        ids={ids}
        containerId={containerId}
        item={item}
        index={index}
        renderItem={renderItem}
        activeId={activeId}
        itemData={getItemData?.(item, index)}
        externalDndContext={externalDndContext}
        itemStyle={itemStyle}
      />
    );
  });
}

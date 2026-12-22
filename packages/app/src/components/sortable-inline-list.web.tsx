import { useDragHandleProps } from "./use-drag-handle.web";
import { useCallback, useId, useLayoutEffect, useMemo, useRef, type ReactElement } from "react";
import { useDraggable, useDroppable } from "@dnd-kit/core";
import { useCombinedRefs } from "@dnd-kit/utilities";
import type { DraggableRenderItemInfo } from "./draggable-list.types";
import type {
  SortableInlineItemBounds,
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
  onItemLayout,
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
  onItemLayout?: (id: string, bounds: SortableInlineItemBounds) => void;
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

  const nodeRef = useCombinedRefs(draggable.setNodeRef, droppable.setNodeRef);
  const elementRef = useRef<HTMLDivElement | null>(null);
  const attachRef = useCallback(
    (node: HTMLDivElement | null) => {
      elementRef.current = node;
      nodeRef(node);
    },
    [nodeRef],
  );

  // Re-measure when `index` changes so equal-width reorders still report updated `x`.
  useLayoutEffect(() => {
    if (!onItemLayout) return;
    const node = elementRef.current;
    const parent = node?.parentElement;
    if (!node || !parent) return;
    const report = () => {
      const nodeRect = node.getBoundingClientRect();
      const parentRect = parent.getBoundingClientRect();
      onItemLayout(id, {
        x: nodeRect.left - (parentRect.left + parent.clientLeft) + parent.scrollLeft,
        width: nodeRect.width,
      });
    };
    report();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(report);
    observer.observe(node);
    return () => observer.disconnect();
  }, [id, index, onItemLayout]);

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
      opacity: draggable.isDragging ? 0.3 : 1,
      zIndex: draggable.isDragging ? 1000 : 1,
    }),
    [draggable.isDragging, itemStyle],
  );

  const info: DraggableRenderItemInfo<T> = {
    item,
    index,
    drag,
    isActive: activeId === id,
    dragHandleProps: useDragHandleProps(true, draggable),
  };

  return (
    <div ref={attachRef} style={style}>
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
  onItemLayout,
}: SortableInlineListProps<T>) {
  const ids = useMemo(
    () => data.map((item, index) => keyExtractor(item, index)),
    [data, keyExtractor],
  );

  const containerId = useId();
  return data.map((item, index) => {
    const id = ids[index]!;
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
        onItemLayout={onItemLayout}
      />
    );
  });
}

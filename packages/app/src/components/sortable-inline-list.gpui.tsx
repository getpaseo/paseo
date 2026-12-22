import { useMemo, type ReactElement } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { DraggableRenderItemInfo } from "./draggable-list.types";
import { useDragSource, useDropTarget } from "./gpui-tab-drag";

/**
 * With an external drag context, each item is dragged and dropped onto through the renderer's
 * in-app drag and drop. The context draws the insertion marker and the moving preview.
 */
export function SortableInlineList<T>({
  data,
  keyExtractor,
  renderItem,
  externalDndContext = false,
  activeId = null,
  getItemData,
}: {
  data: T[];
  keyExtractor: (item: T, index: number) => string;
  renderItem: (info: DraggableRenderItemInfo<T>) => ReactElement;
  onDragEnd?: (data: T[]) => void;
  useDragHandle?: boolean;
  disabled?: boolean;
  externalDndContext?: boolean;
  activeId?: string | null;
  getItemData?: (item: T, index: number) => Record<string, unknown>;
}): ReactElement {
  return (
    <>
      {data.map((item, index) => {
        const id = keyExtractor(item, index);
        return (
          <SortableInlineListItem
            key={id}
            item={item}
            index={index}
            renderItem={renderItem}
            isActive={activeId === id}
            getItemData={externalDndContext ? getItemData : undefined}
          />
        );
      })}
    </>
  );
}

function SortableInlineListItem<T>({
  item,
  index,
  renderItem,
  isActive,
  getItemData,
}: {
  item: T;
  index: number;
  renderItem: (info: DraggableRenderItemInfo<T>) => ReactElement;
  isActive: boolean;
  getItemData?: (item: T, index: number) => Record<string, unknown>;
}): ReactElement {
  const itemData = useMemo(() => getItemData?.(item, index), [getItemData, item, index]);
  const source = useDragSource(itemData);
  const target = useDropTarget(itemData);
  const info: DraggableRenderItemInfo<T> = {
    item,
    index,
    drag: () => {},
    isActive,
  };
  return (
    <View {...source} {...target} style={isActive ? styles.dragged : undefined}>
      {renderItem(info)}
    </View>
  );
}

const styles = StyleSheet.create(() => ({
  dragged: {
    opacity: 0.3,
  },
}));

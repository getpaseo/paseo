import { useCallback, useMemo, type ReactElement } from "react";
import { View, type LayoutChangeEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { DraggableRenderItemInfo } from "./draggable-list.types";
import { useDragSource, useDropTarget } from "./gpui-tab-drag";
import type {
  SortableInlineItemBounds,
  SortableInlineItemStyle,
  SortableInlineListProps,
} from "./sortable-inline-list.types";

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
  itemStyle,
  onItemLayout,
}: SortableInlineListProps<T>): ReactElement {
  return (
    <>
      {data.map((item, index) => {
        const id = keyExtractor(item, index);
        return (
          <SortableInlineListItem
            key={id}
            id={id}
            item={item}
            index={index}
            renderItem={renderItem}
            isActive={activeId === id}
            getItemData={externalDndContext ? getItemData : undefined}
            itemStyle={itemStyle}
            onItemLayout={onItemLayout}
          />
        );
      })}
    </>
  );
}

function SortableInlineListItem<T>({
  id,
  item,
  index,
  renderItem,
  isActive,
  getItemData,
  itemStyle,
  onItemLayout,
}: {
  id: string;
  item: T;
  index: number;
  renderItem: (info: DraggableRenderItemInfo<T>) => ReactElement;
  isActive: boolean;
  getItemData?: (item: T, index: number) => Record<string, unknown>;
  itemStyle?: SortableInlineItemStyle;
  onItemLayout?: (id: string, bounds: SortableInlineItemBounds) => void;
}): ReactElement {
  const itemData = useMemo(() => getItemData?.(item, index), [getItemData, item, index]);
  const source = useDragSource(itemData);
  const target = useDropTarget(itemData);
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { x, width } = event.nativeEvent.layout;
      onItemLayout?.(id, { x, width });
    },
    [id, onItemLayout],
  );
  const info: DraggableRenderItemInfo<T> = {
    item,
    index,
    drag: () => {},
    isActive,
  };
  const wrapperStyle = useMemo(
    () => [styles.item, itemStyle, isActive && styles.dragged],
    [itemStyle, isActive],
  );
  return (
    <View
      {...source}
      {...target}
      onLayout={onItemLayout ? handleLayout : undefined}
      style={wrapperStyle}
    >
      {renderItem(info)}
    </View>
  );
}

const styles = StyleSheet.create(() => ({
  item: {
    flexDirection: "row",
    flexGrow: 0,
  },
  dragged: {
    opacity: 0.3,
  },
}));

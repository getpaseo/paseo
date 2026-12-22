import { useMemo, type ReactElement } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { DraggableRenderItemInfo } from "./draggable-list.types";
import { useDragSource, useDropTarget } from "./gpui-tab-drag";
import type {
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
  disabled = false,
  externalDndContext = false,
  activeId = null,
  getItemData,
  itemStyle,
}: SortableInlineListProps<T>): ReactElement {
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
            getItemData={externalDndContext && !disabled ? getItemData : undefined}
            itemStyle={itemStyle}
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
  itemStyle,
}: {
  item: T;
  index: number;
  renderItem: (info: DraggableRenderItemInfo<T>) => ReactElement;
  isActive: boolean;
  getItemData?: (item: T, index: number) => Record<string, unknown>;
  itemStyle?: SortableInlineItemStyle;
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
  const wrapperStyle = useMemo(
    () => [styles.item, itemStyle, isActive && styles.dragged],
    [itemStyle, isActive],
  );
  return (
    <View {...source} {...target} style={wrapperStyle}>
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

import { useCallback, useMemo, type ReactElement } from "react";
import { View, type LayoutChangeEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { DraggableRenderItemInfo } from "./draggable-list.types";
import { useDragSource, useDropTarget } from "./gpui-tab-drag";
import { splitInlineItemSizing } from "./sortable-inline-item-sizing";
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
  const sizing = useMemo(() => splitInlineItemSizing(itemStyle ?? {}), [itemStyle]);
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { x, width } = event.nativeEvent.layout;
      onItemLayout?.(id, { x, width: width + sizing.box.minWidth });
    },
    [id, onItemLayout, sizing],
  );
  const info: DraggableRenderItemInfo<T> = {
    item,
    index,
    drag: () => {},
    isActive,
  };
  const slotStyle = useMemo(() => [styles.slot, sizing.slot], [sizing]);
  const boxStyle = useMemo(
    () => [styles.box, sizing.box, isActive && styles.dragged],
    [sizing, isActive],
  );
  return (
    <View onLayout={onItemLayout ? handleLayout : undefined} style={slotStyle}>
      <View {...source} {...target} style={boxStyle}>
        {renderItem(info)}
      </View>
    </View>
  );
}

const styles = StyleSheet.create(() => ({
  slot: {
    flexDirection: "row",
    flexGrow: 0,
  },
  box: {
    flexDirection: "row",
    flexShrink: 1,
  },
  dragged: {
    opacity: 0.3,
  },
}));

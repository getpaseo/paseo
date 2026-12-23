import { useCallback, useMemo, type ReactElement } from "react";
import { StyleSheet, View, type LayoutChangeEvent } from "react-native";
import type { DraggableRenderItemInfo } from "./draggable-list.types";
import { splitInlineItemSizing } from "./sortable-inline-item-sizing";
import type {
  SortableInlineItemBounds,
  SortableInlineItemStyle,
  SortableInlineListProps,
} from "./sortable-inline-list.types";

export type { SortableInlineItemStyle } from "./sortable-inline-list.types";

export function SortableInlineList<T>({
  data,
  keyExtractor,
  renderItem,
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
  itemStyle,
  onItemLayout,
}: {
  id: string;
  item: T;
  index: number;
  renderItem: (info: DraggableRenderItemInfo<T>) => ReactElement;
  itemStyle?: SortableInlineItemStyle;
  onItemLayout?: (id: string, bounds: SortableInlineItemBounds) => void;
}): ReactElement {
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
    isActive: false,
  };
  const slotStyle = useMemo(() => [styles.slot, sizing.slot], [sizing]);
  const boxStyle = useMemo(() => [styles.box, sizing.box], [sizing]);
  return (
    <View onLayout={onItemLayout ? handleLayout : undefined} style={slotStyle}>
      <View style={boxStyle}>{renderItem(info)}</View>
    </View>
  );
}

const styles = StyleSheet.create({
  slot: {
    flexDirection: "row",
    flexGrow: 0,
  },
  box: {
    flexDirection: "row",
    flexShrink: 1,
  },
});

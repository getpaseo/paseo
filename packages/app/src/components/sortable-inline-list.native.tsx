import { useMemo, type ReactElement } from "react";
import { StyleSheet, View } from "react-native";
import type { DraggableRenderItemInfo } from "./draggable-list.types";
import type {
  SortableInlineItemStyle,
  SortableInlineListProps,
} from "./sortable-inline-list.types";

export type { SortableInlineItemStyle } from "./sortable-inline-list.types";

export function SortableInlineList<T>({
  data,
  keyExtractor,
  renderItem,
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
  itemStyle,
}: {
  item: T;
  index: number;
  renderItem: (info: DraggableRenderItemInfo<T>) => ReactElement;
  itemStyle?: SortableInlineItemStyle;
}): ReactElement {
  const info: DraggableRenderItemInfo<T> = {
    item,
    index,
    drag: () => {},
    isActive: false,
  };
  const wrapperStyle = useMemo(
    () => (itemStyle ? [styles.item, itemStyle] : styles.item),
    [itemStyle],
  );
  return <View style={wrapperStyle}>{renderItem(info)}</View>;
}

const styles = StyleSheet.create({
  item: {
    flexDirection: "row",
    flexGrow: 0,
  },
});

import { useCallback, type MutableRefObject, type ReactElement } from "react";
import type { ViewStyle } from "react-native";
import type { GestureType } from "react-native-gesture-handler";
import { DraggableList, type DraggableRenderItemInfo } from "@/components/draggable-list";
import { isNative as platformIsNative } from "@/constants/platform";

export interface SidebarDragSequenceProps<T> {
  items: readonly T[];
  keyExtractor: (item: T) => string;
  renderItem: (info: DraggableRenderItemInfo<T>) => ReactElement;
  onReorderKeys: (reorderedVisibleKeys: string[], movedKey: string) => void;
  testID?: string;
  containerStyle?: ViewStyle;
  extraData?: unknown;
  parentGestureRef?: MutableRefObject<GestureType | undefined>;
  dragGestureHostActive?: boolean;
}

/**
 * The single drag adapter for every reorderable sidebar sequence (pinned rows, manual project
 * workspace rows, and whole project sections). Preserves native `NestableScrollContainer`
 * coordination, simultaneous parent gesture ref, and web dnd-kit drag handles.
 */
export function SidebarDragSequence<T>({
  items,
  keyExtractor,
  renderItem,
  onReorderKeys,
  testID,
  containerStyle,
  extraData,
  parentGestureRef,
  dragGestureHostActive,
}: SidebarDragSequenceProps<T>) {
  const handleDragEnd = useCallback(
    (reorderedItems: T[], movedKey: string) => {
      onReorderKeys(reorderedItems.map(keyExtractor), movedKey);
    },
    [keyExtractor, onReorderKeys],
  );

  return (
    <DraggableList
      testID={testID}
      data={items as T[]}
      keyExtractor={keyExtractor}
      renderItem={renderItem}
      onDragEnd={handleDragEnd}
      extraData={extraData}
      scrollEnabled={false}
      useDragHandle
      nestable={platformIsNative}
      simultaneousGestureRef={parentGestureRef}
      gestureHostPresented={dragGestureHostActive}
      containerStyle={containerStyle}
    />
  );
}

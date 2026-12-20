import { useCallback, useRef, type MutableRefObject, type ReactElement } from "react";
import type { ViewStyle } from "react-native";
import type { GestureType } from "react-native-gesture-handler";
import { DraggableList, type DraggableRenderItemInfo } from "@/components/draggable-list";
import { isNative as platformIsNative } from "@/constants/platform";

export interface SidebarDragSequenceProps<T> {
  items: readonly T[];
  keyExtractor: (item: T) => string;
  renderItem: (info: DraggableRenderItemInfo<T>) => ReactElement;
  /**
   * The dropped visible keys, the key the user moved, and the visible keys as they stood when the
   * drag began. The pre-gesture order is what a shared order record has to reproduce: a row the
   * store never persisted still had a slot on screen.
   */
  onReorderKeys: (
    reorderedVisibleKeys: string[],
    movedKey: string,
    beforeVisibleKeys: string[],
  ) => void;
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
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const beforeKeysRef = useRef<string[]>([]);

  const handleDragBegin = useCallback(() => {
    beforeKeysRef.current = itemsRef.current.map(keyExtractor);
  }, [keyExtractor]);

  const handleDragEnd = useCallback(
    (reorderedItems: T[], movedKey: string) => {
      const beforeVisibleKeys = beforeKeysRef.current.length
        ? beforeKeysRef.current
        : itemsRef.current.map(keyExtractor);
      onReorderKeys(reorderedItems.map(keyExtractor), movedKey, beforeVisibleKeys);
    },
    [keyExtractor, onReorderKeys],
  );

  return (
    <DraggableList
      testID={testID}
      data={items as T[]}
      keyExtractor={keyExtractor}
      renderItem={renderItem}
      onDragBegin={handleDragBegin}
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

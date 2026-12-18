import {
  useCallback,
  useContext,
  useSyncExternalStore,
  type MutableRefObject,
  type ReactElement,
} from "react";
import type { ViewStyle } from "react-native";
import type { GestureType } from "react-native-gesture-handler";
import { DraggableList, type DraggableRenderItemInfo } from "@/components/draggable-list";
import { SidebarRowRevealContext } from "@/components/sidebar/sidebar-list-scroll";
import { isNative as platformIsNative } from "@/constants/platform";

const noopSubscribe = () => () => {};

export interface SidebarDragSequenceProps<T> {
  kind: "project" | "workspace";
  items: readonly T[];
  keyExtractor: (item: T) => string;
  renderItem: (info: DraggableRenderItemInfo<T>) => ReactElement;
  onReorderKeys: (reorderedVisibleKeys: string[]) => void;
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
  kind,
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
  const revealStore = useContext(SidebarRowRevealContext);
  const readRevealKey = useCallback(() => {
    const request = revealStore?.getState().request;
    if (!request || !platformIsNative) return null;
    if (kind === "project") return request.projectKey ?? null;
    return request.key.startsWith("workspace:") ? request.key.slice("workspace:".length) : null;
  }, [kind, revealStore]);
  const revealKey = useSyncExternalStore(
    platformIsNative && revealStore ? revealStore.subscribe : noopSubscribe,
    readRevealKey,
    readRevealKey,
  );
  const revealIndex =
    revealKey === null ? -1 : items.findIndex((item) => keyExtractor(item) === revealKey);
  const handleDragEnd = useCallback(
    (reorderedItems: T[]) => {
      onReorderKeys(reorderedItems.map(keyExtractor));
    },
    [keyExtractor, onReorderKeys],
  );

  return (
    <DraggableList
      testID={testID}
      data={items as T[]}
      keyExtractor={keyExtractor}
      retainedIndex={revealIndex >= 0 ? revealIndex : undefined}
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

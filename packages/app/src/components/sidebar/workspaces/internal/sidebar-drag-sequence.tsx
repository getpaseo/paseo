import { useCallback, type MutableRefObject, type ReactElement } from "react";
import type { ViewStyle } from "react-native";
import type { GestureType } from "react-native-gesture-handler";
import { SidebarSurfaceProvider, useSidebarSurface } from "@/components/sidebar-surface";
import { isNative as platformIsNative } from "@/constants/platform";
import { SortableList, type SortableListRenderItemInfo } from "@/dnd";
import { useSidebarModelPortalBridge } from "./model-provider";
import {
  SidebarWorkspaceSwitchProvider,
  useSidebarWorkspaceSwitch,
} from "./sidebar-workspace-switch-context";

export interface SidebarDragSequenceProps<T> {
  items: readonly T[];
  keyExtractor: (item: T) => string;
  renderItem: (info: SortableListRenderItemInfo<T>) => ReactElement;
  onReorderKeys: (reorderedVisibleKeys: string[]) => void;
  disabled?: boolean;
  testID?: string;
  containerStyle?: ViewStyle;
  parentGestureRef?: MutableRefObject<GestureType | undefined>;
}

/**
 * The single drag adapter for every reorderable sidebar sequence (pinned rows, manual project
 * workspace rows, and whole project sections). Coordinates with `SidebarListScroll`'s outer
 * `ScrollScope` and `withContentDrag`, preserves simultaneous drawer close-swipe arbitration,
 * reattaches native handlers across retained host transitions, and bridges sidebar contexts into
 * the root `<DragOverlayHost>` preview.
 */
export function SidebarDragSequence<T>({
  items,
  keyExtractor,
  renderItem,
  onReorderKeys,
  disabled = false,
  testID,
  containerStyle,
  parentGestureRef,
}: SidebarDragSequenceProps<T>) {
  const bridgeModel = useSidebarModelPortalBridge();
  const sidebarSurface = useSidebarSurface();
  const switchCommand = useSidebarWorkspaceSwitch();

  const handleReorder = useCallback(
    (reorderedItems: T[]) => {
      onReorderKeys(reorderedItems.map(keyExtractor));
    },
    [keyExtractor, onReorderKeys],
  );

  const renderItemWithPreviewBridge = useCallback(
    (info: SortableListRenderItemInfo<T>): ReactElement => {
      const element = renderItem(info);
      if (!info.isDragging) return element;
      return (
        <>
          {bridgeModel(
            <SidebarSurfaceProvider surface={sidebarSurface}>
              <SidebarWorkspaceSwitchProvider value={switchCommand}>
                {element}
              </SidebarWorkspaceSwitchProvider>
            </SidebarSurfaceProvider>,
          )}
        </>
      );
    },
    [bridgeModel, renderItem, sidebarSurface, switchCommand],
  );

  return (
    <SortableList
      testID={testID}
      data={items}
      keyExtractor={keyExtractor}
      renderItem={renderItemWithPreviewBridge}
      onReorder={handleReorder}
      handleOnly
      disabled={disabled}
      simultaneousGestureRef={parentGestureRef}
      retainedGestureHost
      virtualized={platformIsNative}
      style={containerStyle}
    />
  );
}

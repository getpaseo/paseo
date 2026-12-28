import {
  useCallback,
  useContext,
  useSyncExternalStore,
  useLayoutEffect,
  useRef,
  type MutableRefObject,
  type ReactElement,
  type RefObject,
} from "react";
import type { ViewStyle } from "react-native";
import type { GestureType } from "react-native-gesture-handler";
import { SidebarSurfaceProvider, useSidebarSurface } from "@/components/sidebar-surface";
import { SidebarRowRevealContext } from "@/components/sidebar/sidebar-list-scroll";
import { isNative as platformIsNative } from "@/constants/platform";
import { usesTouchLongPressHold } from "@/constants/touch-timing";
import { SortableList, type SortableListRenderItemInfo } from "@/dnd";
import { useSidebarModelPortalBridge } from "./model-provider";
import {
  SidebarWorkspaceSwitchProvider,
  useSidebarWorkspaceSwitch,
} from "./sidebar-workspace-switch-context";

export interface SidebarDragPressGuard {
  didDragRef: RefObject<boolean>;
  onPressIn: () => void;
  consumeDidDrag: () => boolean;
}

/**
 * Single press-suppression policy for draggable sidebar rows and headers: suppresses a trailing
 * `onPress` after a committed touch long-press drag lifts and releases in place.
 */
export function useSidebarDragPressGuard(isDragging: boolean): SidebarDragPressGuard {
  const didDragRef = useRef(false);
  useLayoutEffect(() => {
    if (usesTouchLongPressHold && isDragging) {
      didDragRef.current = true;
    }
  }, [isDragging]);

  const onPressIn = useCallback(() => {
    didDragRef.current = false;
  }, []);

  const consumeDidDrag = useCallback(() => {
    if (!didDragRef.current) return false;
    didDragRef.current = false;
    return true;
  }, []);

  return { didDragRef, onPressIn, consumeDidDrag };
}

const noopSubscribe = () => () => {};

export interface SidebarDragSequenceProps<T> {
  kind: "project" | "workspace";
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
  kind,
  items,
  keyExtractor,
  renderItem,
  onReorderKeys,
  disabled = false,
  testID,
  containerStyle,
  parentGestureRef,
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
      retainedIndex={revealIndex >= 0 ? revealIndex : undefined}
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

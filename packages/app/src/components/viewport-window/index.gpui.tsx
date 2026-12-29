import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent } from "react-native";
import { useRetainedPanelActive } from "@/components/retained-panel";
import {
  createGpuiViewportWindowModel,
  type NativeScrollContainerNode,
} from "./internal/viewport-window-gpui-model";
import {
  useViewportWindowHold,
  ViewportWindowCell,
  ViewportWindowProvider,
} from "./internal/viewport-window-react";
import type {
  ViewportWindowBinding,
  ViewportWindowProps,
  ViewportWindowScrollProps,
} from "./types";

export const usesViewportWindow = true;

/**
 * Windows the `ViewportWindowCell`s under one GPUI scroll container: only those near its viewport
 * mount their contents, and none do while the enclosing panel is hidden. Wrap the scroll view, not
 * its content, and spread the provided `scrollProps` onto it.
 */
export function ViewportWindow<T extends ViewportWindowScrollProps = ViewportWindowScrollProps>({
  scrollRef,
  scrollProps,
  children,
}: ViewportWindowProps<T>): ReactNode {
  const [model] = useState(() => createGpuiViewportWindowModel());
  const active = useRetainedPanelActive();
  const didMountRef = useRef(false);

  useLayoutEffect(() => {
    model.setActive(active);
  }, [active, model]);

  useLayoutEffect(() => {
    const node = scrollRef.current as NativeScrollContainerNode | null;
    if (!node) return undefined;
    return model.attachViewport(node);
  }, [model, scrollRef]);

  // Catch children reorders or leading changes committed by the parent even when an offscreen
  // cell's own dimensions do not change. `updateCells()` only updates individual cells, never
  // `ViewportWindow`, so this does not loop.
  useLayoutEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    model.notifyContentLayout();
  });

  const onScroll = scrollProps?.onScroll;
  const onLayout = scrollProps?.onLayout;
  const onContentSizeChange = scrollProps?.onContentSizeChange;
  const scrollEventThrottle = scrollProps?.scrollEventThrottle;

  const binding = useMemo<ViewportWindowBinding<T>>(
    () => ({
      scrollProps: {
        ...scrollProps,
        scrollEventThrottle: scrollEventThrottle ?? 16,
        onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
          const { contentOffset, layoutMeasurement } = event.nativeEvent;
          model.onScroll(contentOffset.y, layoutMeasurement.height);
          onScroll?.(event);
        },
        onLayout: (event: LayoutChangeEvent) => {
          model.onViewportLayout(event.nativeEvent.layout.height);
          onLayout?.(event);
        },
        onContentSizeChange: (width: number, height: number) => {
          model.onContentSizeChange(height);
          onContentSizeChange?.(width, height);
        },
      } as T,
      onContentLayout: model.notifyContentLayout,
    }),
    [model, onContentSizeChange, onLayout, onScroll, scrollEventThrottle, scrollProps],
  );

  return (
    <ViewportWindowProvider registry={model} tracksCellEvents>
      {children(binding)}
    </ViewportWindowProvider>
  );
}

export { ViewportWindowCell, useViewportWindowHold };

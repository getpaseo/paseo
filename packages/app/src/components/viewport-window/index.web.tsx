import { useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { createViewportWindowModel } from "./internal/viewport-window-model";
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

const EMPTY_SCROLL_PROPS: ViewportWindowScrollProps = {};

/**
 * Windows the `ViewportWindowCell`s under one scroll container: only those near its viewport
 * mount their contents, and none do while the container is hidden. Wrap the scroll view, not its
 * content.
 */
export function ViewportWindow<T extends ViewportWindowScrollProps = ViewportWindowScrollProps>({
  scrollRef,
  scrollProps,
  children,
}: ViewportWindowProps<T>): ReactNode {
  const [model] = useState(createViewportWindowModel);
  useLayoutEffect(() => {
    // React Native Web's scroll view ref is the scrolling element.
    if (!(scrollRef.current instanceof HTMLElement)) return undefined;
    return model.attachViewport(scrollRef.current);
  }, [model, scrollRef]);
  const binding = useMemo<ViewportWindowBinding<T>>(
    () => ({
      scrollProps: (scrollProps ?? EMPTY_SCROLL_PROPS) as T,
      onContentLayout: model.notifyContentLayout,
    }),
    [model, scrollProps],
  );
  return (
    <ViewportWindowProvider registry={model} tracksCellEvents={false}>
      {children(binding)}
    </ViewportWindowProvider>
  );
}

export { ViewportWindowCell, useViewportWindowHold };

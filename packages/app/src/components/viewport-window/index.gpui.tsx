import {
  createContext,
  use,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ViewProps,
} from "react-native";
import { useRetainedPanelActive } from "@/components/retained-panel";
import {
  createNativeViewportWindowModel,
  INITIAL_CELL,
  type MeasurableNode,
  type NativeScrollContainerNode,
  type NativeViewportWindowModel,
  type NativeWindowCell,
} from "./internal/native-viewport-window-model";
import type {
  ViewportWindowCellProps,
  ViewportWindowProps,
  ViewportWindowScrollProps,
} from "./types";

export const usesViewportWindow = true;

const WindowContext = createContext<NativeViewportWindowModel | null>(null);
const CellContext = createContext<NativeWindowCell | null>(null);

/**
 * Windows the `ViewportWindowCell`s under one GPUI scroll container: only those near its viewport
 * mount their contents, and none do while the enclosing panel is hidden. Wrap the scroll view, not
 * its content.
 */
export function ViewportWindow({ scrollRef, children }: ViewportWindowProps): ReactNode {
  const [model] = useState(() => createNativeViewportWindowModel());
  const active = useRetainedPanelActive();

  useLayoutEffect(() => {
    model.setActive(active);
  }, [active, model]);

  useLayoutEffect(() => {
    const node = scrollRef.current as NativeScrollContainerNode | null;
    if (!node) return undefined;
    return model.attachViewport(node);
  }, [model, scrollRef]);

  return <WindowContext value={model}>{children}</WindowContext>;
}

/**
 * One item of a `ViewportWindow`, standing as empty space of the same height while its contents
 * are unmounted. Contents held by `useViewportWindowHold` or holding keyboard focus stay mounted.
 * Cells nest. Outside a window (such as in a drag preview), contents stay mounted.
 */
export function ViewportWindowCell({
  estimatedHeight,
  children,
}: ViewportWindowCellProps): ReactNode {
  const model = use(WindowContext);
  if (!model) return children;
  return (
    <WindowedCell model={model} estimatedHeight={estimatedHeight}>
      {children}
    </WindowedCell>
  );
}

function WindowedCell({
  model,
  estimatedHeight,
  children,
}: ViewportWindowCellProps & { model: NativeViewportWindowModel }) {
  const parent = use(CellContext);
  const [{ mounted, measured }, setSnapshot] = useState(INITIAL_CELL);
  const [cell] = useState(() => model.createCell({ parent, publish: setSnapshot }));
  const ref = useRef<View>(null);

  useLayoutEffect(() => cell.setEstimate(estimatedHeight), [cell, estimatedHeight]);
  useLayoutEffect(() => {
    const node = ref.current as unknown as MeasurableNode | null;
    if (!node) return undefined;
    return cell.attach(node);
  }, [cell]);

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      cell.onLayout(event.nativeEvent.layout.height);
    },
    [cell],
  );

  const focusProps = useMemo(
    () =>
      ({
        onFocus: () => cell.setFocused(true),
        onBlur: () => cell.setFocused(false),
      }) as ViewProps,
    [cell],
  );

  const height = measured ? measured.height + estimatedHeight - measured.estimate : estimatedHeight;
  const spaceStyle = useMemo(() => ({ height: Math.max(0, height) }), [height]);

  return (
    <View
      ref={ref}
      collapsable={false}
      onLayout={handleLayout}
      {...focusProps}
      style={mounted ? undefined : spaceStyle}
    >
      {mounted ? <CellContext value={cell}>{children}</CellContext> : null}
    </View>
  );
}

/** Keeps the cell around the caller mounted while `held`, wherever the list scrolls. */
export function useViewportWindowHold(held: boolean): void {
  const cell = use(CellContext);
  useLayoutEffect(() => (held ? cell?.hold() : undefined), [cell, held]);
}

/** Composes scroll, layout, and content-size callbacks so `ViewportWindow` tracks Fabric scroll. */
export function useViewportWindowScrollProps<T extends ViewportWindowScrollProps>(
  scrollProps: T,
): T {
  const model = use(WindowContext);
  const { onScroll, onLayout, onContentSizeChange, scrollEventThrottle } = scrollProps;

  return useMemo(() => {
    if (!model) return scrollProps;
    return {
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
    };
  }, [model, onContentSizeChange, onLayout, onScroll, scrollEventThrottle, scrollProps]);
}

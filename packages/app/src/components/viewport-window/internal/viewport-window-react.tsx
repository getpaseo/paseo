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
import { View, type LayoutChangeEvent, type ViewProps } from "react-native";
import type { ViewportWindowCellProps } from "../types";
import {
  INITIAL_CELL,
  resolvePlaceholderHeight,
  type ViewportWindowCellEvents,
  type ViewportWindowCellRegistry,
  type WindowCell,
} from "./viewport-window-core";

interface ViewportWindowContextValue {
  registry: ViewportWindowCellRegistry<unknown>;
  cellEvents?: ViewportWindowCellEvents<unknown>;
}

const WindowContext = createContext<ViewportWindowContextValue | null>(null);
const CellContext = createContext<WindowCell<unknown> | null>(null);

export function ViewportWindowProvider<Node>({
  registry,
  cellEvents,
  children,
}: {
  registry: ViewportWindowCellRegistry<Node>;
  /**
   * Provided by hosts that track cell layout and focus via React Native `View` callbacks instead
   * of DOM observers. Focus and blur are paired so a host always owns settlement policy in full.
   */
  cellEvents?: ViewportWindowCellEvents<Node>;
  children: ReactNode;
}): ReactNode {
  const value = useMemo<ViewportWindowContextValue>(
    () => ({
      registry: registry as ViewportWindowCellRegistry<unknown>,
      cellEvents: cellEvents as ViewportWindowCellEvents<unknown> | undefined,
    }),
    [cellEvents, registry],
  );
  return <WindowContext value={value}>{children}</WindowContext>;
}

/**
 * One item of a `ViewportWindow`, which stands as empty space of the same height while its
 * contents are unmounted. Contents lose their state then; anything that must outlive a scroll
 * says so with `useViewportWindowHold`. Focused contents stay mounted. Cells nest. Outside a
 * window, such as in a drag preview, contents are always mounted.
 */
export function ViewportWindowCell({
  estimatedHeight,
  children,
}: ViewportWindowCellProps): ReactNode {
  const context = use(WindowContext);
  if (!context) return children;
  return (
    <WindowedCell
      registry={context.registry}
      cellEvents={context.cellEvents}
      estimatedHeight={estimatedHeight}
    >
      {children}
    </WindowedCell>
  );
}

function WindowedCell({
  registry,
  cellEvents,
  estimatedHeight,
  children,
}: ViewportWindowCellProps & ViewportWindowContextValue) {
  const parent = use(CellContext);
  const [{ mounted, measured }, setSnapshot] = useState(INITIAL_CELL);
  const [cell] = useState(() => registry.createCell({ parent, publish: setSnapshot }));
  const ref = useRef<View>(null);

  useLayoutEffect(() => cell.setEstimate(estimatedHeight), [cell, estimatedHeight]);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    return cell.attach(node);
  }, [cell]);

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      cell.recordLayoutHeight(event.nativeEvent.layout.height);
    },
    [cell],
  );

  const focusProps = useMemo(() => {
    if (!cellEvents) return undefined;
    return {
      onFocus: () => cellEvents.onFocus(cell),
      onBlur: () => cellEvents.onBlur(cell),
    } as ViewProps;
  }, [cell, cellEvents]);

  const height = resolvePlaceholderHeight(measured, estimatedHeight);
  const spaceStyle = useMemo(() => ({ height }), [height]);

  return (
    <View
      ref={ref}
      collapsable={cellEvents ? false : undefined}
      onLayout={cellEvents ? handleLayout : undefined}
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

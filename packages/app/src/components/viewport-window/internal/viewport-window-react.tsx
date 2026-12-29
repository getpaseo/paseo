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
  type ViewportWindowCellRegistry,
  type WindowCell,
} from "./viewport-window-core";

interface ViewportWindowContextValue {
  registry: ViewportWindowCellRegistry<unknown>;
  tracksCellEvents: boolean;
}

const WindowContext = createContext<ViewportWindowContextValue | null>(null);
const CellContext = createContext<WindowCell<unknown> | null>(null);

export function ViewportWindowProvider<Node>({
  registry,
  tracksCellEvents,
  children,
}: {
  registry: ViewportWindowCellRegistry<Node>;
  tracksCellEvents: boolean;
  children: ReactNode;
}): ReactNode {
  const value = useMemo<ViewportWindowContextValue>(
    () => ({
      registry: registry as ViewportWindowCellRegistry<unknown>,
      tracksCellEvents,
    }),
    [registry, tracksCellEvents],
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
      tracksCellEvents={context.tracksCellEvents}
      estimatedHeight={estimatedHeight}
    >
      {children}
    </WindowedCell>
  );
}

function WindowedCell({
  registry,
  tracksCellEvents,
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
    if (!tracksCellEvents) return undefined;
    return {
      onFocus: () => {
        if (registry.onCellFocus) {
          registry.onCellFocus(cell);
        } else {
          cell.setFocused(true);
        }
      },
      onBlur: () => {
        if (registry.onCellBlur) {
          registry.onCellBlur(cell);
        } else {
          cell.setFocused(false);
        }
      },
    } as ViewProps;
  }, [cell, registry, tracksCellEvents]);

  const height = resolvePlaceholderHeight(measured, estimatedHeight);
  const spaceStyle = useMemo(() => ({ height }), [height]);

  return (
    <View
      ref={ref}
      collapsable={tracksCellEvents ? false : undefined}
      onLayout={tracksCellEvents ? handleLayout : undefined}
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

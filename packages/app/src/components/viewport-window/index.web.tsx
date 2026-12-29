import {
  createContext,
  use,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { View } from "react-native";
import {
  createViewportWindowModel,
  INITIAL_CELL,
  type ViewportWindowModel,
  type WindowCell,
} from "./internal/viewport-window-model";
import type { ViewportWindowCellProps, ViewportWindowProps } from "./types";

const WindowContext = createContext<ViewportWindowModel | null>(null);
const CellContext = createContext<WindowCell | null>(null);

/**
 * Windows the `ViewportWindowCell`s under one scroll container: only those near its viewport
 * mount their contents, and none do while the container is hidden. Wrap the scroll view, not its
 * content.
 */
export function ViewportWindow({ scrollRef, children }: ViewportWindowProps): ReactNode {
  const [model] = useState(createViewportWindowModel);
  useLayoutEffect(() => {
    // React Native Web's scroll view ref is the scrolling element.
    if (!(scrollRef.current instanceof HTMLElement)) return undefined;
    return model.attachViewport(scrollRef.current);
  }, [model, scrollRef]);
  return <WindowContext value={model}>{children}</WindowContext>;
}

/**
 * One item of a `ViewportWindow`, which stands as empty space of the same height while its
 * contents are unmounted. Contents lose their state then; anything that must outlive a scroll
 * says so with `useViewportWindowHold`. Focused contents stay mounted. Cells nest. Outside a
 * window, such as in a drag preview, contents are always mounted.
 */
export function ViewportWindowCell({
  estimatedHeight,
  retained,
  children,
}: ViewportWindowCellProps): ReactNode {
  const model = use(WindowContext);
  if (!model) return children;
  return (
    <WindowedCell model={model} estimatedHeight={estimatedHeight} retained={retained}>
      {children}
    </WindowedCell>
  );
}

function WindowedCell({
  model,
  estimatedHeight,
  retained,
  children,
}: ViewportWindowCellProps & { model: ViewportWindowModel }) {
  const parent = use(CellContext);
  const [{ mounted, measured }, setSnapshot] = useState(INITIAL_CELL);
  const [cell] = useState(() => model.createCell({ parent, publish: setSnapshot }));
  const ref = useRef<View>(null);

  useLayoutEffect(() => cell.setEstimate(estimatedHeight), [cell, estimatedHeight]);
  useLayoutEffect(() => cell.attach(ref.current as unknown as HTMLElement), [cell]);

  useLayoutEffect(() => (retained ? cell.hold() : undefined), [cell, retained]);

  const height = measured ? measured.height + estimatedHeight - measured.estimate : estimatedHeight;
  const spaceStyle = useMemo(() => ({ height: Math.max(0, height) }), [height]);

  return (
    <View ref={ref} style={mounted ? undefined : spaceStyle}>
      {mounted ? <CellContext value={cell}>{children}</CellContext> : null}
    </View>
  );
}

/** Keeps the cell around the caller mounted while `held`, wherever the list scrolls. */
export function useViewportWindowHold(held: boolean): void {
  const cell = use(CellContext);
  useLayoutEffect(() => (held ? cell?.hold() : undefined), [cell, held]);
}

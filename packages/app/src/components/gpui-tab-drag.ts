import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ComponentType,
  type ReactNode,
} from "react";
import type { View } from "react-native";
import type { WorkspaceTabDropRects } from "./workspace-tab-drag-session";

/** The drag preview of `@react-native-gpui/core/desktop`, which only GPUI installs. */
export const { DragPreview } = require("@react-native-gpui/core/desktop") as {
  DragPreview: ComponentType<{ render: () => ReactNode; offset: { x: number; y: number } }>;
};

/** What drag sources and drop targets report, for whatever owns the drag to act on. */
export interface GpuiDragHandlers {
  start(data: object): void;
  hover(over: object | undefined, rects: WorkspaceTabDropRects | null): void;
  release(over: object, rects: WorkspaceTabDropRects): void;
  cancel(): void;
}

export const GpuiDragHandlersContext = createContext<GpuiDragHandlers | null>(null);

interface GpuiDragEvent {
  nativeEvent: { pageX: number; pageY: number };
}

/** Props that let a view be dragged, carrying `data`. */
export function useDragSource(data: object | undefined) {
  const handlers = useContext(GpuiDragHandlersContext);
  const dragging = useRef(false);

  const onDragStart = useCallback(() => {
    if (!data) return;
    dragging.current = true;
    handlers?.start(data);
  }, [data, handlers]);
  // The renderer queues this behind the drop, so a released tab has already landed.
  const onDragEnd = useCallback(() => {
    dragging.current = false;
    handlers?.cancel();
  }, [handlers]);
  // A view removed mid-drag gets no drag end.
  useEffect(
    () => () => {
      if (dragging.current) handlers?.cancel();
    },
    [handlers],
  );

  return useMemo(
    () => ({ draggable: data !== undefined, onDragStart, onDragEnd }),
    [data, onDragStart, onDragEnd],
  );
}

/** Props that let a view take drags, naming itself with `data`. */
export function useDropTarget(data: object | undefined) {
  const handlers = useContext(GpuiDragHandlersContext);
  const ref = useRef<View | null>(null);

  // A drag event's `x` and `y` are relative to whichever child is under the pointer, so the
  // target measures itself and compares it with the pointer's window position.
  const measure = useCallback(
    (event: GpuiDragEvent, then: (rects: WorkspaceTabDropRects) => void) => {
      const { pageX, pageY } = event.nativeEvent;
      ref.current?.measureInWindow((left, top, width, height) => {
        then({
          activeRect: { left: pageX, top: pageY, width: 0, height: 0 },
          overRect: { left, top, width, height },
        });
      });
    },
    [],
  );

  const onDragOver = useCallback(
    (event: GpuiDragEvent) => {
      if (data) measure(event, (rects) => handlers?.hover(data, rects));
    },
    [data, handlers, measure],
  );
  const onDrop = useCallback(
    (event: GpuiDragEvent) => {
      if (data) measure(event, (rects) => handlers?.release(data, rects));
    },
    [data, handlers, measure],
  );
  const onDragLeave = useCallback(() => handlers?.hover(undefined, null), [handlers]);

  return useMemo(
    () => ({
      ref,
      droppable: data !== undefined,
      collapsable: false,
      onDragOver,
      onDragLeave,
      onDrop,
    }),
    [data, onDragOver, onDragLeave, onDrop],
  );
}

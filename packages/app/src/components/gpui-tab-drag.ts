import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  type ComponentType,
  type ReactNode,
} from "react";
import type { View } from "react-native";
import type { WorkspaceTabDragSession, WorkspaceTabDropRects } from "./workspace-tab-drag-session";

/** The in-app drag API of `@react-native-gpui/core/desktop`, which only GPUI installs. */
interface GpuiDesktopDrag {
  DragDrop: {
    setPayload(value: unknown): void;
    getState(): { active: boolean; payload: unknown };
    subscribe(listener: () => void): () => void;
  };
  DragPreview: ComponentType<{ render: () => ReactNode; offset: { x: number; y: number } }>;
}

export const { DragDrop, DragPreview } =
  require("@react-native-gpui/core/desktop") as GpuiDesktopDrag;

/** Where drop targets report to. */
export const GpuiDragSessionContext = createContext<WorkspaceTabDragSession | null>(null);

interface GpuiDragEvent {
  nativeEvent: { pageX: number; pageY: number };
}

/** Props that let a view be dragged, carrying `data`. */
export function useDragSource(data: object | undefined) {
  const onDragStart = useCallback(() => DragDrop.setPayload(data), [data]);
  return useMemo(() => ({ draggable: data !== undefined, onDragStart }), [data, onDragStart]);
}

/** Props that let a view take drags, naming itself with `data`. */
export function useDropTarget(data: object | undefined) {
  const session = useContext(GpuiDragSessionContext);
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
      if (data) measure(event, (rects) => session?.hover(data, rects));
    },
    [data, session, measure],
  );
  const onDrop = useCallback(
    (event: GpuiDragEvent) => {
      if (data) measure(event, (rects) => session?.release(data, rects));
    },
    [data, session, measure],
  );
  const onDragLeave = useCallback(() => session?.hover(undefined, null), [session]);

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

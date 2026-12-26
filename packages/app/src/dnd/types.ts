import type { ReactElement, ReactNode, RefObject } from "react";
import type {
  LayoutChangeEvent,
  NativeScrollEvent,
  NativeSyntheticEvent,
  StyleProp,
  ViewStyle,
} from "react-native";
import type { GestureType } from "react-native-gesture-handler";
import type { WorkspaceFileSelection } from "@/attachments/types";

export interface DragPayloadMap {
  "workspace-file": {
    serverId: string;
    workspaceId: string;
    path: string;
    selection: WorkspaceFileSelection;
  };
  "workspace-tab": { paneId: string; tabId: string };
  "sortable-item": { groupId: string; itemId: string; index: number };
}

export type DragPayload = {
  [K in keyof DragPayloadMap]: { kind: K } & DragPayloadMap[K];
}[keyof DragPayloadMap];

export interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface DragPointer {
  x: number;
  y: number;
  dx: number;
  dy: number;
}
export interface DropContext<P extends DragPayload = DragPayload> {
  payload: P;
  pointer: DragPointer;
  targetRect: WindowRect;
  localPoint: { x: number; y: number };
}

export type DragAxis = "both" | "horizontal" | "vertical";
export type ScrollAxis = "vertical" | "horizontal";
export interface DragEndResult<P extends DragPayload = DragPayload> {
  payload: P;
  dropped: boolean;
}
export type DropAccepts<K extends keyof DragPayloadMap> =
  | readonly K[]
  | ((payload: DragPayload) => payload is Extract<DragPayload, { kind: K }>);

export interface DraggableProps<P extends DragPayload = DragPayload> {
  id: string;
  payload: P;
  disabled?: boolean;
  handleOnly?: boolean;
  axis?: DragAxis;
  renderPreview?: (payload: P) => ReactNode;
  onDragStart?: (payload: P) => void;
  onDragEnd?: (result: DragEndResult<P>) => void;
  simultaneousGestureRef?: RefObject<GestureType | undefined>;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  children: ReactNode | ((state: { isDragging: boolean }) => ReactNode);
}

export interface DragHandleProps {
  accessibilityLabel: string;
  testID?: string;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}

export interface DropZoneProps<K extends keyof DragPayloadMap = keyof DragPayloadMap> {
  id: string;
  accepts: DropAccepts<K>;
  disabled?: boolean;
  priority?: number;
  onEnter?: (ctx: DropContext<Extract<DragPayload, { kind: K }>>) => void;
  onMove?: (ctx: DropContext<Extract<DragPayload, { kind: K }>>) => void;
  onLeave?: () => void;
  onDrop: (ctx: DropContext<Extract<DragPayload, { kind: K }>>) => void;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  children: ReactNode | ((state: { isOver: boolean; canDrop: boolean }) => ReactNode);
}

type ScrollCapable =
  | { scrollTo: (options: { x?: number; y?: number; animated?: boolean }) => void }
  | { scrollToOffset: (options: { offset: number; animated?: boolean }) => void };
type MeasureCapable =
  | { measureInWindow: (cb: (x: number, y: number, width: number, height: number) => void) => void }
  | { getScrollableNode: () => unknown }
  | { getNativeScrollRef: () => unknown };

export type ScrollableRef = ScrollCapable & MeasureCapable;

export interface DragScrollContainerOptions {
  scrollRef: RefObject<ScrollableRef | null>;
  axis: ScrollAxis;
  edgePx?: number;
  maxSpeedPx?: number;
  disabled?: boolean;
}

export interface DragScrollContainerBinding {
  scrollProps: {
    onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
    onContentSizeChange: (width: number, height: number) => void;
    onLayout: (event: LayoutChangeEvent) => void;
    scrollEventThrottle: number;
  };
  ScrollScope: (props: { children: ReactNode }) => ReactNode;
}

export type SortableFeedback = "displace" | "indicator";

export interface SortableListRenderItemInfo<T> {
  item: T;
  index: number;
  isDragging: boolean;
}

export interface SortableListProps<T> {
  data: readonly T[];
  keyExtractor: (item: T, index: number) => string;
  /**
   * Renders each row. On native Fabric in `"displace"` mode, moved rows renew their transform host
   * on drop to prevent Reanimated's 1-frame stale-transform flash; keep state that must survive a
   * native reorder in the list's owner keyed by row.
   */
  renderItem: (info: SortableListRenderItemInfo<T>) => ReactElement;
  onReorder: (nextData: T[], movedKey: string, fromIndex: number, toIndex: number) => void;
  axis?: ScrollAxis;
  handleOnly?: boolean;
  /** "displace" shifts siblings smoothly (vertical lists); "indicator" draws a slot line + ghost (tab strip). */
  feedback?: SortableFeedback;
  /** Optional shared group ID emitted in `"sortable-item"` payloads for external drop zones (e.g. split panes). */
  groupId?: string;
  disabled?: boolean;
  /** Optional parent gesture ref for mobile drawer/sheet arbitration (no-op on desktop/web). */
  simultaneousGestureRef?: RefObject<GestureType | undefined>;
  renderPreview?: (item: T) => ReactNode;
  renderInsertionIndicator?: (index: number) => ReactElement | null;
  style?: StyleProp<ViewStyle>;
  itemStyle?: StyleProp<ViewStyle>;
  testID?: string;
}

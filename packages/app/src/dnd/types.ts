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

export type DragHandleProps =
  | {
      variant?: "button";
      accessibilityLabel: string;
      disabled?: boolean;
      testID?: string;
      style?: StyleProp<ViewStyle>;
      children: ReactNode;
    }
  | {
      variant: "container";
      accessibilityLabel?: never;
      disabled?: boolean;
      testID?: string;
      style?: StyleProp<ViewStyle>;
      children: ReactNode;
    };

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

export interface DragScrollMetrics {
  offset: number;
  contentSize: number;
  viewportSize: number;
}

export interface DragScrollContainerBinding {
  scrollProps: {
    onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
    onContentSizeChange: (width: number, height: number) => void;
    onLayout: (event: LayoutChangeEvent) => void;
    scrollEventThrottle: number;
  };
  scrollTo: (offset: number, options?: { animated?: boolean }) => boolean;
  reportScrollMetrics: (metrics: DragScrollMetrics) => void;
  ScrollScope: (props: { children: ReactNode }) => ReactNode;
}

export type SortableFeedback = "displace" | "indicator";

export interface SortableListRenderItemInfo<T> {
  item: T;
  index: number;
  isDragging: boolean;
}

export interface SortableListCellInfo<T> {
  item: T;
  index: number;
  children: ReactElement;
}

export interface SortableItemLayout {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SortableExternalDrop<K extends keyof DragPayloadMap = keyof DragPayloadMap> {
  accepts: DropAccepts<K>;
  onDrop: (payload: Extract<DragPayload, { kind: K }>, insertionIndex: number) => void;
}

/**
 * Props for a reorderable list container built on `@/dnd`.
 *
 * Note on React Native Fabric (`REQUIRES_TRANSFORM_HOST_EPOCH_RESET`): when a drop moves rows on
 * Fabric, the moved rows' transform host views reset their key epoch in the same commit as the new
 * order so Fabric never flashes a stale Reanimated transform. Local React state inside a moved
 * row's subtree therefore resets on drop; keep state that must survive a reorder in the list's
 * owner keyed by item key.
 */
export interface SortableListProps<T, K extends keyof DragPayloadMap = keyof DragPayloadMap> {
  data: readonly T[];
  keyExtractor: (item: T, index: number) => string;
  renderItem: (info: SortableListRenderItemInfo<T>) => ReactElement;
  onReorder: (nextData: T[], movedKey: string, fromIndex: number, toIndex: number) => void;
  axis?: "vertical" | "horizontal";
  /** Constrains pointer movement during drag. Defaults to `axis`; pass `"both"` for cross-container drags. */
  dragAxis?: DragAxis;
  handleOnly?: boolean;
  feedback?: SortableFeedback;
  disabled?: boolean;
  simultaneousGestureRef?: RefObject<GestureType | undefined>;
  /**
   * When true, subscribes the native gesture detector (without re-rendering rows) to the enclosing
   * `RetainedPanelActivity` so RNGH reattaches handlers cleanly when a retained host reappears.
   */
  retainedGestureHost?: boolean;
  /** Explicit host visibility override for retained native hosts (defaults to `RetainedPanelActivity`). */
  gestureHostPresented?: boolean;
  /**
   * Renders vertical items through a non-scrolling `FlatList` so nested lists inside a one-cell
   * outer `FlatList` virtualize rows near the viewport.
   */
  virtualized?: boolean;
  /**
   * Optional wrapper around each non-virtualized row (for example, `ViewportWindowCell`). The list
   * keeps an outer slot view mounted so layout bounds and drop measurement stay accurate while
   * offscreen rows defer mounting `SortableTransformHost` and drag handlers until the cell mounts.
   */
  renderCell?: (info: SortableListCellInfo<T>) => ReactElement;
  /** Optional typed payload factory for items that can also drop onto external `<DropZone>`s or sibling lists. */
  getItemPayload?: (item: T, index: number) => DragPayload;
  /** Optional cross-container drop target configuration for external payloads dropped into this list. */
  externalDrop?: SortableExternalDrop<K>;
  /** Optional callback reporting each item wrapper's layout bounds relative to the list container. */
  onItemLayout?: (key: string, layout: SortableItemLayout) => void;
  /** Optional trailing content rendered inside the list container after the items. */
  footer?: ReactNode;
  renderPreview?: (item: T) => ReactNode;
  renderInsertionIndicator?: (index: number) => ReactElement | null;
  style?: StyleProp<ViewStyle>;
  itemStyle?: StyleProp<ViewStyle>;
  testID?: string;
}

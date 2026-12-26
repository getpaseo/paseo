import type { ReactElement, ReactNode, RefObject } from "react";
import type {
  LayoutChangeEvent,
  NativeScrollEvent,
  NativeSyntheticEvent,
  StyleProp,
  ViewProps,
  ViewStyle,
} from "react-native";
import type { GestureType } from "react-native-gesture-handler";
import type { WorkspaceFileSelection } from "@/attachments/types";

/** Discriminated union of in-app drag payloads (extensible via module augmentation). */
export interface DragPayloadMap {
  "workspace-file": {
    serverId: string;
    workspaceId: string;
    path: string;
    selection?: WorkspaceFileSelection;
  };
  "workspace-tab": { paneId: string; tabId: string };
  "sortable-item": { groupId: string; itemId: string; index: number };
}

export type DragPayload = {
  [K in keyof DragPayloadMap]: { kind: K } & DragPayloadMap[K];
}[keyof DragPayloadMap];

export type DragAxis = "both" | "horizontal" | "vertical";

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

export interface DragEndResult<P extends DragPayload = DragPayload> {
  payload: P;
  dropped: boolean;
}

export interface DragHandleKeyEvent {
  key: string;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

export interface DraggableViewProps extends Pick<
  ViewProps,
  | "collapsable"
  | "onPointerDown"
  | "onPointerMove"
  | "onPointerUp"
  | "onPointerCancel"
  | "onTouchStart"
  | "onTouchMove"
  | "onTouchEnd"
  | "onTouchCancel"
  | "onStartShouldSetResponder"
  | "onMoveShouldSetResponder"
  | "onResponderMove"
  | "onResponderRelease"
  | "onResponderTerminate"
  | "onResponderTerminationRequest"
> {
  ref?: (node: unknown) => void;
  style?: StyleProp<ViewStyle>;
}

export interface DropZoneViewProps extends Pick<ViewProps, "collapsable"> {
  ref: (node: unknown) => void;
}

export interface DragHandleContextValue {
  readonly isDragging: boolean;
  readonly disabled: boolean;
  readonly handleProps: DraggableViewProps;
  readonly onKeyDown?: (event: DragHandleKeyEvent) => void;
  readonly wrapElement?: (element: ReactElement) => ReactElement;
}

export interface UseDraggableOptions<P extends DragPayload = DragPayload> {
  id: string;
  payload: P;
  disabled?: boolean;
  handleOnly?: boolean;
  axis?: DragAxis;
  renderPreview?: (payload: P) => ReactNode;
  onDragStart?: (payload: P) => void;
  onDragEnd?: (result: DragEndResult<P>) => void;
  simultaneousGestureRef?: RefObject<GestureType | undefined>;
  onKeyDown?: (event: DragHandleKeyEvent) => void;
}

export interface UseDraggableResult {
  sourceProps: DraggableViewProps;
  isDragging: boolean;
  handleContext: DragHandleContextValue;
}

export interface DragHandleProps {
  accessibilityLabel: string;
  testID?: string;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
  handleContext?: DragHandleContextValue;
}

export type DragAccepts<K extends keyof DragPayloadMap> =
  | readonly K[]
  | ((payload: DragPayload) => payload is Extract<DragPayload, { kind: K }>);

export interface UseDropZoneOptions<K extends keyof DragPayloadMap> {
  id: string;
  accepts: DragAccepts<K>;
  disabled?: boolean;
  priority?: number;
  onEnter?: (ctx: DropContext<Extract<DragPayload, { kind: K }>>) => void;
  onMove?: (ctx: DropContext<Extract<DragPayload, { kind: K }>>) => void;
  onLeave?: () => void;
  onDrop: (ctx: DropContext<Extract<DragPayload, { kind: K }>>) => void;
}

export interface UseDropZoneResult {
  targetProps: DropZoneViewProps;
  isOver: boolean;
  canDrop: boolean;
}

export interface ScrollableRef {
  scrollTo?: (options: { x?: number; y?: number; animated?: boolean }) => void;
  scrollToOffset?: (options: { offset: number; animated?: boolean }) => void;
  measureInWindow?: (
    callback: (x: number, y: number, width: number, height: number) => void,
  ) => void;
  getScrollableNode?: () => unknown;
  getNativeScrollRef?: () => unknown;
}

export interface UseDragScrollContainerOptions {
  scrollRef: RefObject<ScrollableRef | null>;
  axis: "vertical" | "horizontal";
  edgePx?: number;
  maxSpeedPx?: number;
  disabled?: boolean;
}

export interface DragScrollContainerProps {
  onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  onLayout: (event: LayoutChangeEvent) => void;
  onContentSizeChange: (width: number, height: number) => void;
  scrollEventThrottle: number;
}

export interface UseDragScrollContainerResult {
  scrollProps: DragScrollContainerProps;
}

export interface DragProviderProps {
  children: ReactNode;
}

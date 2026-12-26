import type { ReactNode } from "react";
import type { DragAxis, DragEndResult, DragPayload, DropContext, WindowRect } from "../types";

export interface MeasuredTargetRect {
  readonly rect: WindowRect;
  readonly depth: number;
}

export interface DropTargetRegistration {
  readonly id: string;
  readonly priority: number;
  readonly disabled: boolean;
  readonly sequence: number;
  readonly accepts: (payload: DragPayload) => boolean;
  readonly getNode: () => unknown;
  readonly scrollContainerId?: string;
  readonly onEnter?: (ctx: DropContext) => void;
  readonly onMove?: (ctx: DropContext) => void;
  readonly onLeave?: () => void;
  readonly onDrop: (ctx: DropContext) => void;
}

export interface SnapshottedDropTarget {
  readonly id: string;
  readonly priority: number;
  readonly depth: number;
  readonly sequence: number;
  readonly scrollContainerIds: readonly string[];
  rect: WindowRect;
  readonly registration: DropTargetRegistration;
}

export interface ScrollContainerMetrics {
  scrollOffset: number;
  viewportSize: number;
  contentSize: number;
}

export interface ScrollContainerRegistration {
  readonly id: string;
  readonly axis: "vertical" | "horizontal";
  readonly edgePx: number;
  readonly maxSpeedPx: number;
  readonly disabled: boolean;
  readonly getNode: () => unknown;
  readonly getMetrics: () => ScrollContainerMetrics;
  readonly scrollTo: (offset: number) => void;
}

export interface SnapshottedScrollContainer {
  readonly id: string;
  readonly axis: "vertical" | "horizontal";
  readonly edgePx: number;
  readonly maxSpeedPx: number;
  rect: WindowRect;
  scrollOffset: number;
  viewportSize: number;
  contentSize: number;
  readonly registration: ScrollContainerRegistration;
}

export interface OverlayPositionSink {
  setActive: (active: boolean) => void;
  setPosition: (x: number, y: number) => void;
}

export interface DragActivationInput {
  readonly sourceId: string;
  readonly payload: DragPayload;
  readonly startX: number;
  readonly startY: number;
  readonly axis?: DragAxis;
  readonly renderPreview?: (payload: DragPayload) => ReactNode;
  readonly onDragStart?: (payload: DragPayload) => void;
  readonly onDragEnd?: (result: DragEndResult) => void;
  readonly cleanup?: () => void;
}

export type DragSessionState =
  | { readonly status: "idle" }
  | {
      readonly status: "pending";
      readonly sourceId: string;
      readonly startX: number;
      readonly startY: number;
    }
  | {
      readonly status: "active";
      readonly dragId: number;
      readonly sourceId: string;
      readonly payload: DragPayload;
      readonly axis: DragAxis;
      readonly startX: number;
      readonly startY: number;
      readonly hoveredTargetId: string | null;
      readonly renderPreview?: (payload: DragPayload) => ReactNode;
    };

export interface DragPreviewSnapshot {
  readonly dragId: number;
  readonly payload: DragPayload;
  readonly renderPreview: (payload: DragPayload) => ReactNode;
}

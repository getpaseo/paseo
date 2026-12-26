import type { ReactNode } from "react";
import type { DragAxis, DragEndResult, DragPayload, DropContext, WindowRect } from "../types";

export interface MeasuredTargetRect {
  readonly rect: WindowRect;
  readonly depth: number;
}

export interface DropTargetRegistrationInput<P extends DragPayload = DragPayload> {
  readonly id: string;
  readonly priority: number;
  readonly disabled: boolean;
  readonly accepts: (payload: DragPayload) => payload is P;
  readonly getNode: () => unknown;
  /** Explicit tree depth for native/GPUI views where DOM ancestor traversal is unavailable. */
  readonly depth?: number;
  /** Explicit enclosing scroll container ID for native/GPUI views where DOM `.contains()` is unavailable. */
  readonly scrollContainerId?: string;
  readonly onEnter?: (ctx: DropContext<P>) => void;
  readonly onMove?: (ctx: DropContext<P>) => void;
  readonly onLeave?: () => void;
  readonly onDrop: (ctx: DropContext<P>) => void;
}

/**
 * Type-erased internal dispatch record stored inside the registry.
 *
 * `accepts` is checked before invoking `dispatchEnter` / `dispatchMove` / `dispatchDrop`, so
 * typed callbacks from `DropTargetRegistrationInput<P>` never require caller-side casts.
 */
export interface StoredDropTargetRegistration {
  readonly id: string;
  readonly priority: number;
  readonly disabled: boolean;
  readonly sequence: number;
  readonly token: symbol;
  readonly depth?: number;
  readonly scrollContainerId?: string;
  readonly getNode: () => unknown;
  readonly accepts: (payload: DragPayload) => boolean;
  readonly dispatchEnter: (ctx: DropContext) => void;
  readonly dispatchMove: (ctx: DropContext) => void;
  readonly onLeave?: () => void;
  readonly dispatchDrop: (ctx: DropContext) => void;
}

export interface ScrollContainerMetrics {
  scrollOffset: number;
  viewportSize: number;
  contentSize: number;
}

export interface ScrollContainerRegistration {
  readonly id: string;
  readonly token: symbol;
  readonly axis: "vertical" | "horizontal";
  readonly edgePx: number;
  readonly maxSpeedPx: number;
  readonly disabled: boolean;
  readonly getNode: () => unknown;
  readonly getMetrics: () => ScrollContainerMetrics;
  readonly scrollTo: (offset: number) => void;
}

export type ScrollContainerRegistrationInput = Omit<ScrollContainerRegistration, "token">;

export interface SnapshottedScrollContainer {
  readonly id: string;
  readonly token: symbol;
  rect: WindowRect;
  scrollOffset: number;
  viewportSize: number;
  contentSize: number;
  registration: ScrollContainerRegistration;
}

export interface SnapshottedDropTarget {
  readonly id: string;
  readonly token: symbol;
  readonly depth: number;
  scrollContainers: SnapshottedScrollContainer[];
  rect: WindowRect;
  registration: StoredDropTargetRegistration;
}

export interface RegistrationHandle<TInput> {
  update: (next: TInput) => void;
  unregister: () => void;
}

export interface OverlayPositionSink {
  setActive: (active: boolean) => void;
  setPosition: (x: number, y: number) => void;
}

export interface DragActivationInput<P extends DragPayload = DragPayload> {
  readonly sourceId: string;
  readonly payload: P;
  readonly startX: number;
  readonly startY: number;
  readonly axis?: DragAxis;
  readonly renderPreview?: (payload: P) => ReactNode;
  readonly onDragStart?: (payload: P) => void;
  readonly onDragEnd?: (result: DragEndResult<P>) => void;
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
    };

export interface DragPreviewSnapshot {
  readonly dragId: number;
  readonly render: () => ReactNode;
}

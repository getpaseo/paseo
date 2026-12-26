import { createContext } from "react";
import type { DragSession } from "../session";
import {
  createNativeDragController,
  type DragSourceConfig,
  type NativeDragHost,
} from "./controllers";

const IDLE_SOURCE: DragSourceConfig = {
  id: "__native_drag_group_idle__",
  payload: { kind: "sortable-item", groupId: "", itemId: "", index: -1 },
  disabled: true,
  handleOnly: true,
  axis: "both",
};

/**
 * Selects the touched row candidate and delegates hold timing, session activation, scroll locking,
 * revocation, and terminal-event deduplication to one shared `createNativeDragController`.
 */
export function createNativeDragGroupController(session: DragSession, host: NativeDragHost) {
  const inner = createNativeDragController(session, host, IDLE_SOURCE);
  let candidate: { source: DragSourceConfig; fromHandle: boolean } | null = null;

  const resetCandidate = () => {
    candidate = null;
    inner.updateConfig(IDLE_SOURCE);
  };

  return {
    beginPanTouch: (sid: number, x: number, y: number) => inner.beginPanTouch(sid, x, y),
    updateSourceConfig: (source: DragSourceConfig) => {
      if (candidate?.source.id !== source.id) return;
      candidate = { source, fromHandle: candidate.fromHandle };
      inner.updateConfig({ ...source, handleOnly: true });
      if (source.disabled && !inner.isActive()) resetCandidate();
    },
    onSourceTouch: (
      source: DragSourceConfig,
      fromHandle: boolean,
      kind: "start" | "move" | "end",
      x = 0,
      y = 0,
    ) => {
      if (kind === "start") {
        if (source.disabled || inner.isActive() || (source.handleOnly && !fromHandle)) return;
        if (candidate?.fromHandle && !fromHandle) return;
        candidate = { source, fromHandle };
        // Group touches always wait for a row touch to identify the source, matching handleOnly.
        inner.updateConfig({ ...source, handleOnly: true });
        inner.onHandleTouch("start", x, y);
        return;
      }
      if (candidate?.source.id !== source.id) return;
      inner.onHandleTouch(kind, x, y);
      if (kind === "end" && !inner.isActive()) resetCandidate();
    },
    cancelSourceIfActive: (sourceId: string) => {
      if (candidate?.source.id !== sourceId) return;
      if (inner.isActive()) inner.dispose();
      else inner.onHandleTouch("end");
      resetCandidate();
    },
    failPendingOnScroll: (sid: number) => {
      inner.failPendingOnScroll(sid);
      if (!inner.isActive()) resetCandidate();
    },
    move: (sid: number, x: number, y: number) => inner.move(sid, x, y),
    end: (sid: number, ok: boolean, x: number, y: number) => {
      inner.end(sid, ok, x, y);
      if (!inner.isActive()) resetCandidate();
    },
    finalize: (sid: number) => {
      inner.finalize(sid);
      if (!inner.isActive()) resetCandidate();
    },
    dispose: () => {
      inner.dispose();
      resetCandidate();
    },
  };
}

export type NativeDragGroupController = ReturnType<typeof createNativeDragGroupController>;
export const NativeDragGroupContext = createContext<NativeDragGroupController | null>(null);

import { useEffect, type RefObject } from "react";
import type { View } from "react-native";
import {
  getLastWorkspaceSelection,
  navigateToWorkspace,
  type ActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { useWorkspaceDeckDragStore } from "@/stores/workspace-deck-drag-store";
import { useWorkspaceSplitStore } from "@/stores/workspace-split-store";
import type { WorkspaceSplitSide } from "@/screens/workspace/workspace-split-view";

/** Pointer travel before a press on a sidebar row becomes a drag toward the deck. */
const WORKSPACE_DECK_DRAG_THRESHOLD_PX = 6;

let deckDropTarget: HTMLElement | null = null;

/** The deck registers its node so a sidebar drag can tell which half the pointer is over. */
export function useWorkspaceDeckDropTarget(ref: RefObject<View | null>, enabled: boolean): void {
  useEffect(() => {
    const node = ref.current as unknown as HTMLElement | null;
    if (!node || !enabled) return;
    deckDropTarget = node;
    return () => {
      if (deckDropTarget === node) deckDropTarget = null;
    };
  }, [enabled, ref]);
}

function resolveDeckSide(clientX: number, clientY: number): WorkspaceSplitSide | null {
  const rect = deckDropTarget?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) {
    return null;
  }
  return clientX < rect.left + rect.width / 2 ? "left" : "right";
}

function dropWorkspaceOnDeck(target: ActiveWorkspaceSelection, side: WorkspaceSplitSide): void {
  useWorkspaceSplitStore.getState().place({ active: getLastWorkspaceSelection(), target, side });
  navigateToWorkspace(target);
}

/**
 * Lets a sidebar workspace row be dragged onto a half of the deck to show it there. The drag only
 * acts once the pointer is over the deck, so reordering inside the sidebar keeps working.
 */
export function useWorkspaceRowDeckDrag(
  ref: RefObject<View | null>,
  target: ActiveWorkspaceSelection,
  enabled: boolean,
): void {
  const { serverId, workspaceId } = target;
  useEffect(() => {
    const node = ref.current as unknown as HTMLElement | null;
    if (!node || !enabled) return;
    const dragTarget = { serverId, workspaceId };
    const setDrag = useWorkspaceDeckDragStore.getState().setDrag;
    let stopActiveDrag: (() => void) | null = null;

    function handlePointerDown(down: PointerEvent) {
      if (down.button !== 0 || down.pointerType !== "mouse") return;
      stopActiveDrag?.();
      let dragging = false;

      function handlePointerMove(move: PointerEvent) {
        if (!dragging) {
          const distance = Math.hypot(move.clientX - down.clientX, move.clientY - down.clientY);
          if (distance < WORKSPACE_DECK_DRAG_THRESHOLD_PX) return;
          dragging = true;
        }
        const side = resolveDeckSide(move.clientX, move.clientY);
        setDrag({ target: dragTarget, side });
        document.body.style.cursor = side ? "copy" : "";
      }

      function handlePointerUp(up: PointerEvent) {
        const side = dragging ? resolveDeckSide(up.clientX, up.clientY) : null;
        stop();
        if (side) dropWorkspaceOnDeck(dragTarget, side);
      }

      function stop() {
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", handlePointerUp);
        window.removeEventListener("pointercancel", stop);
        if (dragging) {
          setDrag(null);
          document.body.style.cursor = "";
        }
        stopActiveDrag = null;
      }

      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", handlePointerUp);
      window.addEventListener("pointercancel", stop);
      stopActiveDrag = stop;
    }

    node.addEventListener("pointerdown", handlePointerDown);
    return () => {
      node.removeEventListener("pointerdown", handlePointerDown);
      stopActiveDrag?.();
    };
  }, [enabled, ref, serverId, workspaceId]);
}

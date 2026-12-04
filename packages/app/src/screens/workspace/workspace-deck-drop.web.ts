import { useEffect, type RefObject } from "react";
import type { View } from "react-native";
import {
  getLastWorkspaceSelection,
  navigateToWorkspace,
  type ActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { useWorkspaceDeckDragStore } from "@/stores/workspace-deck-drag-store";
import { useWorkspaceSplitStore } from "@/stores/workspace-split-store";
import {
  resolveWorkspaceSplitDropTarget,
  resolveWorkspaceSplitIndex,
  resolveWorkspaceSplitView,
  WORKSPACE_SPLIT_MAX_SIDES,
  type WorkspaceSplitDropTarget,
} from "@/screens/workspace/workspace-split-view";

/** Pointer travel before a press on a sidebar row becomes a drag toward the deck. */
const WORKSPACE_DECK_DRAG_THRESHOLD_PX = 6;

let deckDropTarget: HTMLElement | null = null;

/** The deck registers its node so a sidebar drag can tell which side the pointer is over. */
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

/** The widths of the sides the deck shows now: the visible split, or the active workspace alone. */
function resolveDeckSizes(target: ActiveWorkspaceSelection): {
  sizes: number[];
  canInsert: boolean;
} {
  const split = useWorkspaceSplitStore.getState().split;
  const view = resolveWorkspaceSplitView({
    split,
    active: getLastWorkspaceSelection(),
    enabled: true,
  });
  if (!view) return { sizes: [1], canInsert: true };
  const isShown = resolveWorkspaceSplitIndex(view, target) !== null;
  return {
    sizes: view.sizes,
    canInsert: isShown || view.workspaces.length < WORKSPACE_SPLIT_MAX_SIDES,
  };
}

function resolveDeckDrop(
  target: ActiveWorkspaceSelection,
  clientX: number,
  clientY: number,
): { drop: WorkspaceSplitDropTarget; sizes: number[] } | null {
  const rect = deckDropTarget?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) {
    return null;
  }
  const { sizes, canInsert } = resolveDeckSizes(target);
  const x = (clientX - rect.left) / rect.width;
  return { drop: resolveWorkspaceSplitDropTarget({ x, sizes, canInsert }), sizes };
}

function dropWorkspaceOnDeck(
  target: ActiveWorkspaceSelection,
  drop: WorkspaceSplitDropTarget,
): void {
  useWorkspaceSplitStore.getState().place({ active: getLastWorkspaceSelection(), target, drop });
  navigateToWorkspace(target);
}

/**
 * Lets a sidebar workspace row be dragged next to, or over, a side of the deck to show it there. The drag only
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
        const over = resolveDeckDrop(dragTarget, move.clientX, move.clientY);
        setDrag({ target: dragTarget, drop: over?.drop ?? null, sizes: over?.sizes ?? [] });
        document.body.style.cursor = over ? "copy" : "";
      }

      function handlePointerUp(up: PointerEvent) {
        const over = dragging ? resolveDeckDrop(dragTarget, up.clientX, up.clientY) : null;
        stop();
        if (over) dropWorkspaceOnDeck(dragTarget, over.drop);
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

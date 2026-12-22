import type { WorkspaceTabDragSession } from "./workspace-tab-drag-session";

interface RendererDrag {
  getState(): { active: boolean; payload: unknown };
  subscribe(listener: () => void): () => void;
}

/** Tells `session` when an in-app drag starts and ends, as it happens rather than on a render. */
export function followDrags(
  drag: RendererDrag,
  session: Pick<WorkspaceTabDragSession, "start" | "cancel">,
): () => void {
  // Every new drag is reported, including one that carries no tab, so the session never
  // holds on to an earlier one's.
  let following: { payload: unknown } | null = null;
  return drag.subscribe(() => {
    const { active, payload } = drag.getState();
    if (!active) {
      if (following) session.cancel();
      following = null;
      return;
    }
    if (following && following.payload === payload) return;
    following = { payload };
    session.start(payload);
  });
}

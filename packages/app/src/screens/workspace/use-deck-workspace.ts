import { useEffect, useState } from "react";
import {
  unstable_cancelCallback as cancelTask,
  unstable_UserBlockingPriority as UserBlockingPriority,
  unstable_scheduleCallback as scheduleTask,
} from "scheduler";
import type { WorkspaceRef } from "@/workspace/ref";

function areSameWorkspace(a: WorkspaceRef | null, b: WorkspaceRef | null): boolean {
  return a === b || (a !== null && b !== null && a.key === b.key);
}

/**
 * The workspace the deck shows for the route's workspace: the same one, except that a change from
 * one workspace to another reaches the deck in a task and a render of its own, at default priority.
 *
 * The navigator commits a route change as an urgent update, in the task of the press that caused
 * it. React runs an urgent commit's effects, and every render those effects ask for, before that
 * task ends, and React Native hands a commit to the UI thread only when its task ends. React also
 * renders a default-priority update together with any urgent one that is pending. So the deck
 * takes the route's workspace from a task of its own, after the route change has settled: the
 * destination's commit is then the end of its task, the views go to the UI thread at once, and the
 * outgoing screen's cleanup, the destination's effects and what they re-render run while the frame
 * is being drawn instead of ahead of it.
 *
 * Scheduled at `UserBlockingPriority` so the destination render runs ahead of `NormalPriority`
 * background observers (shortcuts, callouts, plugin actions) while still assigning React's
 * `DefaultLane` (lane 32) so passive effects stay out of the commit task.
 *
 * Gaining or losing the route's focus is not delayed, so leaving or returning to a workspace
 * synchronizes immediately and never commits a stale or empty deck.
 */
export function useDeckWorkspace(routeWorkspace: WorkspaceRef | null): WorkspaceRef | null {
  const [followed, setFollowed] = useState(routeWorkspace);

  // Leaving or returning to the workspace route, or re-rendering the same workspace with a fresh
  // ref, takes effect immediately in this render without scheduling a split task.
  const immediate =
    routeWorkspace === null || followed === null || areSameWorkspace(routeWorkspace, followed);
  if (immediate && followed !== routeWorkspace) {
    setFollowed(routeWorkspace);
  }

  useEffect(() => {
    if (immediate) return;
    const task = scheduleTask(UserBlockingPriority, () => setFollowed(routeWorkspace));
    return () => cancelTask(task);
  }, [immediate, routeWorkspace]);

  return immediate ? routeWorkspace : followed;
}

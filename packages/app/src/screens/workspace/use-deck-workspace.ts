import { useEffect, useState } from "react";
import {
  unstable_cancelCallback as cancelTask,
  unstable_NormalPriority as NormalPriority,
  unstable_scheduleCallback as scheduleTask,
} from "scheduler";
import type { WorkspaceRef } from "@/workspace/ref";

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
 * Gaining or losing the route's focus is not delayed, so returning to a workspace never commits
 * an empty deck.
 */
export function useDeckWorkspace(routeWorkspace: WorkspaceRef | null): WorkspaceRef | null {
  const [followed, setFollowed] = useState(routeWorkspace);
  useEffect(() => {
    if (routeWorkspace === followed) return;
    const task = scheduleTask(NormalPriority, () => setFollowed(routeWorkspace));
    return () => cancelTask(task);
  }, [routeWorkspace, followed]);
  if (routeWorkspace === null || followed === null) return routeWorkspace;
  return followed;
}

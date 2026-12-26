import { useCallback, useEffect, useRef, useState } from "react";
import {
  unstable_cancelCallback as cancelTask,
  unstable_UserBlockingPriority as UserBlockingPriority,
  unstable_scheduleCallback as scheduleTask,
  type CallbackNode,
} from "scheduler";
import { useRouteLocationStore } from "@/navigation/route-location";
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
 * On Case-1 same-host workspace switches, `RouteLocationStore` advances optimistically at `t = 0`
 * while React Navigation's `REPLACE_PARAMS` commit is deferred. Subscribing non-render-ingly to
 * `RouteLocationStore` schedules the same `UserBlockingPriority` `DefaultLane` render directly
 * without paying React Navigation's pre-render `SyncLane` commit first.
 *
 * Scheduled at `UserBlockingPriority` so the destination render runs ahead of `NormalPriority`
 * background observers (shortcuts, callouts, plugin actions) while still assigning React's
 * `DefaultLane` (lane 32) so passive effects stay out of the commit task.
 *
 * Gaining or losing the route's focus is not delayed, so leaving or returning to a workspace
 * synchronizes immediately and never commits a stale or empty deck.
 */
export function useDeckWorkspace(routeWorkspace: WorkspaceRef | null): WorkspaceRef | null {
  const routeStore = useRouteLocationStore();
  const [followed, setFollowed] = useState(routeWorkspace);
  const followedRef = useRef(followed);
  followedRef.current = followed;
  const routeWorkspaceRef = useRef(routeWorkspace);
  routeWorkspaceRef.current = routeWorkspace;

  // Leaving or returning to the workspace route, or re-rendering the same workspace with a fresh
  // ref, takes effect immediately in this render without scheduling a split task.
  const immediate =
    routeWorkspace === null || followed === null || areSameWorkspace(routeWorkspace, followed);
  if (immediate && followed !== routeWorkspace) {
    setFollowed(routeWorkspace);
    followedRef.current = routeWorkspace;
  }

  const pendingTaskRef = useRef<{ task: CallbackNode; targetKey: string } | null>(null);

  const cancelPendingTask = useCallback(() => {
    if (pendingTaskRef.current !== null) {
      cancelTask(pendingTaskRef.current.task);
      pendingTaskRef.current = null;
    }
  }, []);

  const scheduleTarget = useCallback(
    (target: WorkspaceRef) => {
      if (pendingTaskRef.current?.targetKey === target.key) {
        return;
      }
      cancelPendingTask();
      const task = scheduleTask(UserBlockingPriority, () => {
        pendingTaskRef.current = null;
        setFollowed(target);
      });
      pendingTaskRef.current = { task, targetKey: target.key };
    },
    [cancelPendingTask],
  );

  useEffect(() => {
    if (immediate) {
      cancelPendingTask();
      return;
    }
    // While a Case-1 same-host switch is pending deferred REPLACE_PARAMS, `routeWorkspace` still
    // reflects the outgoing RN params until flush commits. Reconcile against the pending target
    // here so a re-render of the route leaf (including under React Compiler memoization) never
    // schedules a bounce back to the outgoing workspace.
    const pending = routeStore.getPendingSameHostWorkspace();
    const target =
      pending !== null && pending.serverId === routeWorkspace.serverId ? pending : routeWorkspace;
    if (areSameWorkspace(target, followedRef.current)) {
      cancelPendingTask();
      return;
    }
    scheduleTarget(target);
    return cancelPendingTask;
  }, [cancelPendingTask, immediate, routeStore, routeWorkspace, scheduleTarget]);

  useEffect(() => {
    const syncFromStore = () => {
      const currentRoute = routeWorkspaceRef.current;
      const currentFollowed = followedRef.current;
      if (currentRoute === null || currentFollowed === null) {
        return;
      }
      const next = routeStore.getSnapshot().activeWorkspaceRef;
      if (next === null || next.serverId !== currentRoute.serverId) {
        return;
      }
      if (areSameWorkspace(next, currentFollowed)) {
        cancelPendingTask();
        return;
      }
      scheduleTarget(next);
    };
    syncFromStore();
    const unsubscribe = routeStore.subscribe(syncFromStore);
    return () => {
      unsubscribe();
      cancelPendingTask();
    };
  }, [cancelPendingTask, routeStore, scheduleTarget]);

  return immediate ? routeWorkspace : followed;
}

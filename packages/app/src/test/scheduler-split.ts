import { useEffect, useLayoutEffect } from "react";
import {
  unstable_IdlePriority as IdlePriority,
  unstable_ImmediatePriority as ImmediatePriority,
  unstable_LowPriority as LowPriority,
  unstable_scheduleCallback as scheduleTask,
} from "scheduler";
import { expect } from "vitest";

function waitForSchedulerPriority(priority: number): Promise<void> {
  return new Promise((resolve) => {
    scheduleTask(priority, () => resolve());
  });
}

/**
 * Waits until all `ImmediatePriority`, `UserBlockingPriority`, and `NormalPriority` scheduler
 * tasks (including React's passive-effect flush and any follow-up commits they schedule) have
 * drained, using explicit scheduler priority barriers rather than an arbitrary macrotask count.
 */
export async function flushScheduler(): Promise<void> {
  await waitForSchedulerPriority(LowPriority);
  await waitForSchedulerPriority(IdlePriority);
  await waitForSchedulerPriority(LowPriority);
}

/**
 * Schedules a marker at `ImmediatePriority` (higher than React's `NormalPriority` passive-effect
 * flush) after crossing scheduler's 5 ms yield slice so the browser finishes the commit macrotask
 * and drains its microtasks before the next scheduler turn.
 *
 * - Clean split: the commit task yields without flushing passive effects, microtasks find no
 *   `SyncLane` work, and this `ImmediatePriority` task runs BEFORE `NormalPriority` passive effects.
 * - Sync layout leak: React's post-commit flush sees the `SyncLane` update and flushes passive
 *   effects synchronously before the next scheduler turn, so passive effects run BEFORE this marker.
 */
export function markCommitTaskEnd(events: string[], label: string): void {
  const yieldDeadline = performance.now() + 6;
  while (performance.now() < yieldDeadline) {
    // Exceed scheduler's 5 ms host-yield interval (matching a real destination commit).
  }
  scheduleTask(ImmediatePriority, () => {
    events.push(label);
  });
}

/** Records a workspace's commit into `events`, for `expectPassiveEffectsAfterTaskEnd` to read. */
export function useWorkspaceCommitEvents(events: string[], workspaceId: string | null): void {
  useLayoutEffect(() => {
    events.push(`layout:${workspaceId}`);
    markCommitTaskEnd(events, `task-end:${workspaceId}`);
  }, [events, workspaceId]);
  useEffect(() => {
    events.push(`passive-mount:${workspaceId}`);
    return () => {
      events.push(`passive-unmount:${workspaceId}`);
    };
  }, [events, workspaceId]);
}

export function expectPassiveEffectsAfterTaskEnd(
  events: readonly string[],
  { fromId, toId }: { fromId: string; toId: string },
): void {
  const layoutIdx = events.indexOf(`layout:${toId}`);
  const taskEndIdx = events.indexOf(`task-end:${toId}`);
  const unmountIdx = events.indexOf(`passive-unmount:${fromId}`);
  const mountIdx = events.indexOf(`passive-mount:${toId}`);
  expect(layoutIdx).toBeGreaterThanOrEqual(0);
  expect(taskEndIdx).toBeGreaterThan(layoutIdx);
  expect(unmountIdx).toBeGreaterThan(taskEndIdx);
  expect(mountIdx).toBeGreaterThan(taskEndIdx);
}

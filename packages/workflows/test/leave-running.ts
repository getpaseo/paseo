import type { WorkflowRunEnd, WorkflowStore } from "../src/index.js";

/** Writes a `running` run out of `running`: paused, or ended. */
export async function leaveRunning(
  store: WorkflowStore,
  runId: string,
  to: { readonly status: "paused" } | WorkflowRunEnd,
  now: Date,
): Promise<void> {
  const write = { runId, expectedStatus: ["running"], now } as const;
  if (to.status === "paused") {
    await store.transitionRun({ ...write, status: to.status });
    return;
  }
  await store.finishRun({ ...write, ...to });
}

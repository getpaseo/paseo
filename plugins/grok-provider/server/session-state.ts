import type { AcpContext, AcpVendorUpdate } from "@getpaseo/plugin/server/acp";
import { z } from "zod";

type SessionStateUpdate = Extract<AcpVendorUpdate, { type: "session_state" }>;

const frameSchema = z.object({
  _meta: z.object({ isReplay: z.boolean().optional() }).nullish(),
});

const backgroundedSchema = z.object({ update: z.object({ task_id: z.string().min(1) }) });

const taskCompletedSchema = z.object({
  update: z.object({
    task_snapshot: z.object({ task_id: z.string().min(1) }),
    will_wake: z.boolean().optional().catch(undefined),
  }),
});

const queueSchema = z.object({ runningPromptId: z.string().nullish() });

const turnCompletedSchema = z.object({
  update: z.object({
    sessionUpdate: z.literal("turn_completed"),
    stop_reason: z.string().optional().catch(undefined),
    agent_result: z.string().optional().catch(undefined),
  }),
});

const stopReasons = new Map<string | undefined, SessionStateUpdate["stopReason"]>([
  ["cancelled", "cancelled"],
  ["interrupted", "cancelled"],
  ["error", "error"],
  ["rate_limit", "error"],
]);

interface SessionWork {
  running: boolean;
  backgroundTasks: Set<string>;
  /** A finished task is about to wake Grok. Without this the gap before the wake looks idle. */
  wakePending: boolean;
}

export interface GrokSessionState {
  notification(
    notification: { method: string; params: unknown },
    context: AcpContext,
  ): SessionStateUpdate | null;
  forgetSession(sessionId: string): void;
  clear(): void;
}

/**
 * Follows the turns Grok starts itself when background work finishes, and the work still running
 * between turns.
 */
export function createGrokSessionState(): GrokSessionState {
  const sessions = new Map<string, SessionWork>();

  function workIn(sessionId: string): SessionWork {
    let work = sessions.get(sessionId);
    if (!work) {
      work = { running: false, backgroundTasks: new Set(), wakePending: false };
      sessions.set(sessionId, work);
    }
    return work;
  }

  function report(work: SessionWork): SessionStateUpdate {
    return {
      type: "session_state",
      state: work.running ? "running" : "idle",
      backgroundActive: work.backgroundTasks.size > 0 || work.wakePending,
    };
  }

  function taskBackgrounded(work: SessionWork, params: unknown): SessionStateUpdate | null {
    const parsed = backgroundedSchema.safeParse(params);
    if (!parsed.success) return null;
    work.backgroundTasks.add(parsed.data.update.task_id);
    return report(work);
  }

  function taskCompleted(work: SessionWork, params: unknown): SessionStateUpdate | null {
    const parsed = taskCompletedSchema.safeParse(params);
    if (!parsed.success) return null;
    const { task_snapshot: task, will_wake: willWake } = parsed.data.update;
    work.backgroundTasks.delete(task.task_id);
    if (willWake) work.wakePending = true;
    return report(work);
  }

  function queueChanged(work: SessionWork, params: unknown): SessionStateUpdate | null {
    const parsed = queueSchema.safeParse(params);
    if (!parsed.success) return null;
    work.running = Boolean(parsed.data.runningPromptId);
    // Either the wake has started or Grok has nothing left to run.
    work.wakePending = false;
    return report(work);
  }

  function turnCompleted(work: SessionWork, params: unknown): SessionStateUpdate | null {
    const parsed = turnCompletedSchema.safeParse(params);
    if (!parsed.success) return null;
    const { stop_reason: reason, agent_result: result } = parsed.data.update;
    const stopReason = stopReasons.get(reason) ?? "end_turn";
    work.running = false;
    return {
      ...report(work),
      stopReason,
      ...(stopReason === "error" && result ? { error: { message: result } } : {}),
    };
  }

  const readers = new Map<
    string,
    (work: SessionWork, params: unknown) => SessionStateUpdate | null
  >([
    ["_x.ai/task_backgrounded", taskBackgrounded],
    ["_x.ai/task_completed", taskCompleted],
    ["_x.ai/queue/changed", queueChanged],
    ["_x.ai/session_notification", turnCompleted],
  ]);

  return {
    notification({ method, params }, { sessionId }) {
      const read = readers.get(method);
      if (!read) return null;
      // `session/load` repeats the background work of an earlier process.
      const frame = frameSchema.safeParse(params);
      if (!frame.success || frame.data._meta?.isReplay) return null;
      return read(workIn(sessionId), params);
    },
    forgetSession(sessionId) {
      sessions.delete(sessionId);
    },
    clear() {
      sessions.clear();
    },
  };
}

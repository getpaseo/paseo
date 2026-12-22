import {
  createAgentMessageDelivery,
  createMemoryAgentMessageQueueStore,
} from "../agent/agent-messages/index.js";
import {
  sendPreparedPromptToAgent,
  waitForAgentRunStartWithTimeout,
  waitForQueuedRunStart,
} from "../agent/agent-prompt.js";
import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import type { Logger } from "pino";

/** Notification-format tests advance delivery immediately; debounce tests inject their own clock. */
export function createTestAgentMessages(params: {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  logger: Logger;
  schedule?: (delayMs: number, callback: () => void) => () => void;
}) {
  return createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    tryRunOutOfBand: (request, onAccepted) =>
      params.agentManager.tryRunOutOfBand(
        request.recipientId,
        request.prompt,
        {
          clientMessageId: request.messageIds[0],
          ...(request.uploadedImages.length > 0 ? { uploadedImages: request.uploadedImages } : {}),
        },
        onAccepted,
      ),
    isRunning: (agentId) => params.agentManager.hasInFlightRun(agentId),
    canSteer: (agentId) => params.agentManager.canSteer(agentId),
    hasPendingPermission: (agentId) => params.agentManager.hasPendingPermissions(agentId),
    subscribe: (notify) =>
      params.agentManager.subscribe(
        (event) => {
          if (event.type === "agent_state") notify(event.agent.id);
        },
        { replayState: false },
      ),
    onStop: (notify) => params.agentManager.onStop(notify),
    schedule:
      params.schedule ??
      ((delayMs, callback, kind) => {
        // Fast-forward quiet-window and collecting timers; keep the immediate-dispatch deadline real.
        const timer = setTimeout(callback, kind === "dispatch_deadline" ? delayMs : 0);
        return () => clearTimeout(timer);
      }),
    dispatch: async (request) => {
      const result = await sendPreparedPromptToAgent({
        ...params,
        agentId: request.recipientId,
        prompt: request.prompt,
        ...(request.uploadedImages.length > 0 ? { uploadedImages: request.uploadedImages } : {}),
        sessionMode: request.sessionMode,
        unarchive: request.unarchive,
        activeTurnBehavior: request.activeTurnBehavior,
        replaceRunning: request.replaceRunning,
        idleOnly: request.idleOnly,
        admit: request.admit,
        clearPendingPermissions: request.clearPendingPermissions,
        runOptions: { clientMessageId: request.messageIds[0] },
      });
      if (result.disposition === "turn_started")
        await waitForQueuedRunStart(params.agentManager, request.recipientId, result.started);
      return result.disposition;
    },
    awaitStart: (agentId, started) =>
      waitForAgentRunStartWithTimeout(params.agentManager, agentId, started),
    onError: (error, request) =>
      params.logger.error(
        { err: error, agentId: request.recipientId, messageIds: request.messageIds },
        "Agent message batch dispatch failed",
      ),
  });
}

/** Tracks message IDs that have reached dispatch and lets tests await them cleanly. */
export function createDispatchTracker() {
  const seen = new Set<string>();
  const waiters = new Set<() => void>();
  return {
    record(ids: readonly string[]): void {
      for (const id of ids) seen.add(id);
      for (const notify of waiters) notify();
    },
    waitFor(...messageIds: string[]): Promise<void> {
      return new Promise<void>((resolve) => {
        const check = () => {
          if (!messageIds.every((id) => seen.has(id))) return;
          waiters.delete(check);
          resolve();
        };
        waiters.add(check);
        check();
      });
    },
  };
}

/** Wait until expected IDs reach dispatch, failing immediately if any enqueue settles early. */
export async function waitForDispatchOrEnqueueFailure(
  ready: Promise<void>,
  enqueues: readonly Promise<unknown>[],
): Promise<void> {
  let done = false;
  const outcome = await new Promise<{ ok: true } | { ok: false; error: unknown }>((resolve) => {
    const finish = (result: { ok: true } | { ok: false; error: unknown }) => {
      if (done) return;
      done = true;
      resolve(result);
    };
    for (const enqueue of enqueues) {
      void (async () => {
        try {
          const receipt = await enqueue;
          finish({
            ok: false,
            error: new Error(`Enqueue settled before dispatch (${JSON.stringify(receipt)})`),
          });
        } catch (error) {
          finish({ ok: false, error });
        }
      })();
    }
    void (async () => {
      try {
        await ready;
        finish({ ok: true });
      } catch (error) {
        finish({ ok: false, error });
      }
    })();
  });
  if (!outcome.ok) throw outcome.error;
}

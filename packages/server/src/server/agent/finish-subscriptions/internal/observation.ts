import type { Logger } from "pino";
import type { AgentManager } from "../../agent-manager.js";
import type { AgentStorage } from "../../agent-storage.js";
import { buildStoredAgentPayload, toAgentPayload } from "../../agent-projections.js";
import { serializeSnapshotWithMetadata } from "../../mcp-shared.js";
import { createHostObservationResolver, type ToolHosts } from "../../host-operations/index.js";
import { openFinishObservation } from "./observation-stream.js";
import { getAgentStreamEventTurnId, type AgentStreamEvent } from "../../agent-sdk-types.js";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import type { FinishMessages, FinishObservation, PendingWork } from "../index.js";

export function createFinishObservation(input: {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  /** A child chosen for restart recovery reports its state only after its resume was sent. */
  waitForResume(agentId: string, signal: AbortSignal): Promise<void>;
  messages(): FinishMessages;
  hosts(): ToolHosts;
  serverId: string;
  logger: Logger;
}): FinishObservation {
  const { agentManager, agentStorage } = input;
  const resolver = createHostObservationResolver({
    serverId: input.serverId,
    hosts: input.hosts,
    local: {
      async wait(agentId, signal) {
        await input.waitForResume(agentId, signal);
        await input.messages().waitForDispatch(agentId, signal);
        signal.throwIfAborted();
        const live = agentManager.getAgent(agentId);
        if (!live) {
          const stored = await agentStorage.get(agentId);
          return {
            status: stored?.lastStatus === "error" ? "error" : "idle",
            final: stored
              ? buildStoredAgentPayload(stored, [stored.provider], (provider, own) =>
                  agentManager.effectiveOptionsFor(provider, own),
                )
              : null,
            lastMessage: await agentManager.getLastAssistantMessage(agentId),
            error: stored?.lastError ?? null,
          };
        }
        const result = await agentManager.waitForAgentEvent(agentId, {
          signal,
          waitForActive: true,
        });
        const current = agentManager.getAgent(agentId);
        const status = result.permission ? "permission" : result.status;
        return {
          status: status === "permission" || status === "error" ? status : "idle",
          final: current
            ? await serializeSnapshotWithMetadata(agentStorage, current, input.logger)
            : null,
          lastMessage: result.lastMessage,
          error: current?.lastError ?? null,
        };
      },
      async observe(agentId, handler, signal, onError) {
        await input.waitForResume(agentId, signal);
        const stored = await agentStorage.get(agentId);
        let updates = Promise.resolve();
        const publish = (snapshot: AgentSnapshotPayload | null, event?: AgentStreamEvent) => {
          const sessionId = agentManager.getAgent(agentId)?.persistence?.sessionId;
          updates = updates
            .then(async () =>
              handler(
                snapshot,
                event,
                await agentManager.getLastAssistantMessage(
                  agentId,
                  event && getAgentStreamEventTurnId(event),
                ),
                sessionId,
              ),
            )
            .catch(onError);
        };
        signal.throwIfAborted();
        const unsubscribe = agentManager.subscribe(
          (event) => {
            if (event.type === "agent_state" && event.agent.lifecycle !== "idle")
              publish(toAgentPayload(event.agent, { title: stored?.title }));
            else if (event.type === "background_work") {
              const current = agentManager.getAgent(agentId);
              if (current)
                publish(toAgentPayload(current, { title: stored?.title }), {
                  type: "background_work",
                  provider: current.provider,
                  items: event.items,
                });
            } else if (
              event.type === "agent_stream" &&
              [
                "permission_requested",
                "permission_resolved",
                "turn_started",
                "turn_completed",
                "turn_canceled",
                "turn_failed",
              ].includes(event.event.type)
            ) {
              const current = agentManager.getAgent(agentId);
              if (current) publish(toAgentPayload(current, { title: stored?.title }), event.event);
            }
          },
          { agentId, replayState: false },
        );
        const stop = () => unsubscribe();
        signal.addEventListener("abort", stop, { once: true });
        return async () => {
          signal.removeEventListener("abort", stop);
          unsubscribe();
        };
      },
    },
  });
  return {
    open: (record, signal) =>
      openFinishObservation(
        resolver,
        record,
        signal,
        record.trackAdmission
          ? async (result) => {
              const turn = record.turn;
              if (!turn || result.status !== "idle") return result;
              const live = agentManager.getAgent(record.childAgentId);
              const stored = !live && (await agentStorage.get(record.childAgentId));
              const sessionId = live
                ? live.persistence?.sessionId
                : stored && stored.persistence?.sessionId;
              if (sessionId !== turn.sessionId) return result;
              const lastMessage = await agentManager.getLastAssistantMessage(
                record.childAgentId,
                turn.turnId,
              );
              return { ...result, ...turn, lastMessage };
            }
          : undefined,
      ),
    pendingWork(record) {
      // Only this daemon can tell what will wake its own agents.
      if (record.serverId && record.serverId !== input.serverId) return [];
      const work: PendingWork[] = [];
      if (agentManager.getAgent(record.childAgentId)?.lifecycle === "running") work.push("turn");
      if (agentManager.hasPendingWakeup(record.childAgentId)) work.push("background work");
      if (input.messages().hasPending(record.childAgentId)) work.push("queued messages");
      return work;
    },
  };
}

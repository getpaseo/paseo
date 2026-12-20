import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { countedBackgroundWork } from "@getpaseo/protocol/agent-state-bucket";
import type { Logger } from "pino";
import type { AgentManager } from "../../agent-manager.js";
import type { AgentStorage } from "../../agent-storage.js";
import {
  buildStoredAgentPayload,
  resolveAgentTitle,
  toAgentPayload,
} from "../../agent-projections.js";
import type { AgentStreamEvent } from "../../agent-sdk-types.js";
import { createHostObservationResolver, type ToolHosts } from "../../host-operations/index.js";
import type { SubscriptionMessages, SubscriptionObservation } from "../index.js";
import type { SubscriptionObservationEvent } from "./observation-buffer.js";
import { openSubscriptionObservation } from "./observation-stream.js";

function resolveLiveWaitStatus(live: {
  pendingPermissions: { size: number };
  lifecycle: string;
}): "permission" | "error" | "idle" {
  if (live.pendingPermissions.size > 0) return "permission";
  if (live.lifecycle === "error") return "error";
  return "idle";
}

function isTerminalTurnStreamEvent(
  event: AgentStreamEvent,
): event is Extract<
  AgentStreamEvent,
  { type: "turn_completed" | "turn_canceled" | "turn_failed" }
> {
  return (
    event.type === "turn_completed" ||
    event.type === "turn_canceled" ||
    event.type === "turn_failed"
  );
}

export function createSubscriptionObservation(input: {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  /** A target chosen for restart recovery reports its state only after its resume was sent. */
  waitForResume(agentId: string, signal: AbortSignal): Promise<void>;
  messages(): SubscriptionMessages;
  hosts(): ToolHosts;
  serverId: string;
  logger: Logger;
  /** Whether a plugin may answer permissions, so subscribers are told only after a grace period. */
  holdPermissionNotices?: () => boolean;
}): SubscriptionObservation {
  const { agentManager, agentStorage } = input;
  const resolver = createHostObservationResolver({
    serverId: input.serverId,
    hosts: input.hosts,
    local: {
      async wait(agentId, signal) {
        await input.waitForResume(agentId, signal);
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
        return {
          status: resolveLiveWaitStatus(live),
          final: toAgentPayload(live),
          lastMessage: await agentManager.getLastAssistantMessage(agentId),
          error: live.lastError ?? null,
        };
      },
      async observe(agentId, handler, signal, onError, onStreamEvent) {
        await input.waitForResume(agentId, signal);
        const stored = await agentStorage.get(agentId);
        let updates = Promise.resolve();
        const publish = (
          snapshot: AgentSnapshotPayload | null,
          event?: AgentStreamEvent,
          capturedReport?: boolean,
        ) => {
          updates = updates
            .then(async () =>
              handler(
                snapshot,
                event,
                await agentManager.getLastAssistantMessage(agentId),
                capturedReport,
              ),
            )
            .catch(onError);
        };
        const snapshotWithWaiting = (
          current: NonNullable<ReturnType<AgentManager["getAgent"]>>,
        ): AgentSnapshotPayload => ({
          ...toAgentPayload(current, { title: stored?.title }),
          waitingOn: agentManager.getAgentWaitingOn(agentId),
          localWaitingOn: agentManager.getAgentLocalWaitingOn(agentId),
        });
        const handleStreamEvent = (streamEvent: AgentStreamEvent) => {
          if (
            streamEvent.type === "timeline" &&
            streamEvent.item.type === "tool_call" &&
            !streamEvent.item.agentMessage
          ) {
            // Forward tool calls synchronously so they cannot reorder behind async message reads.
            onStreamEvent?.(streamEvent);
            return;
          }
          if (streamEvent.type === "turn_started") {
            onStreamEvent?.(streamEvent);
            updates = updates.then(() => handler(null, streamEvent)).catch(onError);
            return;
          }
          if (
            streamEvent.type !== "permission_requested" &&
            streamEvent.type !== "permission_resolved" &&
            !isTerminalTurnStreamEvent(streamEvent)
          ) {
            return;
          }
          const current = agentManager.getAgent(agentId);
          if (!current) return;
          const enrichedEvent =
            isTerminalTurnStreamEvent(streamEvent) &&
            !streamEvent.turnId &&
            current.lastSettledTurnId
              ? { ...streamEvent, turnId: current.lastSettledTurnId }
              : streamEvent;
          const capturedReport = isTerminalTurnStreamEvent(enrichedEvent)
            ? onStreamEvent?.(enrichedEvent)
            : undefined;
          publish(snapshotWithWaiting(current), enrichedEvent, capturedReport);
        };
        signal.throwIfAborted();
        const unsubscribe = agentManager.subscribe(
          (event) => {
            if (event.type === "agent_state") {
              if (event.agent.lifecycle === "running" || event.agent.lifecycle === "initializing") {
                publish(snapshotWithWaiting(event.agent));
              } else if (event.agent.lifecycle === "error") {
                const syntheticFailure: AgentStreamEvent = {
                  type: "turn_failed",
                  provider: event.agent.provider,
                  error: event.agent.lastError ?? "",
                  ...(event.agent.lastSettledTurnId
                    ? { turnId: event.agent.lastSettledTurnId }
                    : {}),
                };
                publish(
                  snapshotWithWaiting(event.agent),
                  syntheticFailure,
                  onStreamEvent?.(syntheticFailure),
                );
              }
              return;
            }
            if (event.type === "background_work" || event.type === "waiting_on") {
              const current = agentManager.getAgent(agentId);
              if (!current) return;
              publish(snapshotWithWaiting(current), {
                type: "background_work",
                provider: current.provider,
                items:
                  event.type === "background_work"
                    ? event.items
                    : agentManager.listAgentBackgroundWork(agentId),
              });
              return;
            }
            if (event.type === "agent_stream") {
              handleStreamEvent(event.event);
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

  async function readInitialLocal(
    agentId: string,
    signal: AbortSignal,
  ): Promise<SubscriptionObservationEvent | null> {
    await input.waitForResume(agentId, signal);
    signal.throwIfAborted();
    const live = agentManager.getAgent(agentId);
    const stored = await agentStorage.get(agentId);
    if (!live && !stored) {
      return {
        kind: "outcome",
        status: "idle",
        final: null,
        lastMessage: null,
        error: null,
        fromInitial: true,
      };
    }
    const waitingOn = agentManager.getAgentWaitingOn(agentId);
    const snapshot: AgentSnapshotPayload = live
      ? { ...toAgentPayload(live, { title: stored?.title }), waitingOn }
      : buildStoredAgentPayload(
          stored!,
          [stored!.provider],
          (provider, own) => agentManager.effectiveOptionsFor(provider, own),
          agentManager.getAgentBackgroundWorkSummary(agentId),
          waitingOn,
        );
    const lastMessage = await agentManager.getLastAssistantMessage(agentId);
    if (live && live.pendingPermissions.size > 0) {
      return { kind: "permission", snapshot, lastMessage };
    }
    if (
      (live && (live.lifecycle === "running" || live.lifecycle === "initializing")) ||
      agentManager.hasInFlightRun(agentId) ||
      waitingOn > 0 ||
      agentManager.hasPendingWakeup(agentId) ||
      input.messages().hasPending(agentId)
    ) {
      return { kind: "activity", snapshot };
    }
    const turnId = live?.lastSettledTurnId ?? stored?.lastSettledTurnId ?? undefined;
    return {
      kind: "outcome",
      status: snapshot.status === "error" ? "error" : "idle",
      final: snapshot,
      lastMessage,
      error: snapshot.lastError ?? null,
      turnId,
      fromInitial: true,
    };
  }

  return {
    open: (record, signal, reportTracker) =>
      openSubscriptionObservation({
        resolver,
        record,
        signal,
        reportTracker,
        holdPermissionNotices: input.holdPermissionNotices,
        readInitial:
          record.targetServerId === null
            ? (lifetime) => readInitialLocal(record.targetAgentId, lifetime)
            : undefined,
      }),

    hasLocalRootWork(agentId, excludedNotificationFrom) {
      if (agentManager.hasInFlightRun(agentId)) {
        if (
          !excludedNotificationFrom ||
          !agentManager.isRunTriggeredOnlyByNotificationFrom(agentId, excludedNotificationFrom)
        ) {
          return true;
        }
      }
      if (countedBackgroundWork(agentManager.getAgentBackgroundWorkSummary(agentId)) > 0) {
        return true;
      }
      if (agentManager.hasPendingWakeup(agentId)) {
        return true;
      }
      if (agentManager.hasPendingPermissions(agentId)) {
        return true;
      }
      if (
        input.messages().hasPending(agentId, {
          excludeNotificationFrom: excludedNotificationFrom,
        })
      ) {
        return true;
      }
      return false;
    },

    wasTurnTriggeredOnlyByNotificationFrom(targetAgentId, turnId, subscriberAgentId) {
      if (!turnId) return false;
      return agentManager.wasTurnTriggeredOnlyByNotificationFrom(
        targetAgentId,
        turnId,
        subscriberAgentId,
      );
    },

    async getLocalTargetInfo(agentId) {
      const live = agentManager.getAgent(agentId);
      const stored = await agentStorage.get(agentId);
      if (!live && !stored) return null;
      const status = live ? live.lifecycle : (stored!.lastStatus ?? "closed");
      return {
        title: resolveAgentTitle(stored, live),
        status,
        waitingOn: agentManager.getAgentWaitingOn(agentId),
        archived: Boolean(stored?.archivedAt),
        lastSettledTurnId: live?.lastSettledTurnId ?? stored?.lastSettledTurnId ?? null,
      };
    },

    subscribeLocalActivity(listener) {
      const unsubManager = agentManager.subscribe(
        (event) => {
          if (event.type === "agent_state") {
            listener(event.agent.id);
          } else if (event.type === "background_work" || event.type === "waiting_on") {
            listener(event.agentId, "settled");
          } else if (
            event.type === "agent_stream" &&
            (event.event.type === "turn_completed" ||
              event.event.type === "turn_failed" ||
              event.event.type === "turn_canceled")
          ) {
            listener(event.agentId, "settled");
          } else if (
            event.type === "agent_stream" &&
            (event.event.type === "turn_started" ||
              event.event.type === "permission_requested" ||
              event.event.type === "permission_resolved")
          ) {
            listener(event.agentId);
          }
        },
        { replayState: false, includeInternal: true },
      );
      return unsubManager;
    },
  };
}

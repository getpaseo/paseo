import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { countedBackgroundWork } from "@getpaseo/protocol/agent-state-bucket";
import type { Logger } from "pino";
import type { AgentManager } from "../../agent-manager.js";
import type { AgentStorage } from "../../agent-storage.js";
import { type AgentProjector, resolveAgentTitle, toAgentPayload } from "../../agent-projections.js";
import {
  isTerminalTurnStreamEvent,
  isWorkToolCallEvent,
  type AgentStreamEvent,
} from "../../agent-sdk-types.js";
import { createHostObservationResolver, type ToolHosts } from "../../host-operations/index.js";
import type { SubscriptionMessages, SubscriptionObservation } from "../index.js";
import { openSubscriptionObservation } from "./observation-stream.js";

export function createSubscriptionObservation(input: {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  agentProjector: AgentProjector;
  /** A target chosen for restart recovery reports its state only after its resume was sent. */
  waitForResume(agentId: string, signal: AbortSignal): Promise<void>;
  messages(): SubscriptionMessages;
  hosts(): ToolHosts;
  serverId: string;
  logger: Logger;
  /** Whether a plugin may answer permissions, so subscribers are told only after a grace period. */
  holdPermissionNotices?: () => boolean;
}): SubscriptionObservation {
  const { agentManager, agentStorage, agentProjector } = input;
  const resolver = createHostObservationResolver({
    serverId: input.serverId,
    hosts: input.hosts,
    local: {
      async observe(agentId, handler, signal) {
        await input.waitForResume(agentId, signal);
        const stored = await agentStorage.get(agentId);
        signal.throwIfAborted();
        const snapshotWithWaiting = (
          current: NonNullable<ReturnType<AgentManager["getAgent"]>>,
        ): AgentSnapshotPayload => ({
          ...toAgentPayload(current, { title: stored?.title }),
          waitingOn: agentManager.getAgentWaitingOn(agentId),
          localWaitingOn: agentManager.getAgentLocalWaitingOn(agentId),
        });
        const readCurrent = (): AgentSnapshotPayload | null => {
          const live = agentManager.getAgent(agentId);
          if (!live && !stored) return null;
          const snapshot = live ? snapshotWithWaiting(live) : agentProjector.projectStored(stored!);
          const hasQueuedWork =
            agentManager.hasInFlightRun(agentId) ||
            agentManager.hasPendingWakeup(agentId) ||
            input.messages().hasPending(agentId);
          return hasQueuedWork ? { ...snapshot, status: "running" } : snapshot;
        };
        const handleStreamEvent = (streamEvent: AgentStreamEvent) => {
          if (streamEvent.type === "turn_started" || isWorkToolCallEvent(streamEvent)) {
            handler(null, streamEvent);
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
          handler(snapshotWithWaiting(current), streamEvent);
        };
        const unsubscribe = agentManager.subscribe(
          (event) => {
            if (event.type === "agent_state") {
              if (event.agent.lifecycle === "running" || event.agent.lifecycle === "initializing") {
                handler(snapshotWithWaiting(event.agent));
              } else if (event.agent.lifecycle === "error") {
                handler(snapshotWithWaiting(event.agent), {
                  type: "turn_failed",
                  provider: event.agent.provider,
                  error: event.agent.lastError ?? "",
                });
              }
              return;
            }
            if (event.type === "background_work" || event.type === "waiting_on") {
              const current = agentManager.getAgent(agentId);
              if (!current) return;
              handler(snapshotWithWaiting(current), {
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
        return {
          current: readCurrent(),
          // A turn the provider did not name has no ID on its rows, so its reply is the latest one.
          readTurnReply: async (turnId) =>
            (turnId && (await agentManager.getLastAssistantMessage(agentId, turnId))) ||
            agentManager.getLastAssistantMessage(agentId),
          release: async () => {
            signal.removeEventListener("abort", stop);
            unsubscribe();
          },
        };
      },
    },
  });

  return {
    open: (record, signal, reportTracker) =>
      openSubscriptionObservation({
        resolver,
        record,
        signal,
        reportTracker,
        holdPermissionNotices: input.holdPermissionNotices,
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
          } else if (event.type === "agent_stream" && isTerminalTurnStreamEvent(event.event)) {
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

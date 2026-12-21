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
import {
  isReportAffectingToolCallStreamEvent,
  isTerminalTurnStreamEvent,
  type AgentStreamEvent,
} from "../../agent-sdk-types.js";
import { createHostObservationResolver, type ToolHosts } from "../../host-operations/index.js";
import type { SubscriptionMessages, SubscriptionObservation } from "../index.js";
import { openSubscriptionObservation } from "./observation-stream.js";

export type SubscriptionObservationAgentManager = Pick<
  AgentManager,
  | "getAgent"
  | "getAgentWaitingOn"
  | "getAgentLocalWaitingOn"
  | "effectiveOptionsFor"
  | "getAgentBackgroundWorkSummary"
  | "getLastAssistantMessage"
  | "subscribe"
  | "listAgentBackgroundWork"
  | "hasInFlightRun"
  | "hasPendingWakeup"
  | "isRunTriggeredOnlyByNotificationFrom"
  | "hasPendingPermissions"
  | "wasTurnTriggeredOnlyByNotificationFrom"
>;

export type SubscriptionObservationAgentStorage = Pick<AgentStorage, "get">;

export function createSubscriptionObservation(input: {
  agentManager: SubscriptionObservationAgentManager;
  agentStorage: SubscriptionObservationAgentStorage;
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

  async function readCurrentLocal(agentId: string): Promise<AgentSnapshotPayload | null> {
    const stored = await agentStorage.get(agentId);
    const live = agentManager.getAgent(agentId);
    if (!live && !stored) return null;
    const waitingOn = agentManager.getAgentWaitingOn(agentId);
    const localWaitingOn = agentManager.getAgentLocalWaitingOn(agentId);
    if (live) {
      return {
        ...toAgentPayload(live, { title: stored?.title }),
        waitingOn,
        localWaitingOn,
      };
    }
    return {
      ...buildStoredAgentPayload(
        stored!,
        [stored!.provider],
        (provider, own) => agentManager.effectiveOptionsFor(provider, own),
        agentManager.getAgentBackgroundWorkSummary(agentId),
        waitingOn,
      ),
      localWaitingOn,
    };
  }

  const resolver = createHostObservationResolver({
    serverId: input.serverId,
    hosts: input.hosts,
    local: {
      async observe(agentId, handler, signal) {
        await input.waitForResume(agentId, signal);
        signal.throwIfAborted();
        const stored = await agentStorage.get(agentId);
        signal.throwIfAborted();
        const snapshotWithWaiting = (
          current: NonNullable<ReturnType<AgentManager["getAgent"]>>,
        ): AgentSnapshotPayload => ({
          ...toAgentPayload(current, { title: stored?.title }),
          waitingOn: agentManager.getAgentWaitingOn(agentId),
          localWaitingOn: agentManager.getAgentLocalWaitingOn(agentId),
        });
        const handleStreamEvent = (streamEvent: AgentStreamEvent) => {
          if (isReportAffectingToolCallStreamEvent(streamEvent)) {
            handler(null, streamEvent);
            return;
          }
          if (streamEvent.type === "turn_started") {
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
          const enrichedEvent =
            isTerminalTurnStreamEvent(streamEvent) &&
            !streamEvent.turnId &&
            current.lastSettledTurnId
              ? { ...streamEvent, turnId: current.lastSettledTurnId }
              : streamEvent;
          handler(snapshotWithWaiting(current), enrichedEvent);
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
                  ...(event.agent.lastSettledTurnId
                    ? { turnId: event.agent.lastSettledTurnId }
                    : {}),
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
        const release = async () => {
          signal.removeEventListener("abort", stop);
          unsubscribe();
        };
        try {
          const current = await readCurrentLocal(agentId);
          signal.throwIfAborted();
          return {
            current,
            readTurnReply: async (turnId, readSignal) => {
              AbortSignal.any([signal, readSignal]).throwIfAborted();
              return agentManager.getLastAssistantMessage(agentId, turnId ?? undefined);
            },
            release,
          };
        } catch (error) {
          await release();
          throw error;
        }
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
        isInitialActive:
          record.targetServerId === null
            ? () =>
                agentManager.hasInFlightRun(record.targetAgentId) ||
                agentManager.hasPendingWakeup(record.targetAgentId) ||
                input.messages().hasPending(record.targetAgentId)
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
      const stored = await agentStorage.get(agentId);
      const live = agentManager.getAgent(agentId);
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

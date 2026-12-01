import { NativeModule, requireNativeModule } from "expo";
import * as Notifications from "expo-notifications";
import { AppRegistry, AppState } from "react-native";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { buildAgentDeepLink } from "@getpaseo/protocol/agent-deep-link";
import { queryClient } from "@/data/query-client";
import { getCurrentNotificationPreferences } from "@/contexts/session-notifications";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { i18n } from "@/i18n/i18next";
import { createLiveUpdateFollow, type FollowNotification } from "./follow";

interface NativeNotification {
  id: string;
  title: string;
  text: string;
  shortText: string;
  url: string;
  channelName: string;
  staleText: string;
  stopText: string;
}

interface NativeFollowEvent {
  id: string;
  reason: string | null;
}

type NativeFollowEvents = Record<"onTick" | "onStopped", (event: NativeFollowEvent) => void>;

declare class LiveUpdatesModule extends NativeModule<NativeFollowEvents> {
  start(notification: NativeNotification): Promise<void>;
  update(notification: NativeNotification): Promise<void>;
  stop(id: string): Promise<void>;
}

const native = requireNativeModule<LiveUpdatesModule>("PaseoLiveUpdates");

function notification(input: FollowNotification): NativeNotification {
  const text = i18n.t(`liveUpdates.${input.status}`);
  return {
    id: input.id,
    title: input.agent.title || i18n.t("liveUpdates.task"),
    text,
    shortText: i18n.t(`liveUpdates.${input.status}Short`),
    url: buildAgentDeepLink(input.target),
    channelName: i18n.t("liveUpdates.channel"),
    staleText: i18n.t("liveUpdates.stale"),
    stopText: i18n.t("liveUpdates.stop"),
  };
}

export const liveUpdateFollow = createLiveUpdateFollow({
  async fetchAgent(target) {
    const client = getHostRuntimeStore().getClient(target.serverId);
    if (!client) throw new Error(i18n.t("common.errors.daemonClientDisconnected"));
    const result = await client.fetchAgent({ agentId: target.agentId, timeout: 8_000 });
    return result?.agent ?? null;
  },
  async start(input) {
    let permission = await Notifications.getPermissionsAsync();
    if (!permission.granted) permission = await Notifications.requestPermissionsAsync();
    if (!permission.granted) throw new Error(i18n.t("liveUpdates.permission"));
    if (liveUpdateFollow.getId() !== input.id) return;
    await native.start(notification(input));
  },
  update: (input) => native.update(notification(input)),
  stop: (id) => native.stop(id),
  allowed: () => getCurrentNotificationPreferences(queryClient).enabled,
  errorMessage: (error) => (error instanceof Error ? error.message : i18n.t("liveUpdates.failed")),
  endedMessage: () => i18n.t("liveUpdates.ended"),
  disabledMessage: () => i18n.t("liveUpdates.disabled"),
});

// Android pauses React Native timers after Home, including request timeouts and
// reconnect backoff. Keep those timers available only for the native follow lifetime.
AppRegistry.registerHeadlessTask(
  "PaseoLiveUpdates",
  () =>
    ({ id }: { id: string }) =>
      liveUpdateFollow.waitForStop(id),
);

// Owned for the JS module lifetime, not by a menu that unmounts when it closes.
native.addListener("onTick", ({ id }) => {
  void liveUpdateFollow.tick(id);
});
native.addListener("onStopped", ({ id, reason }) => {
  let error: string | null = null;
  if (reason === "expired") error = i18n.t("liveUpdates.expired");
  else if (reason === "permission") error = i18n.t("liveUpdates.permission");
  else if (reason) error = i18n.t("liveUpdates.failed");
  liveUpdateFollow.stopped(id, error);
});

let observedClient: DaemonClient | null = null;
let unsubscribe: (() => void) | null = null;
function bindUpdates() {
  const target = liveUpdateFollow.getSnapshot().target;
  const client = target ? getHostRuntimeStore().getClient(target.serverId) : null;
  if (observedClient === client) return;
  unsubscribe?.();
  observedClient = client;
  unsubscribe =
    client?.subscribeRawMessages((message) => {
      const current = liveUpdateFollow.getSnapshot().target;
      const id = liveUpdateFollow.getId();
      if (!current || !id) return;
      if (message.type === "agent_status" && message.payload.agentId === current.agentId) {
        void liveUpdateFollow.accept(id, message.payload.info);
      } else if (message.type === "agent_update") {
        const payload = message.payload;
        if (payload.kind === "upsert" && payload.agent.id === current.agentId) {
          void liveUpdateFollow.accept(id, payload.agent);
        }
        // A directory removal can merely mean leaving a filter, so reconcile with fetchAgent.
        if (payload.kind === "remove" && payload.agentId === current.agentId) {
          void liveUpdateFollow.tick(id);
        }
      }
    }) ?? null;
}
liveUpdateFollow.subscribe(bindUpdates);
getHostRuntimeStore().subscribeAll(bindUpdates);
queryClient.getQueryCache().subscribe(() => {
  if (!getCurrentNotificationPreferences(queryClient).enabled) void liveUpdateFollow.stop();
});
AppState.addEventListener("change", (state) => {
  const id = liveUpdateFollow.getId();
  if (state === "active" && id) void liveUpdateFollow.tick(id);
});

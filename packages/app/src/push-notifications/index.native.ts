import { Platform } from "react-native";
import { isFdroidBuild } from "@/constants/build-profile";
import { resolveSupportsPushNotifications } from "./internal/capability";
import { revokeSubscription, startSubscription } from "./internal/subscriptions";
import type { RevokePushNotificationsInput, StartPushNotificationsInput } from "./internal/types";

export const supportsPushNotifications = resolveSupportsPushNotifications(
  Platform.OS,
  isFdroidBuild,
);

export function startPushNotifications(input: StartPushNotificationsInput): () => void {
  return startSubscription(input);
}

export function revokePushNotifications(input: RevokePushNotificationsInput): Promise<void> {
  return revokeSubscription(input).catch((error) => {
    console.warn("[PushNotifications] Failed to remove local push subscription", error);
  });
}

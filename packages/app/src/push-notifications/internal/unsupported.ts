import type { RevokePushNotificationsInput, StartPushNotificationsInput } from "./types";

export const supportsPushNotifications = false;

export function startPushNotifications(_input: StartPushNotificationsInput): () => void {
  return () => undefined;
}

export async function revokePushNotifications(_input: RevokePushNotificationsInput): Promise<void> {
  // Push notifications are native-only. Web, Electron, and GPUI desktop do not register Expo tokens.
}

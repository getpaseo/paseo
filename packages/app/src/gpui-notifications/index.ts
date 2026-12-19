import type { OsNotificationSender } from "@/contexts/session-notifications";
import type { NotificationOpenSource, NotificationTap } from "@/notification-open";

/**
 * OS notifications on the GPUI desktop client.
 *
 * Owns how Paseo's notification payloads cross the `@react-native-gpui/notifications` boundary:
 * the permission prompt, the encoding of the open target, and what counts as a tap. The two
 * platform seams (`utils/os-notifications.gpui.ts`, `notification-open/source.gpui.ts`) bind this
 * to the real native module in `./native`; tests bind it to a fake.
 */

export type GpuiPermission = "granted" | "denied" | "notDetermined";

export interface GpuiShowRequest {
  id?: string;
  title?: string;
  body?: string;
  /** Strings handed back on the events of this notification. */
  data?: Record<string, string>;
}

export interface GpuiNotificationEvent {
  type: "press" | "action" | "dismiss" | "delivered";
  notification: GpuiShowRequest & { id: string };
}

/** The part of `@react-native-gpui/notifications` Paseo uses. */
export interface GpuiNotificationsApi {
  show(request: GpuiShowRequest): Promise<string>;
  getPermission(): Promise<GpuiPermission>;
  requestPermission(): Promise<GpuiPermission>;
  getInitialEvent(): Promise<GpuiNotificationEvent | null>;
  onEvent(listener: (event: GpuiNotificationEvent) => void): { remove: () => void };
}

type OsNotificationPayload = Parameters<OsNotificationSender>[0];

// The module hands back a flat string map and keeps it only while the app runs. The open target
// is nested and arbitrary JSON, so it travels as one string under this key.
const OPEN_TARGET_KEY = "payload";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeOpenTarget(
  data: Record<string, string> | undefined,
): Record<string, unknown> | undefined {
  const encoded = data?.[OPEN_TARGET_KEY];
  if (encoded === undefined) return undefined;
  try {
    const decoded: unknown = JSON.parse(encoded);
    return isPlainRecord(decoded) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

function toTap(event: GpuiNotificationEvent): NotificationTap {
  return { id: event.notification.id, data: decodeOpenTarget(event.notification.data) };
}

export function createGpuiNotifications(api: GpuiNotificationsApi) {
  let permissionRequest: Promise<boolean> | null = null;

  async function resolvePermission(): Promise<boolean> {
    const permission = await api.getPermission();
    if (permission === "notDetermined") {
      return (await api.requestPermission()) === "granted";
    }
    return permission === "granted";
  }

  // Sends and the startup request can race on the first launch; they share one prompt.
  function ensurePermission(): Promise<boolean> {
    permissionRequest ??= resolvePermission().finally(() => {
      permissionRequest = null;
    });
    return permissionRequest;
  }

  async function sendNotification(payload: OsNotificationPayload): Promise<boolean> {
    if (!(await ensurePermission())) {
      return false;
    }
    try {
      await api.show({
        title: payload.title,
        body: payload.body,
        data: payload.data ? { [OPEN_TARGET_KEY]: JSON.stringify(payload.data) } : undefined,
      });
      return true;
    } catch (error) {
      console.warn("[GpuiNotifications] Failed to show notification", error);
      return false;
    }
  }

  function createOpenSource(): NotificationOpenSource {
    return {
      subscribe(onTap) {
        const subscription = api.onEvent((event) => {
          if (event.type === "press") onTap(toTap(event));
        });
        return () => subscription.remove();
      },
      async takeLaunchTap() {
        const event = await api.getInitialEvent();
        return event?.type === "press" ? toTap(event) : null;
      },
      // `getInitialEvent` hands the launch tap over once; nothing is left to clear.
      acknowledge() {},
    };
  }

  return { ensurePermission, sendNotification, createOpenSource };
}

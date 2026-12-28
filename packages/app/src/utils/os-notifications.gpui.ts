import { gpuiNotifications } from "@/gpui-notifications/native";
import type * as OsNotifications from "./os-notifications";

export const ensureOsNotificationPermission: typeof OsNotifications.ensureOsNotificationPermission =
  gpuiNotifications.ensurePermission;

export const sendOsNotification: typeof OsNotifications.sendOsNotification =
  gpuiNotifications.sendNotification;

import { gpuiNotifications } from "@/gpui-notifications/native";
import type * as Source from "./source";

export const createNotificationOpenSource: typeof Source.createNotificationOpenSource =
  gpuiNotifications.createOpenSource;

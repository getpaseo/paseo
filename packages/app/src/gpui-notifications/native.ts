import { createGpuiNotifications, type GpuiNotificationsApi } from "./index";

// Only the GPUI Metro build can resolve this package: it is installed in `packages/app/gpui`, not
// in the app's own `node_modules`, so it is required here instead of imported. Only
// `*.gpui.ts` seams import this file, so no other platform bundles it.
const nativeModule: { default: GpuiNotificationsApi } = require("@react-native-gpui/notifications");

export const gpuiNotifications = createGpuiNotifications(nativeModule.default);

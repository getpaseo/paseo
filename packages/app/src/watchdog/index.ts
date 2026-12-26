import { requireOptionalNativeModule } from "expo-modules-core";
import Constants from "expo-constants";
import { resolveAppVersion } from "@/utils/app-version";
import { createRecorder, type NativeRecorder } from "./internal/recorder";

const native =
  Constants.expoConfig?.extra?.watchdogBuild === true
    ? requireOptionalNativeModule<NativeRecorder>("PaseoNativeTrace")
    : null;
export const watchdog = native
  ? createRecorder(
      native,
      {
        version: resolveAppVersion() ?? "unknown",
        revision: String(Constants.expoConfig?.extra?.diagnosticRevision ?? "unknown"),
        builtAt: String(Constants.expoConfig?.extra?.diagnosticBuildTime ?? "unknown"),
        // The native recorder exists on Android only, so this is the renderer it runs beside.
        reactProfiling: Constants.expoConfig?.extra?.androidReactProfiling === true,
      },
      () => performance.now(),
    )
  : null;
export type SwitchDiagnostics = NonNullable<typeof watchdog>["workspaceSwitch"];

export function startWatchdog(): void {
  watchdog?.start();
}

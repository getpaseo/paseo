import { isFdroidBuild } from "@/constants/build-profile";
import { isNative } from "@/constants/platform";
import { isElectronRuntime } from "@/desktop/host";
import type { AddHostCapabilities } from "./model";

/** What this build of the app can add a host with. F-Droid builds ship without the QR scanner. */
export function getAddHostCapabilities(): AddHostCapabilities {
  return { scan: isNative && !isFdroidBuild, ssh: isElectronRuntime() };
}

import { getIsElectron } from "@/constants/platform";
import { getDesktopHost } from "@/desktop/host";
import {
  resolveDesktopClientIdentity,
  resolveWebClientIdentity,
  type AppClientIdentity,
  type DesktopIdentityInput,
  type WebNavigatorUserAgentData,
} from "./client-info-parsers";

interface WebRuntimeEnv {
  desktop?: DesktopIdentityInput | null;
  userAgent?: string;
  userAgentData?: WebNavigatorUserAgentData;
}

function readNavigatorUserAgentData(): WebNavigatorUserAgentData | undefined {
  if (typeof navigator === "undefined") return undefined;
  const candidate = (navigator as Navigator & { userAgentData?: WebNavigatorUserAgentData })
    .userAgentData;
  return candidate && typeof candidate === "object" ? candidate : undefined;
}

function resolveDesktopInput(env?: WebRuntimeEnv): DesktopIdentityInput | null {
  if (env && "desktop" in env) {
    return env.desktop ?? null;
  }
  return getIsElectron() ? getDesktopHost() : null;
}

function resolveUserAgentInput(env?: WebRuntimeEnv): string | undefined {
  if (env && "userAgent" in env) {
    return env.userAgent;
  }
  return typeof navigator !== "undefined" ? navigator.userAgent : undefined;
}

export function resolveAppClientIdentity(env?: WebRuntimeEnv): AppClientIdentity {
  const desktop = resolveDesktopInput(env);
  if (desktop) {
    return resolveDesktopClientIdentity(desktop);
  }

  return resolveWebClientIdentity({
    userAgent: resolveUserAgentInput(env),
    userAgentData: env && "userAgentData" in env ? env.userAgentData : readNavigatorUserAgentData(),
  });
}

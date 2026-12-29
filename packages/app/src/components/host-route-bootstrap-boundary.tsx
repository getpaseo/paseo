import type { ReactNode } from "react";
import { useHostRuntimeBootstrapState } from "@/app/_layout";
import { resolveStartupNavigationReady } from "@/navigation/host-runtime-bootstrap";
import { useHostRegistryStatus } from "@/runtime/host-runtime";
import { StartupSplashScreen } from "@/screens/startup-splash-screen";

export function HostRouteBootstrapBoundary({
  children,
  allowDaemonError = false,
}: {
  children: ReactNode;
  /** Client-scoped routes (such as Settings) stay accessible when managed daemon startup fails. */
  allowDaemonError?: boolean;
}) {
  const bootstrapState = useHostRuntimeBootstrapState();
  const hostRegistryStatus = useHostRegistryStatus();

  const isStartupBlocked = allowDaemonError
    ? !resolveStartupNavigationReady({ startupBlocker: bootstrapState.startupBlocker })
    : bootstrapState.startupBlocker.kind !== "none";

  if (isStartupBlocked || hostRegistryStatus === "loading") {
    return <StartupSplashScreen bootstrapState={bootstrapState} />;
  }

  return children;
}

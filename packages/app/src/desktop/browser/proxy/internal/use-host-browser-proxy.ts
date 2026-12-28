import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getIsElectron } from "@/constants/platform";
import type { DesktopBrowserProxyStatus } from "@/desktop/host";
import { getBrowserProfilePartition } from "@/desktop/browser/profiles";
import { resolveBrowserRoutingMode, type BrowserRoutingMode } from "@/desktop/browser/store";
import { useHosts } from "@/runtime/host-runtime";
import { normalizeHostLabel } from "@/types/host-connection";
import {
  ensureHostBrowserProxy,
  getCachedBrowserProxyStatus,
  getHostBrowserRoutingSnapshot,
  installBrowserProxyRendererBridge,
  subscribeBrowserProxyStatus,
  subscribeHostBrowserRouting,
} from "./bridge";
import type { HostBrowserRouting } from "./classify";

export type BrowserProxyPaneState =
  | {
      kind: "ready";
      partition: string;
      isRemoteHost: boolean;
      effectiveRoutingMode: BrowserRoutingMode;
      hostLabel: string;
      proxyStatus: DesktopBrowserProxyStatus | null;
    }
  | {
      kind: "connecting";
      isRemoteHost: true;
      effectiveRoutingMode: "host";
      hostLabel: string;
      isReconnecting: boolean;
    }
  | {
      kind: "daemon_update_required";
      isRemoteHost: true;
      effectiveRoutingMode: "host";
      hostLabel: string;
    }
  | {
      kind: "host_offline";
      isRemoteHost: true;
      effectiveRoutingMode: "host";
      hostLabel: string;
    }
  | {
      kind: "proxy_error";
      isRemoteHost: true;
      effectiveRoutingMode: "host";
      hostLabel: string;
      message: string;
      retry: () => void;
    };

/** The profile's host partition, once main has bound its session to the host's SOCKS5 port. */
function readPreparedHostPartition(
  snapshot: ReturnType<typeof getCachedBrowserProxyStatus>,
  profileSlug: string,
): string | null {
  if (
    !snapshot ||
    snapshot.socksPort === null ||
    !Object.hasOwn(snapshot.profilePartitions, profileSlug)
  ) {
    return null;
  }
  return snapshot.profilePartitions[profileSlug] ?? null;
}

function resolveRemoteUnavailablePaneState(
  support: Exclude<Extract<HostBrowserRouting, { kind: "remote" }>["support"], "supported">,
  hostLabel: string,
  preparedPartition: string | null,
): BrowserProxyPaneState {
  // Once Electron main has verified and bound this profile's session to the host's
  // fixed SOCKS5 port, keep the webview mounted across transient host
  // disconnects/reconnects so SPA state, forms, scroll, and DevTools survive.
  // Requests still fail closed at the local SOCKS5 listener while the tunnel is down.
  const isTransientDisconnect = support === "host_connecting" || support === "host_offline";
  if (isTransientDisconnect && preparedPartition) {
    return {
      kind: "ready",
      partition: preparedPartition,
      isRemoteHost: true,
      effectiveRoutingMode: "host",
      hostLabel,
      proxyStatus: "reconnecting",
    };
  }
  if (support === "host_connecting") {
    return {
      kind: "connecting",
      isRemoteHost: true,
      effectiveRoutingMode: "host",
      hostLabel,
      isReconnecting: false,
    };
  }
  return {
    kind: support,
    isRemoteHost: true,
    effectiveRoutingMode: "host",
    hostLabel,
  };
}

function resolvePreparedHostPaneStatus(
  status: DesktopBrowserProxyStatus,
): DesktopBrowserProxyStatus {
  if (status === "ready" || status === "error") {
    return status;
  }
  return "reconnecting";
}

export function resolveBrowserProxyPaneState(input: {
  routing: HostBrowserRouting;
  effectiveRoutingMode: BrowserRoutingMode;
  profileSlug: string;
  hostLabel: string;
  proxyStatusSnapshot: ReturnType<typeof getCachedBrowserProxyStatus>;
  ensureError: string | null;
  onRetry: () => void;
}): BrowserProxyPaneState {
  const {
    routing,
    effectiveRoutingMode,
    profileSlug,
    hostLabel,
    proxyStatusSnapshot,
    ensureError,
    onRetry,
  } = input;

  if (routing.kind === "local" || effectiveRoutingMode === "local") {
    return {
      kind: "ready",
      partition: getBrowserProfilePartition(profileSlug),
      isRemoteHost: routing.kind === "remote",
      effectiveRoutingMode: "local",
      hostLabel,
      proxyStatus: null,
    };
  }

  const preparedPartition = readPreparedHostPartition(proxyStatusSnapshot, profileSlug);
  if (routing.support !== "supported") {
    return resolveRemoteUnavailablePaneState(routing.support, hostLabel, preparedPartition);
  }

  // Once the profile's session is bound to the fixed-port SOCKS5 proxy, keep the
  // webview mounted even if a background poll (e.g. HMR) left the cached tunnel
  // status in "error" or "reconnecting" while the host reconnects.
  if (proxyStatusSnapshot && preparedPartition) {
    return {
      kind: "ready",
      partition: preparedPartition,
      isRemoteHost: true,
      effectiveRoutingMode: "host",
      hostLabel,
      proxyStatus: resolvePreparedHostPaneStatus(proxyStatusSnapshot.status),
    };
  }

  const errorMessage =
    ensureError ?? (proxyStatusSnapshot?.status === "error" ? proxyStatusSnapshot.error : null);
  if (errorMessage) {
    return {
      kind: "proxy_error",
      isRemoteHost: true,
      effectiveRoutingMode: "host",
      hostLabel,
      message: errorMessage,
      retry: onRetry,
    };
  }

  return {
    kind: "connecting",
    isRemoteHost: true,
    effectiveRoutingMode: "host",
    hostLabel,
    isReconnecting: false,
  };
}

export function useHostBrowserProxy(input: {
  serverId: string;
  routingMode?: BrowserRoutingMode;
  profileSlug: string;
}): BrowserProxyPaneState {
  const { serverId, routingMode, profileSlug } = input;
  const hosts = useHosts();
  const host = useMemo(
    () => hosts.find((entry) => entry.serverId === serverId) ?? null,
    [hosts, serverId],
  );
  const hostLabel = normalizeHostLabel(host?.label, serverId);
  const routing = useSyncExternalStore(
    useCallback((onChange) => subscribeHostBrowserRouting(serverId, onChange), [serverId]),
    () => getHostBrowserRoutingSnapshot(serverId),
    () => getHostBrowserRoutingSnapshot(serverId),
  );

  const proxyStatusSnapshot = useSyncExternalStore(
    useCallback((onChange) => subscribeBrowserProxyStatus(serverId, onChange), [serverId]),
    () => getCachedBrowserProxyStatus(serverId),
    () => getCachedBrowserProxyStatus(serverId),
  );

  const [retryCounter, setRetryCounter] = useState(0);
  // A retry replaces the host tunnel once. Later runs (another profile on the same host)
  // reuse the tunnel that other tabs on this host share.
  const reconnectedRetryRef = useRef(0);
  const [ensureError, setEnsureError] = useState<string | null>(null);

  const effectiveRoutingMode = resolveBrowserRoutingMode(
    { routingMode },
    routing.kind === "remote",
  );
  const supportedTarget =
    routing.kind === "remote" && routing.support === "supported" ? routing.target : null;
  const targetKey = supportedTarget ? JSON.stringify(supportedTarget) : null;

  const handleRetry = useCallback(() => {
    setEnsureError(null);
    setRetryCounter((count) => count + 1);
  }, []);

  useEffect(() => {
    if (!getIsElectron() || effectiveRoutingMode !== "host" || !supportedTarget) {
      setEnsureError(null);
      return;
    }

    let cancelled = false;
    installBrowserProxyRendererBridge();
    setEnsureError(null);

    const forceReconnect = retryCounter > reconnectedRetryRef.current;
    reconnectedRetryRef.current = retryCounter;
    void ensureHostBrowserProxy({
      serverId,
      target: supportedTarget,
      profileSlug,
      forceReconnect,
    })
      .then((snapshot) => {
        if (cancelled) return undefined;
        if (!snapshot) {
          setEnsureError("Browser proxy bridge is unavailable.");
        } else if (snapshot.status === "error") {
          setEnsureError(snapshot.error ?? "Unable to connect browser proxy.");
        }
        return undefined;
      })
      .catch((error) => {
        if (cancelled) return;
        setEnsureError(error instanceof Error ? error.message : String(error));
      });

    return () => {
      cancelled = true;
    };
    // targetKey serializes supportedTarget deterministically.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveRoutingMode, profileSlug, retryCounter, serverId, targetKey]);

  return resolveBrowserProxyPaneState({
    routing,
    effectiveRoutingMode,
    profileSlug,
    hostLabel,
    proxyStatusSnapshot,
    ensureError,
    onRetry: handleRetry,
  });
}

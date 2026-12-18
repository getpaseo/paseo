import { useEffect, useState } from "react";
import {
  isPaseoInternalLinkTarget,
  type PaseoInternalLinkTarget,
} from "@getpaseo/protocol/internal-link";
import { useToast } from "@/contexts/toast-context";
import { listenToDesktopEvent } from "@/desktop/electron/events";
import { getDesktopHost } from "@/desktop/host";
import { useStableEvent } from "@/hooks/use-stable-event";
import { openInternalLink } from "@/navigation/open-internal-link";
import { useHostRegistryLoaded } from "@/runtime/host-runtime";
import { openPaseoDeepLink } from "@/utils/paseo-deep-link";

type DesktopNavigationEventPayload =
  | PaseoInternalLinkTarget
  | { serverId?: unknown; agentId?: unknown };

function normalizeDesktopNavigationPayload(
  payload: DesktopNavigationEventPayload | null | undefined,
): PaseoInternalLinkTarget | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  if (isPaseoInternalLinkTarget(payload)) {
    return payload;
  }
  // Legacy agent-only payloads from older desktop main processes omit `kind`.
  const record = payload as { kind?: unknown; serverId?: unknown; agentId?: unknown };
  if (record.kind !== undefined) {
    return null;
  }
  const legacyCandidate = {
    kind: "agent" as const,
    serverId: typeof record.serverId === "string" ? record.serverId.trim() : "",
    agentId: typeof record.agentId === "string" ? record.agentId.trim() : "",
  };
  return isPaseoInternalLinkTarget(legacyCandidate) ? legacyCandidate : null;
}

export function AgentNavigationListener() {
  const toast = useToast();
  const hostRegistryLoaded = useHostRegistryLoaded();
  const [bufferedTargets, setBufferedTargets] = useState<PaseoInternalLinkTarget[]>([]);

  const dispatchTarget = useStableEvent((target: PaseoInternalLinkTarget) => {
    if (target.kind === "route") {
      openInternalLink(target);
      return;
    }
    openPaseoDeepLink(target, { toast });
  });

  const openNavigation = useStableEvent((payload: DesktopNavigationEventPayload | null) => {
    const target = normalizeDesktopNavigationPayload(payload);
    if (!target) {
      return;
    }
    if (target.kind !== "route" && !hostRegistryLoaded) {
      setBufferedTargets((current) => [...current.slice(-7), target]);
      return;
    }
    dispatchTarget(target);
  });

  useEffect(() => {
    if (!hostRegistryLoaded || bufferedTargets.length === 0) {
      return;
    }
    const targets = bufferedTargets;
    setBufferedTargets([]);
    for (const target of targets) {
      dispatchTarget(target);
    }
  }, [bufferedTargets, dispatchTarget, hostRegistryLoaded]);

  useEffect(() => {
    if (!hostRegistryLoaded) {
      return;
    }
    const host = getDesktopHost();
    const ready = host?.agentNavigation?.ready;
    if (typeof host?.events?.on !== "function" || typeof ready !== "function") {
      return;
    }

    let disposed = false;
    let unlisten: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = async () => {
      let dispose: (() => void) | null = null;
      try {
        dispose = await listenToDesktopEvent<DesktopNavigationEventPayload>(
          "open-agent",
          openNavigation,
        );
        if (disposed) {
          dispose();
          return;
        }
        unlisten = dispose;
        const pending = await ready();
        if (!disposed && pending) {
          openNavigation(pending);
        }
      } catch {
        dispose?.();
        if (unlisten === dispose) {
          unlisten = null;
        }
        if (!disposed) {
          retryTimer = setTimeout(() => void connect(), 1_000);
        }
      }
    };

    void connect();

    return () => {
      disposed = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
      }
      unlisten?.();
    };
  }, [hostRegistryLoaded, openNavigation]);

  return null;
}

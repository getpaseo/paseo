import { useEffect } from "react";
import {
  isPaseoInternalLinkTarget,
  type PaseoInternalLinkTarget,
} from "@getpaseo/protocol/internal-link";
import { listenToDesktopEvent } from "@/desktop/electron/events";
import { getDesktopHost } from "@/desktop/host";
import { waitForPluginInstallation } from "@/plugins/installation-lookup";
import { pluginRegistry } from "@/plugins/registry";
import { openInternalLink } from "@/navigation/open-internal-link";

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
  if ("kind" in payload) return null;
  const serverId = typeof payload.serverId === "string" ? payload.serverId.trim() : "";
  const agentId = typeof payload.agentId === "string" ? payload.agentId.trim() : "";
  if (!serverId || !agentId) {
    return null;
  }
  return { kind: "agent", serverId, agentId };
}

export function AgentNavigationListener() {
  useEffect(() => {
    const host = getDesktopHost();
    const ready = host?.agentNavigation?.ready;
    if (typeof host?.events?.on !== "function" || typeof ready !== "function") {
      return;
    }

    let disposed = false;
    let unlisten: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    let latest: PaseoInternalLinkTarget | null = null;
    const openNavigation = async (payload: DesktopNavigationEventPayload | null) => {
      const target = normalizeDesktopNavigationPayload(payload);
      if (!target) return;
      latest = target;
      // The renderer can be ready before the host's first plugin catalog arrives.
      if (target.kind === "plugin-surface") {
        await waitForPluginInstallation(pluginRegistry, target.serverId, target.pluginId);
      }
      if (!disposed && latest === target) openInternalLink(target);
    };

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
        if (!disposed && !latest && pending) {
          void openNavigation(pending);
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
  }, []);

  return null;
}

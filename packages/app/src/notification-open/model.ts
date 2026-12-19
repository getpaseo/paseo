import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { PluginNotificationOpenTarget } from "@getpaseo/protocol/messages";
import { buildHostRootRoute } from "@/utils/host-routes";
import type { NotificationOpenSource, NotificationTap } from "./source";

export const WEB_NOTIFICATION_CLICK_EVENT = "paseo:web-notification-click";

export type NotificationOpenTarget =
  | { kind: "agent"; serverId: string; agentId: string }
  | { kind: "terminal"; serverId: string; workspaceId: string; terminalId: string }
  | {
      kind: "plugin";
      serverId: string;
      pluginId: string;
      notificationId: string;
      open?: PluginNotificationOpenTarget;
      data?: Record<string, JsonValue>;
    }
  | { kind: "host"; serverId: string };

function readId(data: object, key: string): string {
  const value: unknown = Reflect.get(data, key);
  return typeof value === "string" ? value.trim() : "";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePluginOpenTarget(raw: unknown): PluginNotificationOpenTarget | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const type = readId(raw, "type");
  if (type === "agent") {
    const agentId = readId(raw, "agentId");
    return agentId ? { type: "agent", agentId } : undefined;
  }
  if (type === "workspace") {
    const workspaceId = readId(raw, "workspaceId");
    return workspaceId ? { type: "workspace", workspaceId } : undefined;
  }
  if (type === "screen") {
    const screenId = readId(raw, "screenId");
    if (!screenId) return undefined;
    const rawParams = Reflect.get(raw, "params");
    if (rawParams === undefined) {
      return { type: "screen", screenId };
    }
    if (!isPlainRecord(rawParams)) return undefined;
    const params: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawParams)) {
      if (!key.trim() || typeof value !== "string") return undefined;
      params[key] = value;
    }
    return { type: "screen", screenId, params };
  }
  return undefined;
}

export function parseNotificationOpenTarget(data: unknown): NotificationOpenTarget | null {
  if (!isPlainRecord(data)) return null;
  const serverId = readId(data, "serverId");
  if (!serverId) return null;
  if (readId(data, "kind") === "plugin") {
    const pluginId = readId(data, "pluginId");
    const notificationId = readId(data, "notificationId");
    if (!pluginId || !notificationId) return null;
    const open = parsePluginOpenTarget(Reflect.get(data, "open"));
    const rawData = Reflect.get(data, "data");
    const payloadData = isPlainRecord(rawData) ? (rawData as Record<string, JsonValue>) : undefined;
    return {
      kind: "plugin",
      serverId,
      pluginId,
      notificationId,
      ...(open ? { open } : {}),
      ...(payloadData ? { data: payloadData } : {}),
    };
  }
  const workspaceId = readId(data, "workspaceId");
  const terminalId = readId(data, "terminalId");
  if (workspaceId && terminalId) return { kind: "terminal", serverId, workspaceId, terminalId };
  const agentId = readId(data, "agentId");
  if (agentId) return { kind: "agent", serverId, agentId };
  return { kind: "host", serverId };
}

interface NotificationOpenRouterDeps {
  source: NotificationOpenSource;
  openAgent: (target: { serverId: string; agentId: string }) => void;
  openRoute: (route: string) => void;
  openTerminal: (target: Extract<NotificationOpenTarget, { kind: "terminal" }>) => void;
  openPlugin?: (
    target: Extract<NotificationOpenTarget, { kind: "plugin" }>,
  ) => void | Promise<void>;
  whenReadyToNavigate: () => Promise<void>;
}

const MAX_HANDLED_TAP_IDS = 200;

export function createNotificationOpenRouter(deps: NotificationOpenRouterDeps) {
  const handledIds = new Set<string>();
  const pendingIds = new Set<string>();
  const tapQueue: NotificationTap[] = [];
  let isDraining = false;
  let launchTaken = false;

  function rememberHandledId(id: string): void {
    handledIds.delete(id);
    handledIds.add(id);
    if (handledIds.size <= MAX_HANDLED_TAP_IDS) {
      return;
    }
    const oldest = handledIds.values().next().value;
    if (oldest !== undefined) {
      handledIds.delete(oldest);
    }
  }

  async function dispatchTap(tap: NotificationTap): Promise<void> {
    await deps.whenReadyToNavigate();
    const target = parseNotificationOpenTarget(tap.data);
    if (target?.kind === "agent") {
      deps.openAgent({ serverId: target.serverId, agentId: target.agentId });
    } else if (target?.kind === "terminal") {
      deps.openTerminal(target);
    } else if (target?.kind === "plugin") {
      if (deps.openPlugin) {
        await deps.openPlugin(target);
      } else {
        deps.openRoute(buildHostRootRoute(target.serverId));
      }
    } else if (target?.kind === "host") {
      deps.openRoute(buildHostRootRoute(target.serverId));
    }
  }

  async function processTap(tap: NotificationTap): Promise<void> {
    try {
      await dispatchTap(tap);
    } catch (error) {
      console.warn("[NotificationOpen] Failed to handle notification tap", {
        tapId: tap.id,
        error,
      });
    } finally {
      pendingIds.delete(tap.id);
      rememberHandledId(tap.id);
      try {
        deps.source.acknowledge(tap);
      } catch (error) {
        console.warn("[NotificationOpen] Failed to acknowledge notification tap", {
          tapId: tap.id,
          error,
        });
      }
    }
  }

  async function drainTapQueue(): Promise<void> {
    try {
      while (tapQueue.length > 0) {
        const tap = tapQueue.shift()!;
        await processTap(tap);
      }
    } finally {
      isDraining = false;
      if (tapQueue.length > 0) {
        startDraining();
      }
    }
  }

  function startDraining(): void {
    if (isDraining) {
      return;
    }
    isDraining = true;
    void drainTapQueue().catch((error) => {
      console.warn("[NotificationOpen] Failed to drain notification tap queue", error);
    });
  }

  function receive(tap: NotificationTap): void {
    if (handledIds.has(tap.id) || pendingIds.has(tap.id)) {
      return;
    }
    pendingIds.add(tap.id);
    tapQueue.push(tap);
    startDraining();
  }

  return {
    start() {
      const unsubscribe = deps.source.subscribe((tap) => {
        receive(tap);
      });
      if (!launchTaken) {
        launchTaken = true;
        void deps.source
          .takeLaunchTap()
          .then((tap) => (tap ? receive(tap) : undefined))
          .catch((error) => {
            console.warn("[NotificationOpen] Failed to read launch notification tap", error);
          });
      }
      return unsubscribe;
    },
  };
}

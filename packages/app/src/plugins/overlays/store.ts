import { Platform } from "react-native";
import type { ComponentType } from "react";
import type { PluginOverlayHandle, PluginOverlayProps } from "@getpaseo/plugin/client";
import { IOS_TEARDOWN_GRACE_MS } from "@/components/ui/menu/menu-context";

export interface PluginOverlayEntry {
  key: number;
  serverId: string;
  pluginId: string;
  Component: ComponentType<PluginOverlayProps>;
  close(): void;
}

export interface PluginOverlayRequest {
  serverId: string;
  pluginId: string;
  Component: ComponentType<PluginOverlayProps>;
}

export type PluginOverlaySchedule = (mount: () => void) => () => void;

export function createPluginOverlayStore(schedule: PluginOverlaySchedule) {
  let entries: readonly PluginOverlayEntry[] = [];
  let nextKey = 0;
  const listeners = new Set<() => void>();
  const publish = (next: readonly PluginOverlayEntry[]) => {
    entries = next;
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => entries,
    open(request: PluginOverlayRequest): PluginOverlayHandle {
      const c = request.Component as unknown;
      if (typeof c !== "function" && !(typeof c === "object" && c !== null && "$$typeof" in c)) {
        throw new Error("Plugin overlay needs a component");
      }
      const key = ++nextKey;
      let closed = false;
      function close(): void {
        if (closed) return;
        closed = true;
        cancel();
        if (entries.some((e) => e.key === key)) publish(entries.filter((e) => e.key !== key));
      }
      const cancel = schedule(() => {
        if (!closed) publish([...entries, { key, ...request, close }]);
      });
      return { close };
    },
  };
}

export const pluginOverlayStore = createPluginOverlayStore((mount) => {
  if (Platform.OS === "ios") {
    const timer = setTimeout(mount, IOS_TEARDOWN_GRACE_MS);
    return () => clearTimeout(timer);
  }
  const frame = requestAnimationFrame(mount);
  return () => cancelAnimationFrame(frame);
});

import type { WebSocketRoute } from "@playwright/test";

/**
 * The browser sockets of one routed daemon, which a reconnect test can take away and let back.
 * Every `routeWebSocket` helper that offers that goes through here.
 */
export function createDroppableSockets() {
  const open = new Set<WebSocketRoute>();
  let accepting = true;
  let blockedCount = 0;
  let blockedCountAtDrop = 0;
  const blockedWaiters = new Set<() => void>();

  return {
    /** Takes a new socket. While dropped it is closed instead, and the route must leave it alone. */
    admit(ws: WebSocketRoute): boolean {
      if (accepting) {
        open.add(ws);
        return true;
      }
      blockedCount += 1;
      for (const resolve of blockedWaiters) resolve();
      blockedWaiters.clear();
      void ws.close({ code: 1008, reason: "Blocked by reconnect test." });
      return false;
    },
    /** For a socket that closed some other way. */
    forget(ws: WebSocketRoute): void {
      open.delete(ws);
    },
    isDropped: (): boolean => !accepting,
    /** Closes the open sockets and refuses new ones until `restore`. */
    async drop(): Promise<void> {
      blockedCountAtDrop = blockedCount;
      accepting = false;
      const sockets = [...open];
      open.clear();
      await Promise.all(
        sockets.map((ws) =>
          // A socket already closing on its own is as dropped as this asks.
          ws.close({ code: 1008, reason: "Dropped by reconnect test." }).catch(() => undefined),
        ),
      );
    },
    /** Resolves once the app has tried to connect since `drop`, so it knows the host is away. */
    async waitForBlockedConnection(): Promise<void> {
      if (blockedCount > blockedCountAtDrop) return;
      await new Promise<void>((resolve) => blockedWaiters.add(resolve));
    },
    restore(): void {
      accepting = true;
    },
  };
}

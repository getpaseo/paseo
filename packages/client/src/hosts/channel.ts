import { MAX_HOST_CHANNEL_FRAME_BYTES } from "@getpaseo/protocol/binary-frames/host-route";
import type { DaemonClientCore } from "../daemon-client-core.js";
import type { DaemonTransportFactory } from "../daemon-client-transport-types.js";

export function createHostChannelTransport(
  origin: DaemonClientCore,
  serverId: string,
  scopeId: string,
  initialRouteId: string | null,
  link = false,
): DaemonTransportFactory {
  let first: string | null = initialRouteId;
  return () => {
    const opens = new Set<() => void>();
    const closes = new Set<(event?: unknown) => void>();
    const messages = new Set<(data: unknown, binary: boolean) => void | Promise<void>>();
    const errors = new Set<(error: unknown) => void>();
    let routeId: string | null = null;
    let closed = false;
    const cleanups: (() => void)[] = [];
    let flowControl = false;
    let receivedFrames = 0;
    const close = (error?: unknown) => {
      if (closed) return;
      closed = true;
      if (error instanceof Error) Object.assign(error, { serverId });
      for (const cleanup of cleanups) cleanup();
      try {
        if (routeId) origin.closeHostRoute(routeId);
        else origin.cancelHostRoute(scopeId);
      } catch {
        /* Transport already closed. */
      }
      if (error) for (const handler of errors) handler(error);
      for (const handler of closes) handler(error);
    };
    const deliver = (data: unknown, binary: boolean) => {
      if (closed) return;
      const sequence = ++receivedFrames;
      try {
        const deliveries = [...messages].map(async (handler) => {
          await handler(data, binary);
        });
        void Promise.all(deliveries)
          .then(async () => {
            if (flowControl && !closed && routeId)
              await origin.acknowledgeHostLink(routeId, sequence);
            return undefined;
          })
          .catch(close);
      } catch (error) {
        close(error);
      }
    };
    cleanups.push(
      origin.subscribeRawMessages((message) => {
        if (message.type === "hosts.route.frame" && message.payload.subscriptionId === routeId) {
          deliver(message.payload.data, false);
        }
        if (message.type === "hosts.route.closed" && message.payload.subscriptionId === routeId)
          close(
            Object.assign(new Error(message.payload.message), {
              code: message.payload.code,
              serverId,
            }),
          );
      }),
    );
    cleanups.push(
      origin.subscribeHostFrames((frame) => {
        if (frame.routeId === routeId) deliver(frame.payload, true);
      }),
    );
    cleanups.push(
      origin.subscribeConnectionStatus((connectionState) => {
        // The initial status arrives before the client installs transport handlers.
        if (connectionState.status !== "connected") queueMicrotask(close);
      }),
    );
    let opening: Promise<string>;
    if (first) opening = Promise.resolve(first);
    else if (link) {
      opening = origin.openHostLink(scopeId, { flowControl: true }).then((opened) => {
        // COMPAT(hostLinkFlowControl): added after v0.15.3 (#9109); remove after
        // 2027-05-08 once the daemon floor supports forwarding acknowledgments.
        // Older destinations omit flowControl and receive no acknowledgment messages.
        flowControl = opened.flowControl;
        return opened.routeId;
      });
    } else opening = origin.openHostRoute(serverId, scopeId);
    first = null;
    void opening
      .then((id) => {
        if (closed) {
          origin.closeHostRoute(id);
          return;
        }
        routeId = id;
        for (const handler of opens) handler();
        return undefined;
      })
      .catch(close);
    return {
      get supportsDrain() {
        return origin.supportsDrain;
      },
      get relayed() {
        return origin.isRelayed;
      },
      maxFrameBytes: MAX_HOST_CHANNEL_FRAME_BYTES,
      send(data) {
        if (closed || !routeId)
          throw Object.assign(new Error(`Host ${serverId} is offline`), {
            code: "host_offline",
            serverId,
          });
        return origin.sendHostFrame(
          routeId,
          typeof data === "string" || data instanceof Uint8Array ? data : new Uint8Array(data),
        );
      },
      close: () => close(),
      onOpen(handler) {
        opens.add(handler);
        return () => opens.delete(handler);
      },
      onClose(handler) {
        closes.add(handler);
        return () => closes.delete(handler);
      },
      onError(handler) {
        errors.add(handler);
        return () => errors.delete(handler);
      },
      onMessage(handler) {
        messages.add(handler);
        return () => messages.delete(handler);
      },
    };
  };
}

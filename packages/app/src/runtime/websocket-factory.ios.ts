import { nativeWebSocketFactory } from "@getpaseo/client/internal/daemon-client-websocket-transport";
import type { WebSocketFactory } from "@getpaseo/client/internal/daemon-client-transport-types";

export function withIpv6HandshakeHeaders(nativeFactory: WebSocketFactory): WebSocketFactory {
  const factory: WebSocketFactory = (url, options) => {
    const secure = url.startsWith("wss://[");
    if (!secure && !url.startsWith("ws://[")) return nativeFactory(url, options);

    // SocketRocket 0.7.1 drops IPv6 brackets from its default Host and Origin.
    // Request headers override those defaults. https://github.com/facebookincubator/SocketRocket/pull/522
    const { host } = new URL(url);
    const headers = { ...options?.headers };
    const names = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
    if (!names.has("host")) headers.Host = host;
    if (!names.has("origin")) headers.Origin = `${secure ? "https" : "http"}://${host}`;
    return nativeFactory(url, { ...options, headers });
  };
  factory.supportsDrain = nativeFactory.supportsDrain;
  return factory;
}

const iosWebSocketFactory = withIpv6HandshakeHeaders(nativeWebSocketFactory);

export function createAppWebSocketFactory(): WebSocketFactory {
  return iosWebSocketFactory;
}

export interface DaemonTransport {
  /** False when the underlying socket cannot report write drain. */
  supportsDrain?: boolean;
  maxFrameBytes?: number;
  /** True when bytes never leave this machine (loopback TCP, Unix socket, named pipe). */
  local?: boolean;
  /** True when frames reach the daemon through a relay. A routed channel takes its origin's. */
  relayed?: boolean;
  send: (data: string | Uint8Array | ArrayBuffer) => void | Promise<void>;
  close: (code?: number, reason?: string) => void;
  onMessage: (handler: (data: unknown, isBinary: boolean) => void | Promise<void>) => () => void;
  onOpen: (handler: () => void) => () => void;
  onClose: (handler: (event?: unknown) => void) => () => void;
  onError: (handler: (event?: unknown) => void) => () => void;
}

export type DaemonTransportFactory = (options: {
  url: string;
  headers?: Record<string, string>;
  protocols?: string[];
}) => DaemonTransport;

export interface WebSocketFactory {
  (
    url: string,
    options?: { headers?: Record<string, string>; protocols?: string[] },
  ): WebSocketLike;
  supportsDrain?: boolean;
}

export interface WebSocketLike {
  bufferedAmount?: number;
  readyState: number;
  send: (data: string | Uint8Array | ArrayBuffer) => void;
  close: (code?: number, reason?: string) => void;
  binaryType?: string;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  off?: (event: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
  addEventListener?: (event: string, listener: (event: unknown) => void) => void;
  removeEventListener?: (event: string, listener: (event: unknown) => void) => void;
  onopen?: ((event: unknown) => void) | null;
  onclose?: ((event: unknown) => void) | null;
  onerror?: ((event: unknown) => void) | null;
  onmessage?: ((event: unknown) => void) | null;
}

/** How far the socket to the relay itself got, before any handshake with the daemon behind it. */
export type RelaySocketState = "dialing" | "open";

export interface TransportLogger {
  warn(obj: object, msg?: string): void;
}

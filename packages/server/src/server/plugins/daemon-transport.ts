import type { DaemonTransportFactory } from "@getpaseo/client/internal/daemon-client-transport-types";
import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import type { PluginProcessMessage, PluginProcessRequest } from "./plugin-process-protocol.js";

interface PluginProcessPort {
  send(message: PluginProcessMessage): void;
  onMessage(handler: (message: PluginProcessRequest) => void): () => void;
}

function normalizeFrame(data: string | Uint8Array | ArrayBuffer): string | Uint8Array {
  if (typeof data === "string") return data;
  if (data instanceof Uint8Array) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data);
}

/** What holds for every connection to a daemon: `server_info` without who this one belongs to. */
function serverInfoFrame(serverInfo: ServerInfoStatusPayload): string {
  const payload: ServerInfoStatusPayload = {
    status: serverInfo.status,
    protocolVersion: serverInfo.protocolVersion,
    serverId: serverInfo.serverId,
    hostname: serverInfo.hostname,
    version: serverInfo.version,
    machineKind: serverInfo.machineKind,
    desktopManaged: serverInfo.desktopManaged,
    passwordConfigured: serverInfo.passwordConfigured,
    passwordManagedByEnv: serverInfo.passwordManagedByEnv,
    capabilities: serverInfo.capabilities,
    features: serverInfo.features,
  };
  return JSON.stringify({ type: "session", message: { type: "status", payload } });
}

/**
 * With `knownServerInfo`, the client's hello is answered from it and stays here until the client
 * sends something else, so the daemon opens no session for a client that never does. The daemon
 * then answers the hello itself, with this connection's own account and permissions.
 */
export function createPluginDaemonTransportFactory(
  port: PluginProcessPort,
  callScopeId?: string,
  knownServerInfo?: ServerInfoStatusPayload | null,
): DaemonTransportFactory {
  const scopeField = callScopeId === undefined ? {} : { callScopeId };
  return () => {
    const messageHandlers = new Set<(data: unknown, isBinary: boolean) => void>();
    const openHandlers = new Set<() => void>();
    const closeHandlers = new Set<(event?: unknown) => void>();
    let isOpen = true;
    let answerHello = knownServerInfo ? () => serverInfoFrame(knownServerInfo) : null;
    let heldHello: PluginProcessMessage | null = null;
    const unsubscribe = port.onMessage((message) => {
      if (message.type === "paseo_frame" && message.callScopeId === callScopeId) {
        for (const handler of messageHandlers) handler(message.data, message.isBinary);
      }
      if (message.type === "paseo_close" && message.callScopeId === callScopeId) {
        closeTransport();
      }
    });

    function closeTransport(): void {
      if (!isOpen) return;
      isOpen = false;
      unsubscribe();
      for (const handler of closeHandlers) handler();
    }

    queueMicrotask(() => {
      if (!isOpen) return;
      for (const handler of openHandlers) handler();
    });

    return {
      send(data) {
        if (!isOpen) throw new Error("Plugin daemon transport is closed");
        const frame = normalizeFrame(data);
        const message: PluginProcessMessage = {
          type: "paseo_frame",
          data: frame,
          isBinary: typeof frame !== "string",
          ...scopeField,
        };
        if (answerHello) {
          const answer = answerHello();
          answerHello = null;
          heldHello = message;
          queueMicrotask(() => {
            if (!isOpen) return;
            for (const handler of messageHandlers) handler(answer, false);
          });
          return;
        }
        if (heldHello) {
          port.send(heldHello);
          heldHello = null;
        }
        port.send(message);
      },
      close() {
        if (!isOpen) return;
        port.send({ type: "paseo_close", ...scopeField });
        closeTransport();
      },
      onMessage(handler) {
        messageHandlers.add(handler);
        return () => messageHandlers.delete(handler);
      },
      onOpen(handler) {
        openHandlers.add(handler);
        return () => openHandlers.delete(handler);
      },
      onClose(handler) {
        closeHandlers.add(handler);
        return () => closeHandlers.delete(handler);
      },
      onError() {
        return () => undefined;
      },
    };
  };
}

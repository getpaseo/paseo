import { validatePort, validateSshHost } from "@getpaseo/protocol/ssh-transport";
import { readDaemonInstance, resolvePaseoHome } from "@getpaseo/server/daemon-files";
import { connect } from "node:net";
import type { WebContents } from "electron";
import { WebSocket, type RawData } from "ws";
import {
  buildSshProxyArgs,
  buildSshSpawnEnv,
  createSshProxy,
  resolveSshFailureDetail,
} from "./ssh-proxy.js";

export interface LocalTransportTarget {
  transportType: "socket" | "pipe";
  transportPath: string;
  serverId?: string;
}

export interface SshTransportTarget {
  transportType: "ssh";
  host: string;
  sshPort?: number;
  daemonPort?: number;
}

export type TransportTarget = LocalTransportTarget | SshTransportTarget;

export interface TransportEventPayload {
  sessionId: string;
  kind: "open" | "message" | "close" | "error";
  text?: string | null;
  binaryBase64?: string | null;
  code?: number | null;
  reason?: string | null;
  error?: string | null;
}

interface Session {
  id: string;
  target: TransportTarget;
  ws: TransportWebSocket | null;
  state: "opening" | "open" | "closed";
  closeTarget: (() => void) | null;
  cancelSetupDeadline: () => void;
}

interface OpenTransportSessionInput {
  sessionId: string;
  target: TransportTarget;
}

export interface TransportEndpoint {
  socketPath?: string;
  url: string;
  close: () => void;
  failureDetail: () => string | null;
}

export interface TransportWebSocket {
  readonly readyState: number;
  once(event: "open", listener: () => void): void;
  on(event: "message", listener: (data: RawData, isBinary: boolean) => void): void;
  on(event: "close", listener: (code: number, reason?: Buffer | string) => void): void;
  on(event: "error", listener: (error: Error) => void): void;
  send(data: string | Buffer, callback: (error?: Error) => void): void;
  close(): void;
  terminate(): void;
}

export interface LocalTransportManagerDependencies {
  resolveEndpoint(target: TransportTarget): Promise<TransportEndpoint>;
  createWebSocket(url: string, socketPath?: string): TransportWebSocket;
  scheduleTimeout(callback: () => void, delayMs: number): () => void;
  emitEvent(payload: TransportEventPayload): void;
}

export interface LocalTransportManager {
  open(rawInput: unknown): void;
  send(input: { sessionId: string; text?: string; binaryBase64?: string }): Promise<void>;
  close(sessionId: string): void;
  closeAll(): void;
}

const WS_ENDPOINT_PATH = "/ws";
export const LOCAL_TRANSPORT_SETUP_TIMEOUT_MS = 30_000;

function describeTransportTarget(target: TransportTarget): string {
  if (target.transportType === "ssh") {
    return `Remote SSH host ${target.host}`;
  }
  return target.transportType === "pipe" ? "local daemon pipe" : "local daemon socket";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseTransportTarget(value: unknown): TransportTarget {
  if (!isRecord(value)) {
    throw new Error("Desktop transport target must be an object.");
  }

  if (value.transportType === "socket" || value.transportType === "pipe") {
    const transportPath = typeof value.transportPath === "string" ? value.transportPath.trim() : "";
    if (!transportPath) {
      throw new Error("Local transport path is required.");
    }
    const serverId =
      typeof value.serverId === "string" && value.serverId.trim().length > 0
        ? value.serverId.trim()
        : undefined;
    return {
      transportType: value.transportType,
      transportPath,
      ...(serverId ? { serverId } : {}),
    };
  }

  if (value.transportType === "ssh") return parseSshTransportTarget(value);
  throw new Error("Unsupported desktop transport type.");
}

function parseSshTransportTarget(value: Record<string, unknown>): SshTransportTarget {
  const host = validateSshHost(typeof value.host === "string" ? value.host : "");
  const sshPort =
    value.sshPort === undefined ? undefined : validatePortValue(value.sshPort, "SSH port");
  const daemonPort =
    value.daemonPort === undefined ? undefined : validatePortValue(value.daemonPort, "Daemon port");
  return {
    transportType: "ssh",
    host,
    ...(sshPort !== undefined ? { sshPort } : {}),
    ...(daemonPort !== undefined ? { daemonPort } : {}),
  };
}

function validatePortValue(value: unknown, label: string): number {
  if (typeof value !== "number") throw new Error(`${label} must be between 1 and 65535.`);
  try {
    return validatePort(value, label);
  } catch {
    throw new Error(`${label} must be between 1 and 65535.`);
  }
}

function parseOpenTransportSessionInput(value: unknown): OpenTransportSessionInput {
  if (!isRecord(value)) {
    throw new Error("Desktop transport open input must be an object.");
  }

  const sessionId = typeof value.sessionId === "string" ? value.sessionId.trim() : "";
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)) {
    throw new Error("Desktop transport session ID is invalid.");
  }

  return {
    sessionId,
    target: parseTransportTarget(value.target),
  };
}

export function buildSshArgs(target: SshTransportTarget): string[] {
  return buildSshProxyArgs(target);
}

export { buildSshSpawnEnv, resolveSshFailureDetail };

const WINDOWS_OWNER_PIPE_PREFIX = "\\\\.\\pipe\\paseo-owner-";

/**
 * Windows workers allocate a fresh random owner pipe on each start. When a
 * Desktop client reconnects to a saved owner pipe for this home's daemon,
 * follow the live `ownerEndpoint` published in `paseo.pid` without falling back
 * to TCP. Custom pipes and other daemon identities dial `transportPath` as-is.
 */
export async function resolveLocalTransportSocketPath(
  target: LocalTransportTarget,
  readCurrentInstance: () => Promise<{
    serverId?: string | null;
    ownerEndpoint?: string;
  } | null> = () => readDaemonInstance(resolvePaseoHome(process.env)),
): Promise<string> {
  if (
    target.transportType !== "pipe" ||
    !target.transportPath.startsWith(WINDOWS_OWNER_PIPE_PREFIX)
  ) {
    return target.transportPath;
  }
  const instance = await readCurrentInstance().catch(() => null);
  if (!instance?.ownerEndpoint?.startsWith(WINDOWS_OWNER_PIPE_PREFIX)) {
    return target.transportPath;
  }
  if (target.serverId && instance.serverId && instance.serverId !== target.serverId) {
    return target.transportPath;
  }
  return instance.ownerEndpoint;
}

async function resolveTransportEndpoint(target: TransportTarget): Promise<TransportEndpoint> {
  if (target.transportType === "ssh") {
    return createSshProxy(target);
  }
  const socketPath = await resolveLocalTransportSocketPath(target);
  return {
    url: `ws://localhost${WS_ENDPOINT_PATH}`,
    socketPath,
    close: () => undefined,
    failureDetail: () => null,
  };
}

function decodeTransportMessage(input: { text?: string; binaryBase64?: string }): string | Buffer {
  if (typeof input.text === "string") {
    return input.text;
  }

  if (typeof input.binaryBase64 === "string") {
    return Buffer.from(input.binaryBase64, "base64");
  }

  throw new Error("Local transport send requires text or binary payload.");
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createLocalTransportManager(
  deps: LocalTransportManagerDependencies,
): LocalTransportManager {
  const sessions = new Map<string, Session>();

  function isCurrent(session: Session): boolean {
    return sessions.get(session.id) === session && session.state !== "closed";
  }

  function emitEvent(payload: TransportEventPayload): void {
    try {
      deps.emitEvent(payload);
    } catch {
      // A renderer may disappear before its event is delivered.
    }
  }

  function disposeSession(session: Session): void {
    if (session.state === "closed") {
      return;
    }

    session.state = "closed";
    try {
      session.cancelSetupDeadline();
    } catch {
      // Continue releasing the socket and endpoint if a runtime adapter fails.
    }
    session.cancelSetupDeadline = () => undefined;
    if (sessions.get(session.id) === session) {
      sessions.delete(session.id);
    }

    const ws = session.ws;
    session.ws = null;
    if (ws) {
      try {
        if (ws.readyState === WebSocket.CONNECTING) {
          ws.terminate();
        } else if (ws.readyState === WebSocket.OPEN) {
          ws.close();
        }
      } catch {
        // Closing is best-effort; the endpoint still owns the underlying transport.
      }
    }

    const closeTarget = session.closeTarget;
    session.closeTarget = null;
    try {
      closeTarget?.();
    } catch {
      // Closing is best-effort and must not prevent the registry from being released.
    }
  }

  function failOpeningSession(session: Session, message: string): void {
    if (!isCurrent(session) || session.state !== "opening") {
      return;
    }
    disposeSession(session);
    emitEvent({ sessionId: session.id, kind: "error", error: message });
  }

  async function connectSession(session: Session): Promise<void> {
    let endpoint: TransportEndpoint;
    try {
      endpoint = await deps.resolveEndpoint(session.target);
    } catch (error) {
      failOpeningSession(
        session,
        `Failed to connect to ${describeTransportTarget(session.target)}: ${getErrorMessage(error)}`,
      );
      return;
    }

    if (!isCurrent(session) || session.state !== "opening") {
      try {
        endpoint.close();
      } catch {
        // The cancelled session no longer owns any other resources to release.
      }
      return;
    }

    let targetClosed = false;
    session.closeTarget = () => {
      if (targetClosed) {
        return;
      }
      targetClosed = true;
      endpoint.close();
    };

    let ws: TransportWebSocket;
    try {
      ws = deps.createWebSocket(endpoint.url, endpoint.socketPath);
    } catch (error) {
      failOpeningSession(
        session,
        `Failed to connect to ${describeTransportTarget(session.target)}: ${getErrorMessage(error)}`,
      );
      return;
    }
    session.ws = ws;

    ws.once("open", () => {
      if (!isCurrent(session) || session.state !== "opening") {
        return;
      }
      session.cancelSetupDeadline();
      session.cancelSetupDeadline = () => undefined;
      session.state = "open";
      emitEvent({ sessionId: session.id, kind: "open" });
    });

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (!isCurrent(session) || session.state !== "open") {
        return;
      }
      // Node ws also delivers text frames as Buffers; the opcode determines their type.
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        emitEvent({
          sessionId: session.id,
          kind: "message",
          binaryBase64: buf.toString("base64"),
        });
        return;
      }

      emitEvent({
        sessionId: session.id,
        kind: "message",
        text: data.toString(),
      });
    });

    ws.on("close", (code: number, reason?: Buffer | string) => {
      if (!isCurrent(session)) {
        return;
      }
      if (session.state === "opening") {
        const failureDetail = endpoint.failureDetail();
        const detail = failureDetail ? `: ${failureDetail}` : "";
        failOpeningSession(
          session,
          `${describeTransportTarget(session.target)} closed before the session became ready${detail}.`,
        );
        return;
      }

      disposeSession(session);
      emitEvent({
        sessionId: session.id,
        kind: "close",
        code,
        reason: reason ? String(reason) : "",
      });
    });

    ws.on("error", (error: Error) => {
      if (!isCurrent(session)) {
        return;
      }
      const failureDetail = endpoint.failureDetail();
      const detail = failureDetail ? `${error.message}: ${failureDetail}` : error.message;
      if (session.state === "opening") {
        failOpeningSession(
          session,
          `Failed to connect to ${describeTransportTarget(session.target)}: ${detail}`,
        );
        return;
      }

      emitEvent({ sessionId: session.id, kind: "error", error: detail });
    });
  }

  function open(rawInput: unknown): void {
    const { sessionId, target } = parseOpenTransportSessionInput(rawInput);
    if (sessions.has(sessionId)) {
      throw new Error(`Local transport session already exists: ${sessionId}`);
    }

    const session: Session = {
      id: sessionId,
      target,
      ws: null,
      state: "opening",
      closeTarget: null,
      cancelSetupDeadline: () => undefined,
    };
    sessions.set(sessionId, session);
    session.cancelSetupDeadline = deps.scheduleTimeout(() => {
      failOpeningSession(
        session,
        `Connection to ${describeTransportTarget(target)} timed out during setup.`,
      );
    }, LOCAL_TRANSPORT_SETUP_TIMEOUT_MS);
    void connectSession(session);
  }

  async function send(input: {
    sessionId: string;
    text?: string;
    binaryBase64?: string;
  }): Promise<void> {
    const session = sessions.get(input.sessionId);
    if (!session) {
      throw new Error(`Local transport session not found: ${input.sessionId}`);
    }

    const ws = session.ws;
    if (session.state !== "open" || !ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error(
        session.state === "opening"
          ? "Local transport session is not open yet."
          : "Local transport session is closed.",
      );
    }

    const payload = decodeTransportMessage(input);
    await new Promise<void>((resolve, reject) => {
      ws.send(payload, (error) => {
        if (error) {
          reject(new Error(`Local transport write failed: ${error.message}`));
          return;
        }
        resolve();
      });
    });
  }

  function close(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (session) {
      disposeSession(session);
    }
  }

  function closeAll(): void {
    for (const session of sessions.values()) {
      disposeSession(session);
    }
  }

  return { open, send, close, closeAll };
}

const windowTransports = new Map<number, LocalTransportManager>();

export function registerTransportWindow(contents: WebContents): void {
  const { id } = contents;
  const manager = createLocalTransportManager({
    resolveEndpoint: resolveTransportEndpoint,
    createWebSocket: (url, path) =>
      new WebSocket(url, path ? { createConnection: () => connect(path) } : {}),
    scheduleTimeout: (callback, delayMs) => {
      const timeout = setTimeout(callback, delayMs);
      timeout.unref();
      return () => clearTimeout(timeout);
    },
    emitEvent: (payload) => contents.send("paseo:event:local-daemon-transport-event", payload),
  });
  windowTransports.set(id, manager);

  // The main process owns the sockets, but their client lives only as long as this document.
  contents.on("did-start-navigation", (_event, _url, isSameDocument, isMainFrame) => {
    if (isMainFrame && !isSameDocument) manager.closeAll();
  });
  contents.on("render-process-gone", manager.closeAll);
  contents.once("destroyed", () => {
    windowTransports.delete(id);
    manager.closeAll();
  });
}

export function windowTransport(id: number | undefined): LocalTransportManager {
  const manager = id === undefined ? undefined : windowTransports.get(id);
  if (!manager) throw new Error("Missing desktop transport window.");
  return manager;
}

export function closeAllTransportSessions(): void {
  for (const manager of windowTransports.values()) manager.closeAll();
}

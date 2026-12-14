import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { parseHostTarget, type HostTarget } from "@getpaseo/protocol/host-target";
import {
  DaemonInstanceError,
  isSameDaemonInstance,
  type DaemonInstance,
} from "@getpaseo/server/daemon-control";
import { WebSocket, type RawData } from "ws";
import { z } from "zod";

export type DesktopDaemonState = "starting" | "running" | "stopped" | "errored";

export interface DesktopDaemonStatus {
  serverId: string;
  status: DesktopDaemonState;
  listen: string | null;
  hostname: string | null;
  pid: number | null;
  home: string;
  version: string | null;
  desktopManaged: boolean;
  ownedByDesktop: boolean;
  startedAt: string | null;
  error: string | null;
}

export type LocalDaemonHttpTarget =
  | { kind: "tcp"; hostname: string; port: number }
  | { kind: "socket"; socketPath: string };

export interface LocalDaemonHttpInfo {
  serverId: string;
  version: string;
  hostname: string | null;
}

export type LocalDaemonHttpProbeResult =
  | { kind: "ok"; info: LocalDaemonHttpInfo }
  | { kind: "failed"; reason: string; statusCode?: number };

export interface LocalDaemonHttpProbeInput {
  listen: string;
  bearerToken: string | null;
  timeoutMs: number;
}

export interface LocalDaemonPasswordProbeInput {
  listen: string;
  password: string;
  timeoutMs: number;
}

export interface LocalDaemonStatusDeps {
  home: string;
  getOwnedInstance: () => DaemonInstance | null;
  readInstance: (home: string) => Promise<DaemonInstance | null>;
  readLocalCredential: (home: string, listen: string) => string | null;
  readDaemonPassword?: () => string | null;
  probeHttp: (input: LocalDaemonHttpProbeInput) => Promise<LocalDaemonHttpProbeResult>;
  probePassword: (input: LocalDaemonPasswordProbeInput) => Promise<LocalDaemonHttpProbeResult>;
  timeoutMs?: number;
  log?: (message: string, details?: Record<string, unknown>) => void;
}

const DEFAULT_STATUS_PROBE_TIMEOUT_MS = 5_000;
const MAX_STATUS_RESPONSE_BYTES = 64 * 1024;
const MAX_LISTEN_CHANGE_RETRIES = 1;

const daemonStatusPayloadSchema = z.object({
  status: z.literal("server_info"),
  serverId: z.string().trim().min(1),
  version: z.string().trim().min(1),
  hostname: z.string().optional(),
});

const wsHelloErrorSchema = z.object({
  type: z.literal("error"),
  message: z.string().optional(),
});

const wsSessionStatusSchema = z.object({
  type: z.literal("session"),
  message: z.object({
    type: z.literal("status"),
    payload: z.unknown(),
  }),
});

// Wildcard bind addresses cannot be dialed directly on Windows.
const WILDCARD_DIAL_HOSTS = new Map<string, string>([
  ["0.0.0.0", "127.0.0.1"],
  ["::", "::1"],
]);

function parseTcpTargetFromWsUrl(wsUrl: string): LocalDaemonHttpTarget | null {
  const url = new URL(wsUrl);
  if (url.protocol !== "ws:") return null;
  const port = Number(url.port || "80");
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const rawHost = url.hostname.replace(/^\[|\]$/g, "");
  const hostname = WILDCARD_DIAL_HOSTS.get(rawHost) ?? rawHost;
  return hostname ? { kind: "tcp", hostname, port } : null;
}

function expandSocketHomeDir(input: string): string {
  if (input.startsWith("~/")) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

export function parseLocalDaemonHttpTarget(listen: string): LocalDaemonHttpTarget | null {
  const trimmed = listen.trim();
  if (!trimmed || /^wss?:\/\//i.test(trimmed)) return null;

  let parsed: HostTarget;
  try {
    parsed = parseHostTarget(trimmed);
  } catch {
    return null;
  }

  if (parsed.kind !== "socket" || parsed.offer) return null;
  if (parsed.socketPath) {
    return { kind: "socket", socketPath: expandSocketHomeDir(parsed.socketPath) };
  }
  return parseTcpTargetFromWsUrl(parsed.url);
}

export function parseDaemonStatusPayload(raw: unknown): LocalDaemonHttpInfo | null {
  const parsed = daemonStatusPayloadSchema.safeParse(raw);
  if (!parsed.success) return null;
  const hostname = parsed.data.hostname?.trim();
  return {
    serverId: parsed.data.serverId,
    version: parsed.data.version,
    hostname: hostname && hostname.length > 0 ? hostname : null,
  };
}

export function parseHttpStatusResponse(
  statusCode: number | undefined,
  body: string,
): LocalDaemonHttpProbeResult {
  if (statusCode !== 200) {
    return {
      kind: "failed",
      reason: `HTTP ${statusCode ?? "unknown"} from /api/status`,
      ...(statusCode !== undefined ? { statusCode } : {}),
    };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(body);
  } catch {
    return { kind: "failed", reason: "Invalid JSON from /api/status" };
  }
  const info = parseDaemonStatusPayload(parsedJson);
  if (!info) {
    return { kind: "failed", reason: "Unexpected /api/status payload" };
  }
  return { kind: "ok", info };
}

export function buildStatusRequestOptions(
  target: LocalDaemonHttpTarget,
  bearerToken: string | null,
): http.RequestOptions {
  const headers: Record<string, string> = {
    accept: "application/json",
    connection: "close",
  };
  if (bearerToken) {
    headers.authorization = `Bearer ${bearerToken}`;
  }
  return {
    method: "GET",
    path: "/api/status",
    headers,
    ...(target.kind === "socket"
      ? { socketPath: target.socketPath }
      : { hostname: target.hostname, port: target.port }),
  };
}

function readStatusResponse(
  res: http.IncomingMessage,
  onResult: (result: LocalDaemonHttpProbeResult) => void,
): void {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  res.on("data", (chunk: Buffer | string) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > MAX_STATUS_RESPONSE_BYTES) {
      res.destroy();
      onResult({ kind: "failed", reason: "Status response exceeded size limit" });
      return;
    }
    chunks.push(buffer);
  });

  res.on("end", () => {
    onResult(parseHttpStatusResponse(res.statusCode, Buffer.concat(chunks).toString("utf8")));
  });

  res.on("error", (error) => {
    onResult({ kind: "failed", reason: error.message });
  });

  res.on("close", () => {
    if (!res.complete) {
      onResult({ kind: "failed", reason: "Connection closed before status response completed" });
    }
  });
}

function sendStatusRequest(
  options: http.RequestOptions,
  timeoutMs: number,
  onResult: (result: LocalDaemonHttpProbeResult) => void,
): void {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const finish = (result: LocalDaemonHttpProbeResult) => {
    if (settled) return;
    settled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    onResult(result);
  };

  const req = http.request(options, (res) => {
    readStatusResponse(res, finish);
  });

  timer = setTimeout(() => {
    req.destroy(new Error(`Timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();

  req.on("error", (error) => {
    finish({ kind: "failed", reason: error.message });
  });

  req.end();
}

export function probeLocalDaemonHttpStatus(
  input: LocalDaemonHttpProbeInput,
): Promise<LocalDaemonHttpProbeResult> {
  const target = parseLocalDaemonHttpTarget(input.listen);
  if (!target) {
    return Promise.resolve({
      kind: "failed",
      reason: `Unsupported listen address: ${input.listen}`,
    });
  }

  return new Promise((resolve) => {
    sendStatusRequest(
      buildStatusRequestOptions(target, input.bearerToken),
      input.timeoutMs,
      resolve,
    );
  });
}

function decodeWsRawData(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

export function parseWsHelloServerInfoMessage(raw: string): LocalDaemonHttpProbeResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "failed", reason: "Invalid JSON from WebSocket /ws" };
  }
  const errorFrame = wsHelloErrorSchema.safeParse(parsed);
  if (errorFrame.success) {
    return { kind: "failed", reason: errorFrame.data.message ?? "WebSocket error" };
  }
  const statusFrame = wsSessionStatusSchema.safeParse(parsed);
  if (!statusFrame.success) return null;
  const info = parseDaemonStatusPayload(statusFrame.data.message.payload);
  return info
    ? { kind: "ok", info }
    : { kind: "failed", reason: "Unexpected server_info payload over WebSocket" };
}

function openLocalDaemonWebSocket(target: LocalDaemonHttpTarget, timeoutMs: number): WebSocket {
  if (target.kind === "socket") {
    // ws clears options.socketPath for ws:// URLs and ws+unix:// rejects Windows named pipes;
    // createConnection dials Unix domain sockets and Windows named pipes directly without TCP.
    return new WebSocket("ws://localhost/ws", {
      handshakeTimeout: timeoutMs,
      createConnection: () => net.connect({ path: target.socketPath }),
    });
  }
  const hostPart = target.hostname.includes(":") ? `[${target.hostname}]` : target.hostname;
  return new WebSocket(`ws://${hostPart}:${target.port}/ws`, { handshakeTimeout: timeoutMs });
}

function sendPasswordWsProbe(
  target: LocalDaemonHttpTarget,
  password: string,
  timeoutMs: number,
  onResult: (result: LocalDaemonHttpProbeResult) => void,
): void {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const ws = openLocalDaemonWebSocket(target, timeoutMs);
  const finish = (result: LocalDaemonHttpProbeResult, terminate = false) => {
    if (settled) return;
    settled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      if (terminate) ws.terminate();
      else ws.close();
    } catch {
      // Ignore close failures on already-closed sockets.
    }
    onResult(result);
  };

  timer = setTimeout(() => {
    finish({ kind: "failed", reason: `Timed out after ${timeoutMs}ms` }, true);
  }, timeoutMs);
  timer.unref?.();

  ws.once("open", () => {
    ws.send(
      JSON.stringify({
        type: "hello",
        clientId: "desktop-status-probe",
        clientType: "cli",
        protocolVersion: 1,
        auth: { kind: "password", password },
      }),
    );
  });

  ws.on("message", (data) => {
    const parsed = parseWsHelloServerInfoMessage(decodeWsRawData(data));
    if (parsed) finish(parsed);
  });

  ws.on("error", (error) => {
    finish({ kind: "failed", reason: error.message }, true);
  });

  ws.on("close", (code, reason) => {
    const text = reason.toString("utf8").trim();
    finish({
      kind: "failed",
      reason: text ? `WebSocket closed (${code}): ${text}` : `WebSocket closed (${code})`,
    });
  });
}

// HTTP Bearer rejects tokens with whitespace (auth.ts); WebSocket hello JSON accepts any password.
export function probeLocalDaemonPasswordWsStatus(
  input: LocalDaemonPasswordProbeInput,
): Promise<LocalDaemonHttpProbeResult> {
  const target = parseLocalDaemonHttpTarget(input.listen);
  if (!target) {
    return Promise.resolve({
      kind: "failed",
      reason: `Unsupported listen address: ${input.listen}`,
    });
  }

  return new Promise((resolve) => {
    sendPasswordWsProbe(target, input.password, input.timeoutMs, resolve);
  });
}

function stoppedStatus(home: string): DesktopDaemonStatus {
  return {
    serverId: "",
    status: "stopped",
    listen: null,
    hostname: null,
    pid: null,
    home,
    version: null,
    desktopManaged: false,
    ownedByDesktop: false,
    startedAt: null,
    error: null,
  };
}

function startingStatus(
  home: string,
  instance: DaemonInstance,
  ownedByDesktop: boolean,
): DesktopDaemonStatus {
  return {
    serverId: instance.serverId ?? "",
    status: "starting",
    listen: null,
    hostname: null,
    pid: instance.pid,
    home,
    version: null,
    desktopManaged: instance.desktopManaged === true,
    ownedByDesktop,
    startedAt: instance.startedAt,
    error: null,
  };
}

function erroredStatus(home: string, error: string): DesktopDaemonStatus {
  return {
    serverId: "",
    status: "errored",
    listen: null,
    hostname: null,
    pid: null,
    home,
    version: null,
    desktopManaged: false,
    ownedByDesktop: false,
    startedAt: null,
    error,
  };
}

function isOwnedInstance(owned: DaemonInstance | null, candidate: DaemonInstance): boolean {
  return Boolean(owned && isSameDaemonInstance(owned, candidate));
}

function verifyProbedDaemon(
  instance: DaemonInstance & { listen: string },
  expectedServerId: string | null | undefined,
  probe: LocalDaemonHttpProbeResult,
  log?: (message: string, details?: Record<string, unknown>) => void,
): LocalDaemonHttpInfo {
  if (probe.kind !== "ok") {
    log?.("local daemon HTTP status probe failed", {
      listen: instance.listen,
      pid: instance.pid,
      reason: probe.reason,
    });
    throw new Error(`Daemon at ${instance.listen} failed status verification: ${probe.reason}`);
  }
  if (expectedServerId && probe.info.serverId !== expectedServerId) {
    throw new Error(
      `Daemon at ${instance.listen} reported serverId ${probe.info.serverId}, expected ${expectedServerId}.`,
    );
  }
  return probe.info;
}

export function normalizeDaemonVersion(version: string | null): string | null {
  const trimmed = version?.trim();
  if (!trimmed) return null;
  return trimmed.replace(/^v/i, "");
}

export function shouldRestartDaemonForVersion(
  current: DesktopDaemonStatus,
  appVersion: string,
): boolean {
  if (!current.desktopManaged) return false;
  const normalizedApp = normalizeDaemonVersion(appVersion);
  const normalizedDaemon = normalizeDaemonVersion(current.version);
  return Boolean(normalizedApp && normalizedDaemon && normalizedApp !== normalizedDaemon);
}

function buildRunningStatus(
  home: string,
  current: DaemonInstance & { listen: string },
  info: LocalDaemonHttpInfo,
  ownedByDesktop: boolean,
): DesktopDaemonStatus {
  return {
    serverId: info.serverId,
    status: "running",
    listen: current.listen,
    hostname: info.hostname ?? current.hostname,
    pid: current.pid,
    home,
    version: info.version,
    desktopManaged: current.desktopManaged === true,
    ownedByDesktop,
    startedAt: current.startedAt,
    error: null,
  };
}

type LockRecheck =
  | { kind: "same"; current: DaemonInstance & { listen: string } }
  | { kind: "rebound"; current: DaemonInstance & { listen: string } }
  | { kind: "settled"; status: DesktopDaemonStatus };

async function recheckDaemonLock(
  deps: LocalDaemonStatusDeps,
  instance: DaemonInstance & { listen: string },
): Promise<LockRecheck> {
  const current = await deps.readInstance(deps.home);
  if (!current) return { kind: "settled", status: stoppedStatus(deps.home) };
  if (!isSameDaemonInstance(instance, current)) {
    throw new DaemonInstanceError(
      "DAEMON_REPLACED",
      "Supervisor exited or was replaced during status observation.",
    );
  }
  const currentOwned = isOwnedInstance(deps.getOwnedInstance(), current);
  if (!current.listen) {
    return { kind: "settled", status: startingStatus(deps.home, current, currentOwned) };
  }
  if (current.listen !== instance.listen) {
    return { kind: "rebound", current: { ...current, listen: current.listen } };
  }
  return { kind: "same", current: { ...current, listen: current.listen } };
}

function shouldRetryWithPassword(
  probe: LocalDaemonHttpProbeResult,
  localToken: string | null,
  envPassword: string | null,
): envPassword is string {
  return (
    probe.kind === "failed" &&
    probe.statusCode === 401 &&
    localToken !== null &&
    envPassword !== null
  );
}

async function probeInstanceWithAuth(
  deps: LocalDaemonStatusDeps,
  instance: DaemonInstance & { listen: string },
  timeoutMs: number,
): Promise<{ probe: LocalDaemonHttpProbeResult; lockCheck: LockRecheck }> {
  const localToken = deps.readLocalCredential(deps.home, instance.listen);
  const envPassword = deps.readDaemonPassword?.() ?? null;
  let probe =
    localToken === null && envPassword !== null
      ? await deps.probePassword({ listen: instance.listen, password: envPassword, timeoutMs })
      : await deps.probeHttp({ listen: instance.listen, bearerToken: localToken, timeoutMs });

  // Re-read the lock after the probe and BEFORE any PASEO_PASSWORD retry so a stopped,
  // replaced, or rebound listener is never sent credentials for a stale address.
  let lockCheck = await recheckDaemonLock(deps, instance);
  if (lockCheck.kind === "same" && shouldRetryWithPassword(probe, localToken, envPassword)) {
    probe = await deps.probePassword({ listen: instance.listen, password: envPassword, timeoutMs });
    lockCheck = await recheckDaemonLock(deps, instance);
  }
  return { probe, lockCheck };
}

async function probeRunningDaemonInstance(
  deps: LocalDaemonStatusDeps,
  initial: DaemonInstance & { listen: string },
): Promise<DesktopDaemonStatus> {
  const { home } = deps;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_STATUS_PROBE_TIMEOUT_MS;
  let instance = initial;

  for (let attempt = 0; attempt <= MAX_LISTEN_CHANGE_RETRIES; attempt += 1) {
    const { probe, lockCheck } = await probeInstanceWithAuth(deps, instance, timeoutMs);
    if (lockCheck.kind === "settled") return lockCheck.status;
    if (lockCheck.kind === "rebound") {
      if (attempt < MAX_LISTEN_CHANGE_RETRIES) {
        instance = lockCheck.current;
        continue;
      }
      return startingStatus(
        home,
        lockCheck.current,
        isOwnedInstance(deps.getOwnedInstance(), lockCheck.current),
      );
    }

    const info = verifyProbedDaemon(
      lockCheck.current,
      lockCheck.current.serverId ?? instance.serverId,
      probe,
      deps.log,
    );
    return buildRunningStatus(
      home,
      lockCheck.current,
      info,
      isOwnedInstance(deps.getOwnedInstance(), lockCheck.current),
    );
  }

  return startingStatus(home, instance, isOwnedInstance(deps.getOwnedInstance(), instance));
}

export async function resolveLocalDaemonStatus(
  deps: LocalDaemonStatusDeps,
): Promise<DesktopDaemonStatus> {
  const { home } = deps;
  try {
    const instance = await deps.readInstance(home);
    if (!instance) return stoppedStatus(home);

    if (!instance.listen) {
      return startingStatus(home, instance, isOwnedInstance(deps.getOwnedInstance(), instance));
    }

    return await probeRunningDaemonInstance(deps, { ...instance, listen: instance.listen });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    deps.log?.("resolveStatus failed", { error: errorMessage });
    return erroredStatus(home, errorMessage);
  }
}

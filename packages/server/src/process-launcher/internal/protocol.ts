import type { SpawnOptions } from "node:child_process";

export const TOKEN_BYTE_LENGTH = 16;
export const SOCKET_HEADER_BYTE_LENGTH = 24;

export type ProxiedStdioMode = "pipe" | "ignore";
export type ProxiedStdioTuple = readonly [ProxiedStdioMode, ProxiedStdioMode, ProxiedStdioMode];
export type StdioFd = 0 | 1 | 2;

export interface SerializedSpawnError {
  readonly message: string;
  readonly code?: string;
  readonly errno?: number;
  readonly syscall?: string;
  readonly path?: string;
  readonly spawnargs?: readonly string[];
}

export interface SpawnRequestPayload {
  readonly id: number;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly stdio: ProxiedStdioTuple;
  readonly detached: boolean;
  readonly shell: boolean | string;
  readonly argv0?: string;
  readonly uid?: number;
  readonly gid?: number;
}

export type DaemonToHelperMessage =
  | {
      readonly type: "init";
      readonly socketPath: string;
      readonly tokenHex: string;
    }
  | ({ readonly type: "spawn" } & SpawnRequestPayload)
  | {
      readonly type: "close";
    };

export type HelperToDaemonMessage =
  | {
      readonly type: "ready";
      readonly pid: number;
    }
  | {
      readonly type: "spawned";
      readonly id: number;
      readonly pid: number;
    }
  | {
      readonly type: "error";
      readonly id: number;
      readonly error: SerializedSpawnError;
    }
  | {
      readonly type: "socket_error";
      readonly id: number;
      readonly code?: string;
      readonly message: string;
    }
  | {
      readonly type: "exit";
      readonly id: number;
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    };

export interface DecodedSocketHeader {
  readonly token: Buffer;
  readonly id: number;
  readonly fd: StdioFd;
}

export function encodeSocketHeader(token: Buffer, id: number, fd: StdioFd): Buffer {
  const header = Buffer.allocUnsafe(SOCKET_HEADER_BYTE_LENGTH);
  token.copy(header, 0, 0, TOKEN_BYTE_LENGTH);
  header.writeUInt32BE(id, TOKEN_BYTE_LENGTH);
  header.writeUInt32BE(fd, TOKEN_BYTE_LENGTH + 4);
  return header;
}

export function decodeSocketHeader(header: Buffer): DecodedSocketHeader | null {
  if (header.length !== SOCKET_HEADER_BYTE_LENGTH) {
    return null;
  }

  const fd = header.readUInt32BE(TOKEN_BYTE_LENGTH + 4);
  if (fd !== 0 && fd !== 1 && fd !== 2) {
    return null;
  }

  return {
    token: header.subarray(0, TOKEN_BYTE_LENGTH),
    id: header.readUInt32BE(TOKEN_BYTE_LENGTH),
    fd,
  };
}

/**
 * Normalizes `options.stdio` into a 3-tuple of `"pipe" | "ignore"`.
 * Returns `null` when the caller requested a stdio mode that cannot be proxied
 * through the isolated helper (`"inherit"`, raw fds, Stream instances, `"ipc"`,
 * `"overlapped"`, or extra fds >= 3).
 */
export function normalizeProxiedStdio(stdio: SpawnOptions["stdio"]): ProxiedStdioTuple | null {
  if (stdio === undefined || stdio === "pipe") {
    return ["pipe", "pipe", "pipe"];
  }
  if (stdio === "ignore") {
    return ["ignore", "ignore", "ignore"];
  }
  if (!Array.isArray(stdio)) {
    return null;
  }

  for (let index = 3; index < stdio.length; index += 1) {
    const extra = stdio[index];
    if (extra !== undefined && extra !== null && extra !== "ignore") {
      return null;
    }
  }

  const normalized: ProxiedStdioMode[] = [];
  for (let index = 0; index < 3; index += 1) {
    const entry = stdio[index];
    if (entry === undefined || entry === null || entry === "pipe") {
      normalized.push("pipe");
      continue;
    }
    if (entry === "ignore") {
      normalized.push("ignore");
      continue;
    }
    return null;
  }

  return [normalized[0], normalized[1], normalized[2]];
}

export function snapshotProcessEnv(env: NodeJS.ProcessEnv | undefined): Record<string, string> {
  const source = env ?? process.env;
  const snapshot: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) {
      snapshot[key] = value;
    }
  }
  return snapshot;
}

export function createErrnoError(
  message: string,
  code: string,
  errno: number,
  syscall?: string,
  targetPath?: string,
): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(message);
  error.code = code;
  error.errno = errno;
  if (syscall !== undefined) {
    error.syscall = syscall;
  }
  if (targetPath !== undefined) {
    error.path = targetPath;
  }
  return error;
}

export function deserializeSpawnError(serialized: SerializedSpawnError): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(serialized.message);
  if (serialized.code !== undefined) {
    error.code = serialized.code;
  }
  if (serialized.errno !== undefined) {
    error.errno = serialized.errno;
  }
  if (serialized.syscall !== undefined) {
    error.syscall = serialized.syscall;
  }
  if (serialized.path !== undefined) {
    error.path = serialized.path;
  }
  if (serialized.spawnargs !== undefined) {
    Object.assign(error, { spawnargs: [...serialized.spawnargs] });
  }
  return error;
}

export function isHelperToDaemonMessage(value: unknown): value is HelperToDaemonMessage {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  switch (candidate.type) {
    case "ready":
      return typeof candidate.pid === "number";
    case "spawned":
      return typeof candidate.id === "number" && typeof candidate.pid === "number";
    case "error":
      return (
        typeof candidate.id === "number" &&
        typeof candidate.error === "object" &&
        candidate.error !== null &&
        typeof (candidate.error as Record<string, unknown>).message === "string"
      );
    case "socket_error":
      return typeof candidate.id === "number" && typeof candidate.message === "string";
    case "exit":
      return (
        typeof candidate.id === "number" &&
        (candidate.code === null || typeof candidate.code === "number") &&
        (candidate.signal === null || typeof candidate.signal === "string")
      );
    default:
      return false;
  }
}

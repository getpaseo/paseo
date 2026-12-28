import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import type { Server as HttpServer } from "node:http";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export interface OwnerListener {
  endpoint: string;
  close(): Promise<void>;
}

export interface StartOwnerListenerOptions {
  platform?: NodeJS.Platform;
  env?: Readonly<Record<string, string | undefined>>;
  tmpDir?: string;
  uid?: number;
  createServer?: typeof createServer;
  /** Interval for checking whether the Unix owner socket was removed externally. */
  socketCheckIntervalMs?: number;
}

// Only the dedicated owner listener can mark a connection. HTTP headers and peer addresses carry no authority.
const ownerSockets = new WeakSet<Socket>();

export function isOwnerSocket(socket: Socket): boolean {
  return ownerSockets.has(socket);
}

// sockaddr_un.sun_path is 104 bytes on macOS (103 path bytes + NUL); Node truncates
// longer paths silently instead of throwing ENAMETOOLONG.
const MAX_UNIX_SOCKET_PATH_BYTES = 103;
const DEFAULT_UNIX_SOCKET_CHECK_INTERVAL_MS = 5_000;

function resolveUnixOwnerSocketPath(
  paseoHome: string,
  options?: Pick<StartOwnerListenerOptions, "env" | "tmpDir" | "uid">,
): { directory: string; socketPath: string; uid: number } {
  const uid = options?.uid ?? process.getuid?.();
  if (typeof uid !== "number") {
    throw new Error("Cannot determine current user ID for local IPC directory");
  }
  const env = options?.env ?? process.env;
  const xdg = env.XDG_RUNTIME_DIR?.trim();
  const preferredDirectory =
    xdg && isAbsolute(xdg) ? join(xdg, "paseo") : join(options?.tmpDir ?? tmpdir(), `paseo-${uid}`);
  const homeHash = createHash("sha256").update(resolve(paseoHome)).digest("hex").slice(0, 16);
  const fileName = `owner-${homeHash}.sock`;
  const candidate = join(preferredDirectory, fileName);
  if (Buffer.byteLength(candidate) <= MAX_UNIX_SOCKET_PATH_BYTES) {
    return { directory: preferredDirectory, socketPath: candidate, uid };
  }
  const shortDirectory = join("/tmp", `paseo-${uid}`);
  return { directory: shortDirectory, socketPath: join(shortDirectory, fileName), uid };
}

export function isUnixOwnerEndpoint(
  paseoHome: string,
  candidatePath: string,
  options?: Pick<StartOwnerListenerOptions, "platform" | "env" | "tmpDir" | "uid">,
): boolean {
  if ((options?.platform ?? process.platform) === "win32") return false;
  try {
    return (
      resolve(candidatePath) === resolve(resolveUnixOwnerSocketPath(paseoHome, options).socketPath)
    );
  } catch {
    return false;
  }
}

async function ensurePrivateUnixDirectory(directory: string, uid: number): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== uid) {
    throw new Error("Unsafe local IPC directory");
  }
  if ((info.mode & 0o777) !== 0o700) {
    await chmod(directory, 0o700);
    info = await lstat(directory);
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o777) !== 0o700) {
      throw new Error("Cannot secure local IPC directory");
    }
  }
}

async function enforceUnixSocketMode(socketPath: string, uid: number): Promise<void> {
  await chmod(socketPath, 0o600);
  const info = await lstat(socketPath);
  if (!info.isSocket() || info.uid !== uid || (info.mode & 0o777) !== 0o600) {
    throw new Error("Cannot secure local IPC socket");
  }
}

export async function removeStaleUnixSocket(socketPath: string): Promise<void> {
  const existing = await lstat(socketPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!existing) return;
  if (!existing.isSocket()) throw new Error("Refusing to replace non-socket endpoint");
  await new Promise<void>((ok, fail) => {
    const probe = createConnection(socketPath, () => {
      probe.destroy();
      fail(new Error("Unix socket is in use"));
    });
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") {
        ok();
        return;
      }
      fail(error);
    });
  });
  const stale = await lstat(socketPath);
  if (stale.ino !== existing.ino || stale.dev !== existing.dev) {
    throw new Error("Unix socket changed during startup");
  }
  await unlink(socketPath);
}

/**
 * Starts the local owner IPC listener and forwards accepted sockets to `httpServer`.
 *
 * - Unix: binds a mode 0600 socket inside a 0700 user-owned runtime directory
 *   (`$XDG_RUNTIME_DIR/paseo/` or `os.tmpdir()/paseo-<uid>/`) without mutating `$PASEO_HOME`.
 * - Windows: binds a fresh 128-bit random named pipe using libuv's default pipe DACL
 *   (`readableAll: false, writableAll: false`), which grants Full Control only to the
 *   current user, Administrators, and SYSTEM and denies write/connect from other users,
 *   requiring no subprocesses.
 */
export async function startOwnerListener(
  paseoHome: string,
  httpServer: HttpServer,
  options?: StartOwnerListenerOptions,
): Promise<OwnerListener | null> {
  const windows = (options?.platform ?? process.platform) === "win32";
  let endpoint: string;
  let unixDirectory: string | undefined;
  let unixUid: number | undefined;
  if (windows) {
    endpoint = `\\\\.\\pipe\\paseo-owner-${randomBytes(16).toString("hex")}`;
  } else {
    const resolved = resolveUnixOwnerSocketPath(paseoHome, options);
    endpoint = resolved.socketPath;
    unixDirectory = resolved.directory;
    unixUid = resolved.uid;
  }

  const makeServer = options?.createServer ?? createServer;
  const clients = new Set<Socket>();

  const closeNetServer = (server: ReturnType<typeof makeServer>): Promise<void> =>
    new Promise<void>((done) => server.close(() => done()));

  const bindServer = async (): Promise<ReturnType<typeof makeServer>> => {
    if (!windows) {
      await ensurePrivateUnixDirectory(unixDirectory!, unixUid!);
      await removeStaleUnixSocket(endpoint);
    }

    let ready = windows;
    const pendingClients = new Set<Socket>();
    const server = makeServer((socket) => {
      clients.add(socket);
      socket.once("close", () => {
        clients.delete(socket);
        pendingClients.delete(socket);
      });
      // Hold connections opened before Unix chmod 0600 completes; destroy them before flipping ready.
      if (!ready) {
        pendingClients.add(socket);
        socket.pause();
        return;
      }
      ownerSockets.add(socket);
      httpServer.emit("connection", socket);
    });

    await new Promise<void>((ok, fail) => {
      server.once("error", fail);
      server.listen({ path: endpoint, readableAll: false, writableAll: false }, () => {
        server.off("error", fail);
        ok();
      });
    });

    if (!windows) {
      try {
        await enforceUnixSocketMode(endpoint, unixUid!);
        for (const socket of pendingClients) socket.destroy();
        pendingClients.clear();
        ready = true;
      } catch (error) {
        for (const socket of pendingClients) socket.destroy();
        pendingClients.clear();
        await closeNetServer(server).catch(() => undefined);
        await unlink(endpoint).catch((unlinkError: NodeJS.ErrnoException) => {
          if (unlinkError.code !== "ENOENT") throw unlinkError;
        });
        throw error;
      }
    }

    return server;
  };

  let currentServer = await bindServer();
  let isClosed = false;
  let closed: Promise<void> | null = null;
  let restoring: Promise<void> | null = null;
  const retiredCloses = new Set<Promise<void>>();

  const restoreUnixSocketIfMissing = async (): Promise<void> => {
    if (isClosed || windows) return;
    try {
      await lstat(endpoint);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
    if (isClosed) return;

    const nextServer = await bindServer();
    if (isClosed) {
      await closeNetServer(nextServer).catch(() => undefined);
      await unlink(endpoint).catch((unlinkError: NodeJS.ErrnoException) => {
        if (unlinkError.code !== "ENOENT") throw unlinkError;
      });
      return;
    }

    const previousServer = currentServer;
    currentServer = nextServer;
    const retired = closeNetServer(previousServer).finally(() => retiredCloses.delete(retired));
    retiredCloses.add(retired);
  };

  const checkIntervalMs = options?.socketCheckIntervalMs ?? DEFAULT_UNIX_SOCKET_CHECK_INTERVAL_MS;
  const checkTimer =
    !windows && checkIntervalMs > 0
      ? setInterval(() => {
          if (isClosed || restoring) return;
          restoring = restoreUnixSocketIfMissing()
            .catch(() => undefined)
            .finally(() => {
              restoring = null;
            });
        }, checkIntervalMs)
      : null;
  checkTimer?.unref?.();

  const close = (): Promise<void> => {
    if (closed) return closed;
    isClosed = true;
    if (checkTimer) clearInterval(checkTimer);
    closed = (async () => {
      if (restoring) await restoring;
      for (const socket of clients) socket.destroy();
      await closeNetServer(currentServer);
      await Promise.allSettled([...retiredCloses]);
      if (!windows) {
        await unlink(endpoint).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    })();
    return closed;
  };

  return { endpoint, close };
}

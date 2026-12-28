import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import {
  createConnection,
  type ListenOptions,
  type Server as NetServer,
  type Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { isOwnerSocket, removeStaleUnixSocket, startOwnerListener } from "./owner-ipc.js";

describe("owner-ipc", () => {
  test.skipIf(process.platform === "win32")(
    "Unix uses XDG_RUNTIME_DIR/paseo with 0700 dir and 0600 socket without chmodding PASEO_HOME",
    async () => {
      const root = await mkdtemp(join("/tmp", "p-own-xdg-"));
      const xdgRuntimeDir = join(root, "xdg");
      // Deliberately long PASEO_HOME (> 110 bytes) with mode 0755 to verify no symlink hack and no home chmod.
      const paseoHome = join(
        root,
        "a-very-long-home-path-segment-that-exceeds-sockaddr-un-limits-on-macos-and-linux",
        "nested-home-directory-for-wsl-docker-nfs",
      );
      await mkdir(paseoHome, { recursive: true });
      await chmod(paseoHome, 0o755);

      const httpServer = createHttpServer((_req, res) => {
        res.end("ok");
      });
      const listener = await startOwnerListener(paseoHome, httpServer, {
        env: { XDG_RUNTIME_DIR: xdgRuntimeDir },
      });

      try {
        expect(listener).not.toBeNull();
        const endpoint = listener!.endpoint;
        expect(dirname(endpoint)).toBe(join(xdgRuntimeDir, "paseo"));
        expect(endpoint).toMatch(/\/owner-[0-9a-f]{16}\.sock$/);

        expect((await stat(dirname(endpoint))).mode & 0o777).toBe(0o700);
        expect((await lstat(dirname(endpoint))).isSymbolicLink()).toBe(false);
        expect((await stat(endpoint)).mode & 0o777).toBe(0o600);
        // PASEO_HOME permissions must not be mutated.
        expect((await stat(paseoHome)).mode & 0o777).toBe(0o755);

        // Connected sockets are marked as owner sockets and forwarded to httpServer.
        const observedOwner = new Promise<boolean>((resolve) => {
          httpServer.once("connection", (socket) => resolve(isOwnerSocket(socket)));
        });
        const client = createConnection(endpoint);
        await expect(observedOwner).resolves.toBe(true);
        client.destroy();

        // A live socket cannot be hijacked by another startOwnerListener call.
        await expect(
          startOwnerListener(paseoHome, createHttpServer(), {
            env: { XDG_RUNTIME_DIR: xdgRuntimeDir },
          }),
        ).rejects.toThrow("Unix socket is in use");
      } finally {
        await listener?.close();
        await rm(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test.skipIf(process.platform === "win32")(
    "Unix falls back to os.tmpdir()/paseo-<uid> when XDG_RUNTIME_DIR is unset and tolerates ENOENT on close",
    async () => {
      const root = await mkdtemp(join("/tmp", "p-own-tmp-"));
      const customTmp = join(root, "tmp");
      const paseoHome = join(root, "home");
      await mkdir(customTmp, { recursive: true });
      await mkdir(paseoHome, { recursive: true });

      const listener = await startOwnerListener(paseoHome, createHttpServer(), {
        env: {},
        tmpDir: customTmp,
      });

      try {
        expect(listener).not.toBeNull();
        const uid = process.getuid!();
        expect(dirname(listener!.endpoint)).toBe(join(customTmp, `paseo-${uid}`));
        expect((await stat(dirname(listener!.endpoint))).mode & 0o777).toBe(0o700);
        expect((await stat(listener!.endpoint)).mode & 0o777).toBe(0o600);

        // Simulate OS temp directory reaping before close().
        await rm(dirname(listener!.endpoint), { recursive: true, force: true });
        await expect(listener!.close()).resolves.toBeUndefined();
        // Calling close() twice is idempotent.
        await expect(listener!.close()).resolves.toBeUndefined();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "Unix recreates the owner socket and directory when deleted while running",
    async () => {
      const root = await mkdtemp(join("/tmp", "p-own-recreate-"));
      const customTmp = join(root, "tmp");
      const paseoHome = join(root, "home");
      await mkdir(customTmp, { recursive: true });
      await mkdir(paseoHome, { recursive: true });

      const httpServer = createHttpServer((_req, res) => {
        res.end("ok");
      });
      const listener = await startOwnerListener(paseoHome, httpServer, {
        env: {},
        tmpDir: customTmp,
        socketCheckIntervalMs: 50,
      });

      try {
        expect(listener).not.toBeNull();
        const endpoint = listener!.endpoint;
        const dir = dirname(endpoint);
        const initialInode = (await stat(endpoint)).ino;

        // Simulate another process wiping the runtime socket directory while the daemon is live.
        await rm(dir, { recursive: true, force: true });

        // Wait for the periodic check to recreate the directory and socket.
        const deadline = Date.now() + 2_000;
        let recreated = false;
        while (Date.now() < deadline) {
          const info = await stat(endpoint).catch(() => null);
          if (info && info.ino !== initialInode) {
            recreated = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }

        expect(recreated).toBe(true);
        expect((await stat(dir)).mode & 0o777).toBe(0o700);
        expect((await stat(endpoint)).mode & 0o777).toBe(0o600);

        const observedOwner = new Promise<boolean>((resolve) => {
          httpServer.once("connection", (socket) => resolve(isOwnerSocket(socket)));
        });
        const client = createConnection(endpoint);
        await expect(observedOwner).resolves.toBe(true);
        client.destroy();
      } finally {
        await listener?.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "Unix refuses non-socket files, refuses symlinked IPC dir, and removes stale sockets",
    async () => {
      const root = await mkdtemp(join("/tmp", "p-own-stale-"));
      const xdgRuntimeDir = join(root, "xdg");
      const paseoHome = join(root, "home");
      await mkdir(paseoHome, { recursive: true });

      try {
        // Symlinked runtime directory is refused.
        const decoy = join(root, "decoy");
        await mkdir(decoy, { recursive: true });
        await mkdir(xdgRuntimeDir, { recursive: true });
        await symlink(decoy, join(xdgRuntimeDir, "paseo"));
        await expect(
          startOwnerListener(paseoHome, createHttpServer(), {
            env: { XDG_RUNTIME_DIR: xdgRuntimeDir },
          }),
        ).rejects.toThrow("Unsafe local IPC directory");
        await rm(join(xdgRuntimeDir, "paseo"));

        // Non-socket file at socket path is refused without deletion.
        const first = await startOwnerListener(paseoHome, createHttpServer(), {
          env: { XDG_RUNTIME_DIR: xdgRuntimeDir },
        });
        const socketPath = first!.endpoint;
        await first!.close();

        await writeFile(socketPath, "keep-me");
        await expect(
          startOwnerListener(paseoHome, createHttpServer(), {
            env: { XDG_RUNTIME_DIR: xdgRuntimeDir },
          }),
        ).rejects.toThrow("non-socket");
        expect(await readFile(socketPath, "utf8")).toBe("keep-me");
        await rm(socketPath);

        // Stale socket left by a crashed process is removed cleanly.
        execFileSync(process.execPath, [
          "-e",
          "require('node:net').createServer().listen(process.argv[1],()=>process.exit(0))",
          socketPath,
        ]);
        const recovered = await startOwnerListener(paseoHome, createHttpServer(), {
          env: { XDG_RUNTIME_DIR: xdgRuntimeDir },
        });
        expect(recovered?.endpoint).toBe(socketPath);
        await recovered?.close();
        await expect(stat(socketPath)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test.skipIf(process.platform === "win32")(
    "Unix switches to /tmp/paseo-<uid> when XDG_RUNTIME_DIR or tmpDir would exceed the 103-byte sun_path limit",
    async () => {
      const root = await mkdtemp(join("/tmp", "p-own-long-"));
      const longXdg = join(
        root,
        "a-very-long-xdg-runtime-dir-path-exceeding-seventy-bytes-for-macos-sun-path-limit",
      );
      const longTmp = join(
        root,
        "a-very-long-os-tmpdir-path-exceeding-seventy-bytes-like-macos-var-folders-t",
      );
      const paseoHomeA = join(root, "home-a");
      const paseoHomeB = join(root, "home-b");
      await mkdir(longXdg, { recursive: true });
      await mkdir(longTmp, { recursive: true });
      await mkdir(paseoHomeA, { recursive: true });
      await mkdir(paseoHomeB, { recursive: true });

      const uid = process.getuid!();
      const expectedDir = join("/tmp", `paseo-${uid}`);
      let listenerA: Awaited<ReturnType<typeof startOwnerListener>> = null;
      let listenerB: Awaited<ReturnType<typeof startOwnerListener>> = null;

      try {
        listenerA = await startOwnerListener(paseoHomeA, createHttpServer(), {
          env: { XDG_RUNTIME_DIR: longXdg },
        });
        listenerB = await startOwnerListener(paseoHomeB, createHttpServer(), {
          env: {},
          tmpDir: longTmp,
        });
        for (const listener of [listenerA, listenerB]) {
          expect(listener).not.toBeNull();
          const endpoint = listener!.endpoint;
          expect(Buffer.byteLength(endpoint)).toBeLessThanOrEqual(103);
          expect(dirname(endpoint)).toBe(expectedDir);
          expect((await stat(dirname(endpoint))).mode & 0o777).toBe(0o700);
          expect((await stat(endpoint)).mode & 0o777).toBe(0o600);
        }
      } finally {
        await listenerA?.close();
        await listenerB?.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "removeStaleUnixSocket uses generic Unix socket wording for non-owner sockets",
    async () => {
      const root = await mkdtemp(join("/tmp", "p-stale-"));
      const socketPath = join(root, "custom.sock");
      const server = createHttpServer();
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      try {
        await expect(removeStaleUnixSocket(socketPath)).rejects.toThrow("Unix socket is in use");
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("Windows uses a fresh 128-bit random named pipe with readableAll: false and writableAll: false (zero PowerShell)", async () => {
    const listenCalls: ListenOptions[] = [];
    const handlers: Array<(socket: Socket) => void> = [];
    const closedServers: number[] = [];

    const fakeCreateServer = ((handler?: (socket: Socket) => void) => {
      const idx = handlers.length;
      if (handler) handlers.push(handler);
      const emitter = new EventEmitter() as NetServer;
      emitter.listen = ((options: ListenOptions, cb?: () => void) => {
        listenCalls.push(options);
        queueMicrotask(() => cb?.());
        return emitter;
      }) as NetServer["listen"];
      emitter.close = ((cb?: (err?: Error) => void) => {
        closedServers.push(idx);
        queueMicrotask(() => cb?.());
        return emitter;
      }) as NetServer["close"];
      return emitter;
    }) as typeof import("node:net").createServer;

    const httpA = createHttpServer();
    const httpB = createHttpServer();
    const listenerA = await startOwnerListener("C:\\Users\\alice\\.paseo", httpA, {
      platform: "win32",
      createServer: fakeCreateServer,
    });
    const listenerB = await startOwnerListener("C:\\Users\\alice\\.paseo", httpB, {
      platform: "win32",
      createServer: fakeCreateServer,
    });

    expect(listenerA).not.toBeNull();
    expect(listenerB).not.toBeNull();
    expect(listenerA!.endpoint).toMatch(/^\\\\\.\\pipe\\paseo-owner-[0-9a-f]{32}$/);
    expect(listenerB!.endpoint).toMatch(/^\\\\\.\\pipe\\paseo-owner-[0-9a-f]{32}$/);
    expect(listenerA!.endpoint).not.toBe(listenerB!.endpoint);

    expect(listenCalls).toEqual([
      { path: listenerA!.endpoint, readableAll: false, writableAll: false },
      { path: listenerB!.endpoint, readableAll: false, writableAll: false },
    ]);

    // Verify accepted sockets are marked as owner sockets and forwarded to httpServer.
    const forwarded: Socket[] = [];
    httpA.on("connection", (socket) => forwarded.push(socket));
    const fakeSocket = Object.assign(new EventEmitter(), {
      destroy() {},
      pause() {},
    }) as unknown as Socket;
    handlers[0]!(fakeSocket);
    expect(forwarded).toEqual([fakeSocket]);
    expect(isOwnerSocket(fakeSocket)).toBe(true);

    await listenerA!.close();
    await listenerB!.close();
    expect(closedServers).toEqual([0, 1]);
  });

  test.runIf(process.platform === "win32")(
    "Windows real named pipe accepts owner connections and closes cleanly",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "paseo-owner-win-"));
      const httpServer = createHttpServer();
      const listener = await startOwnerListener(root, httpServer);
      try {
        expect(listener).not.toBeNull();
        expect(listener!.endpoint).toMatch(/^\\\\\.\\pipe\\paseo-owner-[0-9a-f]{32}$/);

        const observedOwner = new Promise<boolean>((resolve) => {
          httpServer.once("connection", (socket) => resolve(isOwnerSocket(socket)));
        });
        const client = createConnection(listener!.endpoint);
        await expect(observedOwner).resolves.toBe(true);
        client.destroy();
      } finally {
        await listener?.close();
        await rm(root, { recursive: true, force: true });
      }
    },
    30_000,
  );
});

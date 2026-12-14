import { afterEach, describe, expect, test } from "vitest";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import type { Command } from "commander";
import { WebSocketServer } from "ws";
import { readPersistedConfig } from "@getpaseo/server/configuration";
import { readDaemonInstance } from "@getpaseo/server/daemon-control";
import { isBearerTokenValidAsync } from "@getpaseo/server/auth";
import {
  persistDaemonPasswordHash,
  runSetPasswordCommand,
  type PromptPassword,
} from "./set-password.js";

function promptSequence(values: string[]): PromptPassword {
  return async () => {
    const value = values.shift();
    if (value === undefined) {
      throw new Error("prompt called too many times");
    }
    return value;
  };
}

async function startFakeSetPasswordServer(options: { expectedToken: string }) {
  const seenHellos: Array<{ auth?: { kind?: string; token?: string; password?: string } }> = [];
  const seenSetRequests: Array<{ password: string | null; currentPassword?: string }> = [];
  let acceptLocalCredential = false;

  const server = http.createServer();
  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (ws) => {
    let localAuth = false;
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as {
        type: string;
        auth?: { kind?: string; token?: string; password?: string };
        message?: {
          type?: string;
          requestId?: string;
          password?: string | null;
          currentPassword?: string;
        };
      };
      if (frame.type === "hello") {
        seenHellos.push({ auth: frame.auth });
        if (frame.auth?.kind === "localCredential") {
          if (!acceptLocalCredential || frame.auth.token !== options.expectedToken) {
            ws.send(
              JSON.stringify({
                type: "hello.rejected",
                reason: "incorrect_password",
                accepts: ["password"],
              }),
            );
            ws.close(4401, "Incorrect password");
            return;
          }
          localAuth = true;
        } else if (frame.auth?.kind !== "password" || frame.auth.password !== "old-secret") {
          ws.send(
            JSON.stringify({
              type: "hello.rejected",
              reason: "incorrect_password",
              accepts: ["password"],
            }),
          );
          ws.close(4401, "Incorrect password");
          return;
        }
        ws.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                protocolVersion: 1,
                serverId: "srv_cli_pw_test",
                hostname: "test-host",
                version: "0.21.0",
                permissions: ["workspace.read", "workspace.write"],
                passwordConfigured: true,
                passwordManagedByEnv: false,
                localCredentialAuth: localAuth,
                features: { daemonPasswordManagement: true },
              },
            },
          }),
        );
        return;
      }
      if (
        frame.type === "session" &&
        frame.message?.type === "daemon.auth.password.set.request" &&
        typeof frame.message.requestId === "string"
      ) {
        seenSetRequests.push({
          password: frame.message.password ?? null,
          ...(frame.message.currentPassword !== undefined
            ? { currentPassword: frame.message.currentPassword }
            : {}),
        });
        ws.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "daemon.auth.password.set.response",
              payload: {
                requestId: frame.message.requestId,
                passwordConfigured: frame.message.password !== null,
                disconnectedSessionCount: 0,
              },
            },
          }),
        );
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address");
  }
  return {
    listen: `127.0.0.1:${address.port}`,
    seenHellos,
    seenSetRequests,
    setAcceptLocalCredential: (value: boolean) => {
      acceptLocalCredential = value;
    },
    close: async () => {
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("daemon set-password command", () => {
  const homes: string[] = [];

  afterEach(async () => {
    while (homes.length > 0) {
      await rm(homes.pop()!, { recursive: true, force: true });
    }
  });

  test("sets and removes password offline when daemon is stopped without telling user to restart", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-cli-pw-"));
    homes.push(home);

    const setRes = await runSetPasswordCommand(
      {
        home,
        daemonTarget: { kind: "instance", home },
        promptPassword: promptSequence(["offline-secret", "offline-secret"]),
      },
      {} as Command,
    );
    expect(setRes.data.action).toBe("password_set");
    expect(setRes.data.appliedLive).toBe(false);
    expect(setRes.data.message).not.toMatch(/Restart the daemon/i);
    const hash = readPersistedConfig(home).daemon?.auth?.password;
    expect(hash).toBeTruthy();
    expect(await isBearerTokenValidAsync({ password: hash, token: "offline-secret" })).toBe(true);

    const removeRes = await runSetPasswordCommand(
      {
        home,
        remove: true,
        daemonTarget: { kind: "instance", home },
      },
      {} as Command,
    );
    expect(removeRes.data.action).toBe("password_removed");
    expect(removeRes.data.appliedLive).toBe(false);
    expect(removeRes.data.message).not.toMatch(/Restart the daemon/i);
    expect(readPersistedConfig(home).daemon?.auth?.password).toBeUndefined();
  });

  test("rejects passwords over 72 UTF-8 bytes", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-cli-pw-len-"));
    homes.push(home);

    const tooLong = "🔐".repeat(19);
    await expect(
      runSetPasswordCommand(
        {
          home,
          daemonTarget: { kind: "instance", home },
          promptPassword: promptSequence([tooLong, tooLong]),
        },
        {} as Command,
      ),
    ).rejects.toMatchObject({ code: "INVALID_PASSWORD" });
  });

  test("applies live via RPC when a daemon client is reachable", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-cli-pw-live-"));
    homes.push(home);
    const calls: Array<{ password: string | null }> = [];
    let closed = false;

    const fakeClient = {
      getLastServerInfoMessage: () => ({
        features: { daemonPasswordManagement: true },
      }),
      setDaemonPassword: async (input: { password: string | null }) => {
        calls.push(input);
        return {
          requestId: "req-1",
          passwordConfigured: input.password !== null,
          disconnectedSessionCount: input.password !== null ? 2 : 0,
        };
      },
      close: async () => {
        closed = true;
      },
    };

    const setRes = await runSetPasswordCommand(
      {
        home,
        daemonTarget: { kind: "instance", home },
        promptPassword: promptSequence(["live-secret", "live-secret"]),
        connectLiveClient: async () => fakeClient,
      },
      {} as Command,
    );
    expect(setRes.data.action).toBe("password_set");
    expect(setRes.data.appliedLive).toBe(true);
    expect(setRes.data.disconnectedSessionCount).toBe(2);
    expect(setRes.data.message).toContain("Disconnected 2 other remote sessions.");
    expect(closed).toBe(true);

    const removeRes = await runSetPasswordCommand(
      {
        home,
        remove: true,
        daemonTarget: { kind: "instance", home },
        connectLiveClient: async () => fakeClient,
      },
      {} as Command,
    );
    expect(removeRes.data.action).toBe("password_removed");
    expect(removeRes.data.appliedLive).toBe(true);
    expect(calls).toEqual([{ password: "live-secret" }, { password: null }]);
  });

  test("persistDaemonPasswordHash removes empty auth object cleanly", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-cli-pw-persist-"));
    homes.push(home);

    const validHash = "$2b$12$OLxyuuP9uLK30Uzc4wQX0O6liuU/Q1t5P2b0Ebf36mULvpVK3DRZW";
    persistDaemonPasswordHash(home, validHash);
    expect(readPersistedConfig(home).daemon?.auth?.password).toBe(validHash);

    persistDaemonPasswordHash(home, null);
    expect(readPersistedConfig(home).daemon?.auth).toBeUndefined();
  });

  test("does not silently write offline config when a daemon process is running but unreachable", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-cli-pw-running-fail-"));
    homes.push(home);

    // Write a valid live PID lock (current process PID) pointing to an unreachable loopback port.
    await writeFile(
      path.join(home, "paseo.pid"),
      JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        hostname: hostname(),
        uid: typeof process.getuid === "function" ? process.getuid() : 0,
        listen: "127.0.0.1:1",
      }),
    );
    expect(await readDaemonInstance(home)).toMatchObject({
      pid: process.pid,
      listen: "127.0.0.1:1",
    });

    await expect(
      runSetPasswordCommand(
        {
          home,
          daemonTarget: { kind: "instance", home },
          promptPassword: promptSequence(["never-written", "never-written"]),
        },
        {} as Command,
      ),
    ).rejects.toMatchObject({
      code: "DAEMON_UNREACHABLE",
      message: expect.stringContaining("Cannot connect to daemon"),
    });

    // Persisted config must NOT have been silently mutated on connection failure.
    expect(readPersistedConfig(home).daemon?.auth?.password).toBeUndefined();
  });

  test("falls back to PASEO_PASSWORD when daemon rejects localCredential on set-password", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-cli-pw-fallback-"));
    homes.push(home);
    const previousPassword = process.env.PASEO_PASSWORD;
    const token = "b".repeat(43);
    const fakeServer = await startFakeSetPasswordServer({ expectedToken: token });
    await writeFile(
      path.join(home, "paseo.pid"),
      JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        hostname: hostname(),
        uid: typeof process.getuid === "function" ? process.getuid() : 0,
        listen: fakeServer.listen,
      }),
    );
    await writeFile(path.join(home, "local-credential"), `${token}\n`);

    try {
      process.env.PASEO_PASSWORD = "old-secret";
      const okRes = await runSetPasswordCommand(
        {
          home,
          daemonTarget: { kind: "instance", home },
          promptPassword: promptSequence(["new-secret", "new-secret"]),
        },
        {} as Command,
      );
      expect(okRes.data.appliedLive).toBe(true);
      expect(okRes.data.action).toBe("password_set");
      expect(fakeServer.seenHellos).toEqual([
        { auth: { kind: "localCredential", token } },
        { auth: { kind: "password", password: "old-secret" } },
      ]);
      expect(fakeServer.seenSetRequests).toEqual([
        { password: "new-secret", currentPassword: "old-secret" },
      ]);

      process.env.PASEO_PASSWORD = "wrong-secret";
      await expect(
        runSetPasswordCommand(
          {
            home,
            daemonTarget: { kind: "instance", home },
            promptPassword: promptSequence(["new-secret", "new-secret"]),
          },
          {} as Command,
        ),
      ).rejects.toMatchObject({
        code: "AUTH_FAILED",
        message: expect.stringContaining("Incorrect password"),
      });

      // Happy path: when localCredential is accepted, password is not needed or sent.
      fakeServer.seenHellos.length = 0;
      fakeServer.seenSetRequests.length = 0;
      fakeServer.setAcceptLocalCredential(true);
      const localRes = await runSetPasswordCommand(
        {
          home,
          daemonTarget: { kind: "instance", home },
          promptPassword: promptSequence(["local-secret", "local-secret"]),
        },
        {} as Command,
      );
      expect(localRes.data.appliedLive).toBe(true);
      expect(fakeServer.seenHellos).toEqual([{ auth: { kind: "localCredential", token } }]);
      expect(fakeServer.seenSetRequests).toEqual([{ password: "local-secret" }]);
    } finally {
      if (previousPassword === undefined) delete process.env.PASEO_PASSWORD;
      else process.env.PASEO_PASSWORD = previousPassword;
      await fakeServer.close();
    }
  });
});

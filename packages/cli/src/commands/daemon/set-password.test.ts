import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { afterEach, describe, expect, test } from "vitest";
import http from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import type { Command } from "commander";
import { WebSocketServer } from "ws";
import { readPersistedConfig } from "@getpaseo/server/configuration";
import { readDaemonInstance } from "@getpaseo/server/daemon-control";
import { openOfflineAccess } from "@getpaseo/server/access-offline";
import { isBearerTokenValidAsync } from "@getpaseo/server/auth";
import { connectToDaemon } from "../../utils/client.js";
import {
  persistDaemonPasswordHash,
  runSetPasswordCommand,
  setDaemonPasswordInConfig,
  type PromptPassword,
  type LivePasswordClient,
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

async function startFakeSetPasswordServer(home: string, ipc: boolean) {
  const seenHellos: Array<{ auth?: { kind?: string; token?: string; password?: string } }> = [];
  const seenSetRequests: Array<{ password: string | null; currentPassword?: string }> = [];

  const server = http.createServer();
  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (ws) => {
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
                localCredentialAuth: ipc,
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

  const testIpcEndpoint =
    process.platform === "win32"
      ? `\\\\.\\pipe\\paseo-test-${randomBytes(8).toString("hex")}`
      : path.join(home, "test-owner.sock");

  await new Promise<void>((resolve) => {
    if (ipc) server.listen(testIpcEndpoint, resolve);
    else server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return {
    listen: address && typeof address !== "string" ? `127.0.0.1:${address.port}` : "127.0.0.1:1",
    ipcEndpoint: ipc ? testIpcEndpoint : undefined,
    seenHellos,
    seenSetRequests,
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
    // Looking for who loses access creates no access state.
    expect(existsSync(path.join(home, "paseo.db"))).toBe(false);
  });

  test("preserves other config fields and replaces the hash already saved", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-cli-pw-preserve-"));
    homes.push(home);
    const configPath = path.join(home, "config.json");
    await writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        daemon: { listen: "127.0.0.1:9999", relay: { enabled: false } },
        app: { baseUrl: "https://app.paseo.sh" },
      }),
    );

    const written = await setDaemonPasswordInConfig("shared-secret", { home });
    expect(written.configPath).toBe(configPath);
    expect(written.restartCommand).toBe(`paseo daemon restart --home ${JSON.stringify(home)}`);
    const config = JSON.parse(await readFile(configPath, "utf-8"));
    expect(config.daemon.listen).toBe("127.0.0.1:9999");
    expect(config.daemon.relay.enabled).toBe(false);
    expect(config.app.baseUrl).toBe("https://app.paseo.sh");
    const firstHash = config.daemon.auth.password;
    expect(firstHash).toMatch(/^\$2[aby]\$12\$/);
    expect(await isBearerTokenValidAsync({ password: firstHash, token: "shared-secret" })).toBe(
      true,
    );

    await runSetPasswordCommand(
      {
        home,
        daemonTarget: { kind: "instance", home },
        promptPassword: promptSequence(["new-secret", "new-secret"]),
      },
      {} as Command,
    );
    const hash = readPersistedConfig(home).daemon?.auth?.password;
    expect(hash).toBeTruthy();
    expect(await isBearerTokenValidAsync({ password: hash, token: "new-secret" })).toBe(true);
    // Four cost-12 bcrypt operations overrun the 5 s default on a loaded machine.
  }, 30_000);

  test("refuses a mismatched confirmation", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-cli-pw-mismatch-"));
    homes.push(home);

    await expect(
      runSetPasswordCommand(
        {
          home,
          daemonTarget: { kind: "instance", home },
          promptPassword: promptSequence(["first-secret", "second-secret"]),
        },
        {} as Command,
      ),
    ).rejects.toMatchObject({ code: "PASSWORD_MISMATCH" });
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

  test.each([
    { disconnected: 0, message: "Daemon password removed." },
    { disconnected: 1, message: "Daemon password removed.\nDisconnected 1 other remote session." },
    { disconnected: 3, message: "Daemon password removed.\nDisconnected 3 other remote sessions." },
  ])(
    "says how many sessions a removal disconnected: $disconnected",
    async ({ disconnected, message }) => {
      const home = await mkdtemp(path.join(tmpdir(), "paseo-cli-pw-removed-"));
      homes.push(home);

      const result = await runSetPasswordCommand(
        {
          home,
          remove: true,
          daemonTarget: { kind: "instance", home },
          connectLiveClient: async () => ({
            getLastServerInfoMessage: () => ({ features: { daemonPasswordManagement: true } }),
            setDaemonPassword: async () => ({
              passwordConfigured: false,
              disconnectedSessionCount: disconnected,
            }),
            close: async () => {},
          }),
        },
        {} as Command,
      );

      expect(result.data.message).toBe(
        `${message}\nNo sign-in required: anyone who can reach this host can connect.`,
      );
    },
  );

  const INVITE_ONLY = "Invite required: only people you invite can connect.";
  const RELAY_INVITE_ONLY =
    "No sign-in required on direct connections: invite required over the relay.";
  const ANYONE = "No sign-in required: anyone who can reach this host can connect.";

  /** [access control, invite-only relay, who can connect once the password is gone] */
  const removals = [
    { mode: "protected", relayRequiresAuth: true, whoCanConnect: INVITE_ONLY },
    { mode: "protected", relayRequiresAuth: false, whoCanConnect: INVITE_ONLY },
    { mode: "open", relayRequiresAuth: true, whoCanConnect: RELAY_INVITE_ONLY },
    { mode: "open", relayRequiresAuth: false, whoCanConnect: ANYONE },
  ] as const;

  async function removeFromStoppedHost(home: string): Promise<string> {
    const result = await runSetPasswordCommand(
      { home, remove: true, daemonTarget: { kind: "instance", home } },
      {} as Command,
    );
    return result.data.message;
  }

  async function removeFromRunningHost(
    client: Pick<LivePasswordClient, "getLastServerInfoMessage" | "getAccessStatus">,
  ): Promise<string> {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-cli-pw-running-"));
    homes.push(home);
    const result = await runSetPasswordCommand(
      {
        home,
        remove: true,
        daemonTarget: { kind: "instance", home },
        connectLiveClient: async () => ({
          ...client,
          setDaemonPassword: async () => ({
            passwordConfigured: false,
            disconnectedSessionCount: 0,
          }),
          close: async () => {},
        }),
      },
      {} as Command,
    );
    return result.data.message;
  }

  const hostWithAccounts = () => ({
    features: { daemonPasswordManagement: true, daemonAccounts: true },
  });

  test.each(removals)(
    "says who can connect after a removal on a stopped host: $mode, relay invites $relayRequiresAuth",
    async ({ mode, relayRequiresAuth, whoCanConnect }) => {
      const home = await mkdtemp(path.join(tmpdir(), "paseo-cli-pw-stopped-"));
      homes.push(home);
      await setDaemonPasswordInConfig("shared-secret", { home });
      const access = await openOfflineAccess({ paseoHome: home });
      access.setPolicy({ mode, ...(relayRequiresAuth ? { relayRequiresAuth } : {}) });
      access.close();

      expect(await removeFromStoppedHost(home)).toBe(
        `Password removed from ${path.join(home, "config.json")}\n${whoCanConnect}`,
      );
    },
  );

  test.each(removals)(
    "says who can connect after a removal on a running host: $mode, relay invites $relayRequiresAuth",
    async ({ mode, relayRequiresAuth, whoCanConnect }) => {
      const message = await removeFromRunningHost({
        getLastServerInfoMessage: hostWithAccounts,
        getAccessStatus: async () => ({ policy: { mode, relayRequiresAuth } }),
      });

      expect(message).toBe(`Daemon password removed.\n${whoCanConnect}`);
    },
  );

  test("says anyone can connect after a removal on a running host without accounts", async () => {
    const message = await removeFromRunningHost({
      getLastServerInfoMessage: () => ({ features: { daemonPasswordManagement: true } }),
      getAccessStatus: async () => {
        throw new Error("Unknown request type");
      },
    });

    expect(message).toBe(`Daemon password removed.\n${ANYONE}`);
  });

  test("says who can connect after writing the removal for an older running host", async () => {
    const message = await removeFromRunningHost({
      getLastServerInfoMessage: () => ({ features: {} }),
      getAccessStatus: async () => {
        throw new Error("Unknown request type");
      },
    });

    expect(message).toContain("Restart the daemon for the change to take effect.");
    expect(message.endsWith(`\n${ANYONE}`)).toBe(true);
  });

  test("removes the password of a running host that cannot say who can connect", async () => {
    const message = await removeFromRunningHost({
      getLastServerInfoMessage: hostWithAccounts,
      getAccessStatus: async () => {
        throw new Error("Request timed out");
      },
    });

    expect(message).toBe("Daemon password removed.");
  });

  test("removes the password of a stopped host whose database cannot be read", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-cli-pw-damaged-"));
    homes.push(home);
    await setDaemonPasswordInConfig("shared-secret", { home });
    await writeFile(path.join(home, "paseo.db"), "not a database");

    const result = await runSetPasswordCommand(
      { home, remove: true, daemonTarget: { kind: "instance", home } },
      {} as Command,
    );

    expect(result.data.passwordConfigured).toBe(false);
    expect(readPersistedConfig(home).daemon?.auth?.password).toBeUndefined();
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

  test.each([true, false])(
    "sets the password using the advertised transport (IPC available: %s)",
    async (ipc) => {
      const home = await mkdtemp(path.join(tmpdir(), "paseo-cli-pw-fallback-"));
      homes.push(home);
      const previousPassword = process.env.PASEO_PASSWORD;
      const fakeServer = await startFakeSetPasswordServer(home, ipc);
      await writeFile(
        path.join(home, "paseo.pid"),
        JSON.stringify({
          pid: process.pid,
          startedAt: new Date().toISOString(),
          hostname: hostname(),
          uid: typeof process.getuid === "function" ? process.getuid() : 0,
          listen: fakeServer.listen,
          ...(fakeServer.ipcEndpoint ? { ownerEndpoint: fakeServer.ipcEndpoint } : {}),
        }),
      );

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
          { auth: ipc ? undefined : { kind: "password", password: "old-secret" } },
        ]);
        expect(fakeServer.seenSetRequests).toEqual([
          { password: "new-secret", ...(ipc ? {} : { currentPassword: "old-secret" }) },
        ]);
      } finally {
        if (previousPassword === undefined) delete process.env.PASEO_PASSWORD;
        else process.env.PASEO_PASSWORD = previousPassword;
        await fakeServer.close();
      }
    },
  );

  test("COMPAT(ownerIpc): authenticates against a pre-IPC daemon (no ownerEndpoint) using legacy local-credential", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-cli-pre-ipc-compat-"));
    homes.push(home);
    const previousPassword = process.env.PASEO_PASSWORD;
    const previousHome = process.env.PASEO_HOME;
    const legacyToken = randomBytes(32).toString("base64url");
    const fakeServer = await startFakeSetPasswordServer(home, false);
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
    await writeFile(path.join(home, "local-credential"), `${legacyToken}\n`, { mode: 0o600 });

    try {
      delete process.env.PASEO_PASSWORD;
      process.env.PASEO_HOME = home;

      // 1. Instance target (--home): used by daemon status, daemon restart, daemon stop --keep-terminals, Desktop version probe.
      const instanceClient = await connectToDaemon({
        target: { kind: "instance", home },
        timeout: 2_000,
      });
      await instanceClient.close();

      // 2. Matching endpoint target (--host <listen>): used by Desktop stopCapturedDaemon on upgrade.
      const endpointClient = await connectToDaemon({
        target: { kind: "endpoint", host: fakeServer.listen },
        timeout: 2_000,
      });
      await endpointClient.close();

      expect(fakeServer.seenHellos).toEqual([
        { auth: { kind: "localCredential", token: legacyToken } },
        { auth: { kind: "localCredential", token: legacyToken } },
      ]);

      // 3. Once paseo.pid advertises ownerEndpoint, explicit --host must never send legacy local-credential.
      await writeFile(
        path.join(home, "paseo.pid"),
        JSON.stringify({
          pid: process.pid,
          startedAt: new Date().toISOString(),
          hostname: hostname(),
          uid: typeof process.getuid === "function" ? process.getuid() : 0,
          listen: fakeServer.listen,
          ownerEndpoint: "/tmp/ignored-owner.sock",
        }),
      );
      const explicitTcpClient = await connectToDaemon({
        target: { kind: "endpoint", host: fakeServer.listen },
        timeout: 2_000,
      });
      await explicitTcpClient.close();
      expect(fakeServer.seenHellos[2]).toEqual({ auth: undefined });
    } finally {
      if (previousPassword === undefined) delete process.env.PASEO_PASSWORD;
      else process.env.PASEO_PASSWORD = previousPassword;
      if (previousHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previousHome;
      await fakeServer.close();
    }
  });
});

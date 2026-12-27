#!/usr/bin/env npx tsx

import { existsSync } from "node:fs";
import { connect, createServer } from "node:net";
import { once } from "node:events";
import assert from "node:assert";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { writeTerminalCleanupRecord } from "../../server/src/terminal/terminal-worker-record.js";
import { runLocalPaseo } from "./helpers/local-cli.ts";
import { startTestDaemon } from "./helpers/test-daemon.ts";

console.log("=== Daemon Status Auth ===\n");

// Overlap the real 15-second deadline with the other CLI checks.
// Wait for both fixtures to stop their daemons even if one of the checks fails.
const [localResult, remoteResult] = await Promise.allSettled([
  testStatus(),
  process.platform === "win32" ? undefined : testRemoteTimeout(),
]);
if (localResult.status === "rejected") throw localResult.reason;
if (remoteResult.status === "rejected") throw remoteResult.reason;
if (remoteResult.value !== undefined) assert.notStrictEqual(remoteResult.value, localResult.value);
console.log("=== Daemon Status Auth Tests Passed ===");

async function testStatus() {
  // Status probes every provider CLI on the daemon's PATH, and local status gives the probe 1.5 s.
  // Keep host-installed provider CLIs out so a slow runner cannot time out these checks.
  const emptyPath = await mkdtemp(join(tmpdir(), "paseo status empty path "));
  const daemon = await startTestDaemon({
    env: { PASEO_PASSWORD: "shared-secret", PATH: emptyPath },
  });

  try {
    {
      console.log("Test 1: local status uses the owner socket");
      const result = await runLocalPaseo(["daemon", "status", "--json"], {
        PASEO_HOME: daemon.paseoHome,
        PASEO_HOST: "",
        PASEO_PASSWORD: "",
      });

      assert.strictEqual(result.exitCode, 0, "status should still succeed");
      const status = JSON.parse(result.stdout);

      assert.strictEqual(status.localDaemon, "running");
      assert.strictEqual(status.connectedDaemon, "reachable");
      assert(!("runningAgents" in status), "status should not fetch agent counts");
      assert(!("idleAgents" in status), "status should not fetch agent counts");
      assert.doesNotMatch(status.note ?? "", /Password required|not reachable/i);
      console.log("✓ missing password uses local IPC\n");
    }

    {
      console.log("Test 2: local IPC ignores stale network credentials");
      const result = await runLocalPaseo(["daemon", "status", "--json"], {
        PASEO_HOME: daemon.paseoHome,
        PASEO_PASSWORD: "wrong-secret",
      });
      assert.strictEqual(result.exitCode, 0, result.stderr);
      assert.strictEqual(JSON.parse(result.stdout).connectedDaemon, "reachable");
    }
    {
      console.log("Test 3: explicit TCP uses network authentication even with the same home");
      const args = ["daemon", "status", "--json", "--host", `127.0.0.1:${daemon.port}`];
      const env = { PASEO_HOME: daemon.paseoHome };
      const denied = await runLocalPaseo(args, { ...env, PASEO_PASSWORD: "wrong-secret" });
      assert.strictEqual(denied.exitCode, 1);
      const { error } = JSON.parse(denied.stderr);
      assert.strictEqual(error.code, "AUTH_FAILED");
      assert.match(error.message, /Incorrect password/i);
      assert.doesNotMatch(error.message, /not reachable/i);
      const accepted = await runLocalPaseo(args, { ...env, PASEO_PASSWORD: "shared-secret" });
      assert.strictEqual(accepted.exitCode, 0, accepted.stderr);
      assert.strictEqual(JSON.parse(accepted.stdout).connectedDaemon, "reachable");
    }

    {
      console.log("Test 3b: a client outside the daemon home is asked for PASEO_PASSWORD");
      // A missing or wrong password must never be answered with "start the daemon".
      for (const { password, code, message } of [
        { password: "", code: "AUTH_REQUIRED", message: /Password required/ },
        { password: "wrong-secret", code: "AUTH_FAILED", message: /Incorrect password/ },
      ]) {
        const result = await runLocalPaseo(["ls", "--json"], {
          PASEO_HOST: `127.0.0.1:${daemon.port}`,
          PASEO_PASSWORD: password,
        });
        assert.notStrictEqual(result.exitCode, 0, "ls should fail without a valid password");
        const { error } = JSON.parse(result.stderr);
        assert.strictEqual(error.code, code);
        assert.match(error.message, message);
        assert.match(error.details, /PASEO_PASSWORD/);
        assert.doesNotMatch(error.details, /daemon start/);
      }
    }

    {
      console.log("Regression: workspace ls preserves connection errors");
      const env = {
        PASEO_HOME: daemon.paseoHome,
        PASEO_PASSWORD: "wrong-secret",
      };
      const endpoint =
        process.platform === "win32"
          ? `pipe://\\\\.\\pipe\\${basename(daemon.workDir)}-missing`
          : `unix://${join(daemon.workDir, "missing.sock")}`;
      const cases = [
        {
          args: ["--host", `127.0.0.1:${daemon.port}`],
          code: "AUTH_FAILED",
          message: /: Incorrect password$/,
          remedy: "The daemon rejected the password. Check PASEO_PASSWORD and retry.",
        },
        {
          args: ["--host", endpoint],
          code: "DAEMON_UNREACHABLE",
          message: /: (?:Transport closed$|connect ENOENT )/,
          remedy: "Check the selected endpoint and credentials.",
        },
      ];
      for (const { args, code, message, remedy } of cases) {
        const json = await runLocalPaseo(["workspace", "ls", ...args, "--json"], env);
        const human = await runLocalPaseo(["workspace", "ls", ...args, "--no-color"], env);
        assert.strictEqual(json.exitCode, 1, json.stderr);
        assert.strictEqual(human.exitCode, 1, human.stderr);
        assert.strictEqual(json.stdout, "");
        assert.strictEqual(human.stdout, "");
        assert.doesNotMatch(json.stderr + human.stderr, /shared-secret|wrong-secret/);
        const { error } = JSON.parse(json.stderr);
        assert.strictEqual(error.code, code, json.stderr);
        assert.match(error.message, message, json.stderr);
        assert(error.details.startsWith(remedy), json.stderr);
        assert.strictEqual(human.stderr.trim(), `Error: ${error.message}\n${error.details}`);
      }

      const success = await runLocalPaseo(["workspace", "ls", "--json"], {
        ...env,
        PASEO_PASSWORD: "shared-secret",
      });
      assert.strictEqual(success.exitCode, 0, success.stderr);
      assert.deepStrictEqual(JSON.parse(success.stdout), []);
    }

    {
      console.log("Regression: status exposes unconfirmed terminal cleanup");
      const unresolved = [
        {
          pid: 2_147_483_647,
          role: "terminal program",
          reason: "still alive",
          detail: "fixture cleanup could not confirm termination",
        },
      ];
      const cleanupPath = await writeTerminalCleanupRecord(daemon.paseoHome, {
        recordId: "cli-status-cleanup",
        pid: 2_147_483_646,
        bootId: null,
        createdAt: "1970-01-01T00:00:00.000Z",
        protocolVersion: 1,
        paseoVersion: "0.0.0-test",
        socketPath: join(daemon.paseoHome, "cli-status-cleanup.sock"),
        secret: "cli-status-cleanup-secret",
        terminals: [],
        closing: { unresolved },
      });
      try {
        const env = {
          PASEO_HOME: daemon.paseoHome,
          PASEO_HOST: "",
          PASEO_PASSWORD: "shared-secret",
        };
        const json = await runLocalPaseo(["daemon", "status", "--json"], env);
        const human = await runLocalPaseo(
          ["daemon", "status", "--host", `127.0.0.1:${daemon.port}`, "--no-color"],
          env,
        );
        assert.strictEqual(json.exitCode, 0, json.stderr);
        assert.strictEqual(human.exitCode, 0, human.stderr);
        assert.strictEqual(json.stderr, "");
        assert.strictEqual(human.stderr, "");
        assert.doesNotMatch(json.stdout + human.stdout, /shared-secret|cli-status-cleanup-secret/);
        const status = JSON.parse(json.stdout);
        assert.strictEqual(status.connectedDaemon, "reachable", json.stdout);
        assert.strictEqual(status.note, undefined, json.stdout);
        const cleanupLine = human.stdout
          .split(/\r?\n/)
          .find((line) => line.startsWith("terminalCleanupUnconfirmed: "));
        assert.deepStrictEqual(
          { json: status.terminalCleanupUnconfirmed, human: cleanupLine },
          { json: unresolved, human: `terminalCleanupUnconfirmed: ${JSON.stringify(unresolved)}` },
        );
        console.log("✓ JSON and human status show the cleanup record\n");
      } finally {
        await rm(cleanupPath, { force: true });
      }
    }
  } finally {
    await daemon.stop();
    await rm(emptyPath, { recursive: true, force: true });
  }

  // POSIX executable probing executes --version; Windows resolves executables differently.
  if (process.platform !== "win32") {
    return withSlowProviderDaemon("paseo status slow provider local ", async ({ home, marker }) => {
      console.log("Test 4: local status separates authenticated reachability from slow details");
      const local = await runLocalPaseo(["daemon", "status", "--home", home, "--json"], {
        PASEO_PASSWORD: "shared-secret",
      });
      assert.strictEqual(local.exitCode, 0, local.stderr);
      const status = JSON.parse(local.stdout);

      assert.strictEqual(status.localDaemon, "running");
      assert.strictEqual(status.connectedDaemon, "reachable", JSON.stringify(status));
      assert.strictEqual(typeof status.serverId, "string");
      assert.match(status.note, /DAEMON_REQUEST_TIMEOUT/);
      assert.match(status.note, /Status details unavailable/);
      assert(!("workerPid" in status), "must not invent worker facts");
      assert(!("providers" in status), "must not invent provider facts");
      assert.match(
        await readFile(marker, "utf8"),
        /\["--version"\]/,
        "the public provider executable was actually probed",
      );
      console.log("✓ local authenticated connection remains reachable when details time out\n");
      return status.serverId;
    });
  }
}

async function withSlowProviderDaemon<T>(
  prefix: string,
  fn: (ctx: {
    home: string;
    marker: string;
    daemon: Awaited<ReturnType<typeof startTestDaemon>>;
  }) => Promise<T>,
) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const home = join(root, "daemon");
  const workDir = join(root, "work");
  const provider = join(root, "slow-provider");
  const marker = join(root, "availability.log");
  let slowDaemon: Awaited<ReturnType<typeof startTestDaemon>> | undefined;
  try {
    await mkdir(home);
    await mkdir(workDir);
    await writeFile(
      provider,
      `#!${process.execPath}
import('node:fs').then(({appendFileSync}) => {
  appendFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)) + "\\n");
  setTimeout(() => console.log('provider 1.0.0'), 1800);
});
`,
      { mode: 0o700 },
    );
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({
        version: 1,
        agents: { providers: { claude: { command: { mode: "replace", argv: [provider] } } } },
      }),
    );
    slowDaemon = await startTestDaemon({
      paseoHome: home,
      workDir,
      env: { PASEO_PASSWORD: "shared-secret" },
    });
    return await fn({ home, marker, daemon: slowDaemon });
  } finally {
    await slowDaemon?.stop();
    await rm(root, { recursive: true, force: true });
  }
}

async function testRemoteTimeout() {
  return withSlowProviderDaemon(
    "paseo status slow provider remote ",
    async ({ daemon: remoteDaemon, marker }) => {
      console.log("Test 5: explicit endpoint status remains an error when details time out");
      const remote = await runStatusWithReplyHeld({ port: remoteDaemon.port, marker });
      assert.notStrictEqual(remote.exitCode, 0);
      const { error } = JSON.parse(remote.stderr);
      assert.strictEqual(error.code, "DAEMON_REQUEST_TIMEOUT");
      assert.match(error.message, /Status details unavailable/);
      assert.strictEqual(error.details.connectedDaemon, "reachable");
      assert.strictEqual(typeof error.details.serverId, "string");
      assert.match(await readFile(marker, "utf8"), /\["--version"\]/);
      assert(!("home" in error.details), "endpoint observation must not invent local ownership");
      assert(!("workerPid" in error.details));
      assert(!("providers" in error.details));
      console.log("✓ failed remote query retains its error and authenticated connection fact\n");
      return error.details.serverId;
    },
  );
}

async function runStatusWithReplyHeld({ port, marker }: { port: number; marker: string }) {
  // Allow authentication through, then hold the reply once the provider probe starts.
  // Provider probes have their own shorter deadline, so sleeping in the provider alone
  // cannot keep the request pending for the full endpoint budget.
  let socketError: Error | undefined;
  const proxy = createServer((client) => {
    const upstream = connect(port, "127.0.0.1");
    for (const socket of [client, upstream]) {
      socket.on("error", (error) => {
        socketError ??= error;
        socket.destroy();
      });
    }
    client.pipe(upstream);
    upstream.on("data", (chunk) => {
      if (existsSync(marker)) upstream.pause();
      else client.write(chunk);
    });
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  try {
    const address = proxy.address();
    assert(address && typeof address === "object");
    const remote = await runLocalPaseo(
      ["daemon", "status", "--host", `127.0.0.1:${address.port}`, "--json"],
      { PASEO_PASSWORD: "shared-secret" },
    );
    if (socketError) throw socketError;
    return remote;
  } finally {
    proxy.close();
  }
}

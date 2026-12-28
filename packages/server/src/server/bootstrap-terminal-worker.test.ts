import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, expect, test } from "vitest";
import { listTerminalWorkerRecords } from "../terminal/terminal-worker-record.js";
import { createTempDirSync, removeTempDir } from "../test-utils/temp-dir.js";
import { createPaseoDaemon } from "./bootstrap.js";
import { BuiltinPluginLoader } from "./plugins/builtin/index.js";
import { DaemonClient } from "./test-utils/daemon-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "./test-utils/paseo-daemon.js";

// A real daemon launching a real terminal worker. The launcher process is held at its first
// instruction, so each test decides when the worker comes up.

interface HeldLaunches {
  /** Launcher processes started so far. */
  pids(): number[];
  /** Lets held and later launches proceed. */
  release(): void;
  /** Makes held and later launches exit with an error. */
  fail(): void;
  restore(): Promise<void>;
}

function holdTerminalWorkerLaunches(): HeldLaunches {
  const directory = createTempDirSync("tw-gate-", { cleanup: "manual" });
  const startedPath = path.join(directory, "started");
  const verdictPath = path.join(directory, "verdict");
  const preload = path.join(directory, "hold.cjs");
  writeFileSync(
    preload,
    `const fs = require("node:fs");
     const path = require("node:path");
     const isLauncher =
       process.argv.includes("--launch") &&
       process.argv.some((arg) => arg.includes("terminal-worker-process"));
     if (isLauncher) {
       fs.appendFileSync(path.join(__dirname, "started"), process.pid + "\\n");
       const verdict = path.join(__dirname, "verdict");
       const sleeper = new Int32Array(new SharedArrayBuffer(4));
       while (!fs.existsSync(verdict)) Atomics.wait(sleeper, 0, 0, 10);
       if (fs.readFileSync(verdict, "utf8") === "fail") {
         fs.writeSync(2, "held launch failed\\n");
         process.exit(1);
       }
     }`,
  );
  const previousNodeOptions = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = [previousNodeOptions, `--require "${preload.replaceAll("\\", "/")}"`]
    .filter(Boolean)
    .join(" ");

  const decide = (verdict: "release" | "fail") => {
    writeFileSync(`${verdictPath}.tmp`, verdict);
    renameSync(`${verdictPath}.tmp`, verdictPath);
  };

  return {
    pids: () =>
      existsSync(startedPath)
        ? readFileSync(startedPath, "utf8").trim().split("\n").map(Number)
        : [],
    release: () => decide("release"),
    fail: () => decide("fail"),
    async restore() {
      decide("release");
      if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previousNodeOptions;
      await removeTempDir(directory);
    },
  };
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function expectLaunchInFlight(launches: HeldLaunches): Promise<void> {
  await expect.poll(() => launches.pids().length, { timeout: 10_000 }).toBe(1);
  expect(isProcessRunning(launches.pids()[0]!)).toBe(true);
}

let launches: HeldLaunches;
let daemon: TestPaseoDaemon | null = null;
const clients: DaemonClient[] = [];
const unhandledRejections: unknown[] = [];
const onUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason);

beforeEach(() => {
  launches = holdTerminalWorkerLaunches();
  unhandledRejections.length = 0;
  process.on("unhandledRejection", onUnhandledRejection);
});

afterEach(async () => {
  launches.release();
  await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
  await daemon?.close();
  daemon = null;
  await launches.restore();
  process.off("unhandledRejection", onUnhandledRejection);
});

async function connect(port: number): Promise<DaemonClient> {
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${port}/ws`,
    reconnect: { enabled: false },
  });
  clients.push(client);
  await client.connect();
  return client;
}

async function createWorkspace(client: DaemonClient, directory: string): Promise<string> {
  const result = await client.createWorkspace({
    source: { kind: "directory", path: directory },
    title: "terminal worker boot",
  });
  if (!result.workspace) throw new Error(result.error ?? "workspace creation failed");
  return result.workspace.id;
}

test("listens while the terminal worker is still starting, and an early terminal waits for it", async () => {
  daemon = await createTestPaseoDaemon({ lazyTerminalWorker: false });
  await expectLaunchInFlight(launches);
  const client = await connect(daemon.port);
  const workspaceId = await createWorkspace(client, daemon.workDir);

  let settled = false;
  const creating = client
    .createTerminal(daemon.workDir, "early", undefined, { workspaceId })
    .finally(() => {
      settled = true;
    });
  await client.getDaemonStatus();
  expect(settled).toBe(false);
  launches.release();

  const created = await creating;
  expect(created.error).toBeNull();
  expect(created.terminal?.name).toBe("early");
  expect(launches.pids()).toHaveLength(1);
});

test("keeps serving when the background launch fails, and the next terminal starts a worker", async () => {
  const errors: string[] = [];
  const logger = pino(
    { level: "error" },
    { write: (line: string) => errors.push((JSON.parse(line) as { msg: string }).msg) },
  );
  daemon = await createTestPaseoDaemon({ lazyTerminalWorker: false, logger });
  await expectLaunchInFlight(launches);
  launches.fail();
  await expect
    .poll(() => errors.some((message) => message.startsWith("Terminal worker did not start")), {
      timeout: 10_000,
    })
    .toBe(true);

  launches.release();
  const client = await connect(daemon.port);
  const workspaceId = await createWorkspace(client, daemon.workDir);
  const created = await client.createTerminal(daemon.workDir, "retry", undefined, { workspaceId });

  expect(created.error).toBeNull();
  expect(launches.pids()).toHaveLength(2);
  expect(unhandledRejections).toEqual([]);
});

test.each([{ keepTerminals: false }, { keepTerminals: true }])(
  "stops cleanly while the terminal worker is still starting (keepTerminals: $keepTerminals)",
  async ({ keepTerminals }) => {
    daemon = await createTestPaseoDaemon({ lazyTerminalWorker: false });
    await expectLaunchInFlight(launches);
    const { terminalManager } = daemon.daemon;

    const stopping = daemon.daemon.stop({ keepTerminals });
    // Release only once shutdown has reached the terminal service, with the launch still held:
    // from then on it refuses a create at once instead of queueing it behind the launch.
    await expect
      .poll(
        () =>
          Promise.race([
            terminalManager
              .createTerminal({ workspaceId: "ws-stopping", cwd: daemon!.workDir })
              .then(
                () => "created",
                () => "refused",
              ),
            new Promise<string>((resolve) => setImmediate(resolve, "queued")),
          ]),
        { timeout: 10_000 },
      )
      .toBe("refused");
    launches.release();
    await stopping;
    // Once its launcher has exited, the worker is up and has written its record.
    await expect.poll(() => isProcessRunning(launches.pids()[0]!), { timeout: 10_000 }).toBe(false);

    // A worker left without a controller or terminals exits, and takes its record with it.
    await expect
      .poll(() => listTerminalWorkerRecords(daemon!.paseoHome), { timeout: 10_000 })
      .toEqual([]);
    expect(unhandledRejections).toEqual([]);
  },
);

test("adopts terminals kept across a restart before it listens", async () => {
  launches.release();
  daemon = await createTestPaseoDaemon({ lazyTerminalWorker: false });
  const client = await connect(daemon.port);
  const workspaceId = await createWorkspace(client, daemon.workDir);
  const created = await client.createTerminal(daemon.workDir, "kept", undefined, { workspaceId });
  const terminalId = created.terminal!.id;
  await daemon.daemon.stop({ keepTerminals: true });

  const restarted = await createPaseoDaemon(daemon.config, pino({ level: "silent" }), {
    builtinPlugins: new BuiltinPluginLoader(undefined, []),
  });
  try {
    // Not started yet, so nothing is listening.
    expect(restarted.getListenTarget()).toBeNull();
    expect(restarted.terminalManager.getTerminal(terminalId)?.name).toBe("kept");

    await restarted.start();
    expect(launches.pids()).toHaveLength(1);
  } finally {
    await restarted.stop();
  }
});

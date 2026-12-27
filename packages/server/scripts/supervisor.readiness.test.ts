import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

async function runWorker(
  worker: string,
  publicationDelay = 0,
  options: { useSpawnSpec?: boolean; workerReadyTimeoutMs?: number; settleMs?: number } = {},
) {
  const home = await mkdtemp(path.join(tmpdir(), "paseo-readiness-"));
  const workerPath = path.join(home, "worker.mjs");
  const runnerPath = path.join(home, "runner.mjs");
  const eventsPath = path.join(home, "events.jsonl");
  const readyPath = path.join(home, "ready.jsonl");
  const spawnRecordPath = path.join(home, "spawn-options.jsonl");
  const supervisor = new URL("./supervisor.ts", import.meta.url).href;
  await writeFile(workerPath, worker);
  await writeFile(
    runnerPath,
    `
    import { fork as realFork, spawn as realSpawn } from "node:child_process";
    import { appendFileSync } from "node:fs";
    import { appendFile } from "node:fs/promises";
    import { runSupervisor } from ${JSON.stringify(supervisor)};
    const record = (event) => appendFile(${JSON.stringify(eventsPath)}, JSON.stringify(event) + "\\n");
    const recordSpawn = (kind, spawnOptions) =>
      appendFileSync(
        ${JSON.stringify(spawnRecordPath)},
        JSON.stringify({ kind, stdio: spawnOptions?.stdio, windowsHide: spawnOptions?.windowsHide }) + "\\n",
      );
    runSupervisor({
      name: "ReadinessTest", startupMessage: "starting", restartOnCrash: true,
      ${options.workerReadyTimeoutMs === undefined ? "" : `workerReadyTimeoutMs: ${options.workerReadyTimeoutMs},`}
      resolveWorkerEntry: () => ${JSON.stringify(workerPath)}, workerArgs: [], workerExecArgv: [],
      ...( ${JSON.stringify(options.useSpawnSpec ?? false)}
        ? {
            resolveWorkerSpawnSpec: (entry) => ({
              command: process.execPath,
              args: [entry],
            }),
          }
        : {}),
      spawn: (command, args, spawnOptions) => {
        recordSpawn("spawn", spawnOptions);
        return realSpawn(command, args, spawnOptions);
      },
      fork: (modulePath, args, forkOptions) => {
        recordSpawn("fork", forkOptions);
        return realFork(modulePath, args, forkOptions);
      },
      onWorkerReady: async (ready) => {
        await new Promise(resolve => setTimeout(resolve, ${publicationDelay}));
        await appendFile(${JSON.stringify(readyPath)}, JSON.stringify(ready) + "\\n");
        await record(ready.listen);
      },
      onWorkerExit: () => record(null),
    });
  `,
  );
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_")),
  );
  const child = spawn(process.execPath, ["--import", "tsx", runnerPath], {
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    env: { ...env, HOME: home, PASEO_HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        if (options.settleMs !== undefined) {
          resolve(null);
          return;
        }
        reject(new Error(output));
      }, options.settleMs ?? 5_000);
      child.once("error", reject);
      child.once("close", (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });
    const events = await readFile(eventsPath, "utf8").catch(() => "");
    const readyRecords = await readFile(readyPath, "utf8").catch(() => "");
    const spawnRecords = await readFile(spawnRecordPath, "utf8").catch(() => "");
    return {
      code,
      output,
      events: events
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
      readyPayloads: readyRecords
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as { listen: string; serverId: string; ownerEndpoint?: string },
        ),
      spawnOptions: spawnRecords
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(
          (line) => JSON.parse(line) as { kind: string; stdio?: unknown; windowsHide?: boolean },
        ),
    };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("a worker that exits before ready fails the supervisor without respawning", async () => {
  const result = await runWorker(`
    import { existsSync, writeFileSync } from "node:fs";
    const marker = process.argv[1] + ".started";
    if (existsSync(marker)) process.exit(0);
    writeFileSync(marker, "started");
    process.exit(1);
  `);
  expect(result.code).toBe(1);
  expect(result.output).not.toContain("Restarting worker");
});

test("a replacement worker must independently reach ready", async () => {
  const result = await runWorker(`
    import { existsSync, writeFileSync } from "node:fs";
    const marker = process.argv[1] + ".started";
    if (existsSync(marker)) process.exit(0);
    writeFileSync(marker, "started");
    process.on("message", message => {
      if (message.type === "paseo:graceful-shutdown") process.exit(0);
    });
    process.send({ type: "paseo:ready", listen: "test-endpoint", serverId: "srv_test" });
    process.send({ type: "paseo:restart" });
  `);
  expect(result.code).toBe(1);
  expect(result.events, result.output).toEqual(["test-endpoint", null, null]);
});

test("exit clears publication after an in-flight ready write", async () => {
  const result = await runWorker(
    `
    process.send({ type: "paseo:ready", listen: "test-endpoint", serverId: "srv_test" }, () => process.exit(0));
  `,
    100,
  );
  expect(result.code).toBe(0);
  expect(result.events.at(-1)).toBeNull();
});

test("requested shutdown before first readiness exits successfully", async () => {
  const result = await runWorker(`
    process.on("message", message => {
      if (message.type === "paseo:graceful-shutdown") process.exit(0);
    });
    process.send({ type: "paseo:shutdown", reason: "cancelled_start" });
  `);
  expect(result.code).toBe(0);
  expect(result.events).toEqual([null]);
});

test("fatal worker intent after readiness exits supervisor non-zero without respawning", async () => {
  const result = await runWorker(`
    import { existsSync, writeFileSync } from "node:fs";
    const marker = process.argv[1] + ".started";
    if (existsSync(marker)) process.exit(0);
    writeFileSync(marker, "started");
    process.on("message", message => {
      if (message.type === "paseo:graceful-shutdown") process.exit(0);
    });
    process.send({ type: "paseo:ready", listen: "test-endpoint", serverId: "srv_test" });
    process.send({ type: "paseo:fatal", reason: "required plugin exited", keepTerminals: false });
  `);
  expect(result.code).toBe(1);
  expect(result.output).not.toContain("Restarting worker");
  expect(result.events).toEqual(["test-endpoint", null]);
});

test.each([
  { label: "fork", useSpawnSpec: false },
  { label: "spawn", useSpawnSpec: true },
])(
  "launches the worker with ignored stdin and windowsHide on the $label path",
  async ({ useSpawnSpec }) => {
    const result = await runWorker(
      `
    process.on("message", message => {
      if (message.type === "paseo:graceful-shutdown") process.exit(0);
    });
    process.send({ type: "paseo:ready", listen: "test-endpoint", serverId: "srv_test" });
    process.send({ type: "paseo:shutdown", reason: "windows_hide_probe" });
  `,
      0,
      { useSpawnSpec },
    );
    expect(result.code).toBe(0);
    expect(result.spawnOptions).toEqual([
      {
        kind: useSpawnSpec ? "spawn" : "fork",
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        windowsHide: true,
      },
    ]);
  },
);

test("forwards worker-reported ownerEndpoint in paseo:ready without fabricating one when absent", async () => {
  const withOwner = await runWorker(`
    process.on("message", message => {
      if (message.type === "paseo:graceful-shutdown") process.exit(0);
    });
    process.send({
      type: "paseo:ready",
      listen: "127.0.0.1:6767",
      serverId: "srv_test",
      ownerEndpoint: "/run/user/1000/paseo/owner-0123456789abcdef.sock",
    });
    process.send({ type: "paseo:shutdown", reason: "done" });
  `);
  expect(withOwner.code).toBe(0);
  expect(withOwner.readyPayloads).toEqual([
    {
      listen: "127.0.0.1:6767",
      serverId: "srv_test",
      ownerEndpoint: "/run/user/1000/paseo/owner-0123456789abcdef.sock",
    },
  ]);

  const withoutOwner = await runWorker(`
    process.on("message", message => {
      if (message.type === "paseo:graceful-shutdown") process.exit(0);
    });
    process.send({
      type: "paseo:ready",
      listen: "127.0.0.1:6767",
      serverId: "srv_test",
    });
    process.send({ type: "paseo:shutdown", reason: "done" });
  `);
  expect(withoutOwner.code).toBe(0);
  expect(withoutOwner.readyPayloads).toEqual([
    {
      listen: "127.0.0.1:6767",
      serverId: "srv_test",
    },
  ]);
});

test("a worker that stays alive without reporting ready times out and fails the supervisor", async () => {
  const result = await runWorker(
    `
    process.on("message", message => {
      if (message.type === "paseo:graceful-shutdown") process.exit(0);
    });
    setInterval(() => {}, 1000);
  `,
    0,
    { workerReadyTimeoutMs: 250, settleMs: 1500 },
  );
  expect(result.code).toBe(1);
  expect(result.output).toContain("Worker did not report ready within 250ms (pid ");
  expect(result.output).toContain("). Killing worker and exiting.");
  expect(result.output).not.toContain("Restarting worker");
  expect(result.output).not.toContain("Worker ready");
});

test("a worker that reports ready before the deadline is not killed by the readiness timeout", async () => {
  const result = await runWorker(
    `
    process.on("message", message => {
      if (message.type === "paseo:graceful-shutdown") process.exit(0);
    });
    process.send({ type: "paseo:ready", listen: "test-endpoint", serverId: "srv_test" });
    setTimeout(() => process.send({ type: "paseo:shutdown", reason: "stayed_ready" }), 400);
    setInterval(() => {}, 1000);
  `,
    0,
    { workerReadyTimeoutMs: 200 },
  );
  expect(result.code).toBe(0);
  expect(result.output).not.toContain("Worker did not report ready");
  expect(result.events).toEqual(["test-endpoint", null]);
});

test("a requested shutdown before readiness is not reported as a readiness timeout", async () => {
  const result = await runWorker(
    `
    process.on("message", message => {
      if (message.type === "paseo:graceful-shutdown") {
        setTimeout(() => process.exit(0), 400);
      }
    });
    process.send({ type: "paseo:shutdown", reason: "cancelled_start" });
    setInterval(() => {}, 1000);
  `,
    0,
    { workerReadyTimeoutMs: 200 },
  );
  expect(result.code).toBe(0);
  expect(result.output).not.toContain("Worker did not report ready");
  expect(result.events).toEqual([null]);
});

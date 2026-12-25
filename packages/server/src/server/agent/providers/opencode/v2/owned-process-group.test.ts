import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  createManagedProcessRegistry,
  createSystemManagedProcessTable,
} from "../../../../managed-processes/managed-processes.js";
import { V2Runtime } from "./runtime.js";
import { createTestLogger } from "../../../../../test-utils/test-logger.js";
import { terminateWithTreeKill } from "../../../../../utils/tree-kill.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  vi.unstubAllEnvs();
});

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function helper() {
  const home = await mkdtemp(path.join(tmpdir(), "paseo-opencode-process-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  vi.stubEnv("PASEO_HOME", home);
  const script = path.join(home, "helper.cjs");
  const childPid = path.join(home, "descendant.json");
  await writeFile(
    script,
    `
    const child = require('node:child_process').spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});process.send('ready');setInterval(()=>{},1000)"], {stdio:['ignore','ignore','ignore','ipc']});
    const server = require('node:http').createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({version:'2.0.10',pid:process.pid,urls:[],paths:{tmp:'/tmp'}}));});
    child.once('message', () => {
      require('node:fs').writeFileSync(${JSON.stringify(childPid)}, JSON.stringify(child.pid));
      server.listen(0,'127.0.0.1',()=>console.log('server listening on http://127.0.0.1:'+server.address().port));
    });
  `,
  );
  const logger = createTestLogger();
  const registry = createManagedProcessRegistry({
    paseoHome: home,
    logger,
    processTable: createSystemManagedProcessTable(),
    terminateProcess: terminateWithTreeKill,
  });
  return {
    home,
    script,
    childPid,
    logger,
    registry,
    settings: { command: { mode: "replace" as const, argv: [process.execPath, script] } },
  };
}

async function descendantPid(file: string): Promise<number> {
  const descendant = JSON.parse(await readFile(file, "utf8")) as number;
  cleanups.push(async () => {
    if (alive(descendant)) process.kill(descendant, "SIGKILL");
  });
  return descendant;
}

test.skipIf(process.platform === "win32").each(["shutdown", "leader exit"] as const)(
  "the v2 runtime reaps its SIGTERM-resistant descendant after %s",
  async (stop) => {
    const f = await helper();
    const runtime = new V2Runtime({
      logger: f.logger,
      managedProcesses: f.registry,
      selection: { kind: "owned" },
      settings: f.settings,
    });
    cleanups.push(() => runtime.shutdown());
    const connection = await runtime.acquire();
    const { pid } = await connection.client.server.info();
    const descendant = await descendantPid(f.childPid);
    await expect
      .poll(() => f.registry.list())
      .toEqual([
        expect.objectContaining({
          owner: { provider: "opencode", kind: "helper-server" },
          pid,

          identity: { startedAt: expect.any(String), commandLine: expect.any(String) },
        }),
      ]);
    expect(JSON.stringify(await f.registry.list())).not.toMatch(/PASSWORD|Authorization/);
    expect(alive(descendant)).toBe(true);

    if (stop === "leader exit") {
      process.kill(pid, "SIGTERM");
      await connection.exited;
    }
    await runtime.shutdown();

    expect(alive(pid)).toBe(false);
    expect(alive(descendant)).toBe(false);
    expect(await f.registry.list()).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "startup reaping kills a recorded group's SIGTERM-resistant descendant",
  async () => {
    const f = await helper();
    const args = [f.script, "serve", "--hostname", "127.0.0.1", "--port", "0"];
    // A leftover has no live V2Runtime to clean it up after the leader exits.
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    cleanups.push(() =>
      terminateWithTreeKill(child, { ownsProcessGroup: true, gracefulTimeoutMs: 0 }),
    );
    await once(child.stdout!, "data");
    const descendant = await descendantPid(f.childPid);
    await f.registry.record({
      owner: { provider: "opencode", kind: "helper-server" },
      command: process.execPath,
      args,
      pid: child.pid!,
      ownsProcessGroup: true,
    });
    expect(alive(descendant)).toBe(true);

    expect(await f.registry.reapStale()).toMatchObject({ checked: 1, terminated: 1, errors: [] });

    expect(alive(child.pid!)).toBe(false);
    expect(alive(descendant)).toBe(false);
    expect(await f.registry.list()).toEqual([]);
  },
);

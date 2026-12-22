import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import pino, { type Logger } from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";

import { findExecutable } from "../../../executable-resolution/executable-resolution.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import type {
  ManagedProcessRecord,
  ManagedProcessRecordInput,
  ManagedProcessRegistry,
  ManagedProcessReapResult,
} from "../../managed-processes/managed-processes.js";
import type { ProcessTerminator, TreeKillTarget } from "../../../utils/tree-kill.js";
import {
  OpenCodeServerManager,
  type OpenCodeCommandPrefixResolver,
  type OpenCodePortAllocator,
  type OpenCodeServerProcessSpawner,
} from "./opencode/server-manager.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  vi.useRealTimers();
});

describe("OpenCodeServerManager generations", () => {
  test("logs generation lifecycle transitions", async () => {
    const { logger, records } = createCapturingLogger();
    const { manager } = createTestManager([4081, 4082], { logger });

    const first = await manager.acquireCurrent();
    const second = await manager.acquireNew();
    await second.release();
    await first.release();
    await manager.shutdown();

    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ msg: "OpenCode server generation started", port: 4081 }),
        expect.objectContaining({ msg: "OpenCode server generation retired", port: 4081 }),
        expect.objectContaining({ msg: "OpenCode server generation started", port: 4082 }),
        expect.objectContaining({ msg: "OpenCode server generation released", port: 4081 }),
        expect.objectContaining({ msg: "OpenCode server generation exited", port: 4081 }),
      ]),
    );
  });
  test("shares one real SDK event stream across acquisitions until generation shutdown", async () => {
    const responses: ServerResponse[] = [];
    let requestCount = 0;
    const upstream = createServer((_request, response) => {
      requestCount += 1;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.flushHeaders();
      responses.push(response);
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Missing upstream address");
    const { manager } = createTestManager([address.port]);

    const first = await manager.acquireCurrent();
    const second = await manager.acquireCurrent();
    expect(first.events).toBe(second.events);
    await vi.waitFor(() => expect(responses).toHaveLength(1));
    responses[0]?.write(
      `data: ${JSON.stringify({ directory: "/workspace", payload: { type: "server.connected", properties: {} } })}\n\n`,
    );
    await first.events.ready();
    expect(requestCount).toBe(1);

    await first.release();
    expect(requestCount).toBe(1);
    await second.release();
    expect(requestCount).toBe(1);
    await manager.shutdown();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  test("uses an explicit base environment for the server process", async () => {
    const baseEnv = { HOME: "/isolated/home", PATH: "/isolated/bin" };
    const { manager, runtime } = createTestManager([4091], { baseEnv });

    const acquisition = await manager.acquireCurrent();

    expect(runtime.spawnCalls[0]?.options.baseEnv).toEqual({
      ...baseEnv,
      NO_PROXY: "127.0.0.1,localhost,::1",
    });
    expect(acquisition.environment).toBe(runtime.spawnCalls[0]?.options.baseEnv);
    await acquisition.release();
  });

  test("rotation creates a new current server without killing a referenced old server", async () => {
    const { manager, runtime } = createTestManager([4101, 4102]);

    const oldAcquisition = await manager.acquireCurrent();
    const newAcquisition = await manager.acquireNew();

    expect(oldAcquisition.server.url).toBe("http://127.0.0.1:4101");
    expect(newAcquisition.server.url).toBe("http://127.0.0.1:4102");
    expect(runtime.terminatedPorts).toEqual([]);

    await newAcquisition.release();
    await oldAcquisition.release();

    expect(runtime.terminatedPorts).toEqual([4101]);
  });

  test("new acquisitions after rotation use the new server", async () => {
    const { manager, runtime } = createTestManager([4201, 4202]);

    const oldAcquisition = await manager.acquireCurrent();
    const rotatedAcquisition = await manager.acquireNew();
    const nextAcquisition = await manager.acquireCurrent();

    expect(nextAcquisition.server.url).toBe("http://127.0.0.1:4202");
    expect(runtime.terminatedPorts).toEqual([]);

    await rotatedAcquisition.release();
    expect(runtime.terminatedPorts).toEqual([]);
    await nextAcquisition.release();
    await oldAcquisition.release();
  });

  test("concurrent new-server acquisitions share one fresh generation", async () => {
    const { manager, runtime } = createTestManager([4251, 4252, 4253]);

    const initialAcquisition = await manager.acquireCurrent();
    await initialAcquisition.release();

    const [modelsAcquisition, modesAcquisition] = await Promise.all([
      manager.acquireNew(),
      manager.acquireNew(),
    ]);

    expect(modelsAcquisition.server.url).toBe("http://127.0.0.1:4252");
    expect(modesAcquisition.server.url).toBe("http://127.0.0.1:4252");
    expect(runtime.launchedPorts).toEqual([4251, 4252]);

    await modesAcquisition.release();
    await modelsAcquisition.release();
  });

  test("release is idempotent", async () => {
    const { manager, runtime } = createTestManager([4301, 4302]);

    const oldAcquisition = await manager.acquireCurrent();
    const newAcquisition = await manager.acquireNew();
    await newAcquisition.release();

    await oldAcquisition.release();
    await oldAcquisition.release();

    expect(runtime.terminatedPorts).toEqual([4301]);
  });

  test("shutdown kills current and retired servers", async () => {
    const { manager, runtime } = createTestManager([4401, 4402]);

    await manager.acquireCurrent();
    await manager.acquireNew();

    await manager.shutdown();

    expect(runtime.terminatedPorts).toEqual([4402, 4401]);
  });

  test("shutdown still signals a process after an earlier kill signal if it has not exited", async () => {
    const { manager, runtime } = createTestManager([4451]);

    await manager.acquireCurrent();
    runtime.processForPort(4451).markKillSignalSent();

    await manager.shutdown();

    expect(runtime.terminatedPorts).toEqual([4451]);
  });

  test("startup timeout kills the spawned server and removes its managed-process record", async () => {
    vi.useFakeTimers();
    const { manager, runtime } = createTestManager([4471], { autoAnnounce: false });

    const acquisition = manager.acquireCurrent();
    const failure = expect(acquisition).rejects.toThrow("OpenCode server startup timeout");
    await runtime.settle();

    await vi.advanceTimersByTimeAsync(30_000);

    await failure;
    expect(runtime.terminatedPorts).toEqual([4471]);
    expect(await runtime.managedProcesses.list()).toEqual([]);
  });

  test("aborted acquisition transfers no reference and leaves startup reusable", async () => {
    vi.useFakeTimers();
    const { manager, runtime } = createTestManager([4477], { autoAnnounce: false });
    const controller = new AbortController();

    const abortedAcquisition = manager.acquireCurrent(controller.signal);
    await runtime.settle();
    controller.abort(new Error("catalog refresh expired"));

    await expect(abortedAcquisition).rejects.toThrow("catalog refresh expired");
    runtime.processForPort(4477).announceListening();

    const nextAcquisition = await manager.acquireCurrent();
    expect(nextAcquisition.server.url).toBe("http://127.0.0.1:4477");
    expect(runtime.launchedPorts).toEqual([4477]);

    await nextAcquisition.release();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runtime.terminatedPorts).toEqual([4477]);
  });

  test("shutdown kills a server that is still starting", async () => {
    const { manager, runtime } = createTestManager([4472], { autoAnnounce: false });

    const acquisition = manager.acquireCurrent();
    await runtime.settle();

    await manager.shutdown();

    await expect(acquisition).rejects.toThrow("OpenCode server exited with code null");
    expect(runtime.terminatedPorts).toEqual([4472]);
    expect(await runtime.managedProcesses.list()).toEqual([]);
  });

  test("shutdown stops a startup still allocating its port before it spawns", async () => {
    const portAllocation = createGate();
    const { manager, runtime } = createTestManager([4478, 4479], { portAllocation });

    const acquisition = manager.acquireCurrent();
    const shutdown = manager.shutdown();
    portAllocation.open();
    await shutdown;

    await expect(acquisition).rejects.toThrow("OpenCode server manager shut down");
    expect(runtime.launchedPorts).toEqual([]);
    expect(await runtime.managedProcesses.list()).toEqual([]);

    const later = await manager.acquireCurrent();
    expect(later.server.url).toBe("http://127.0.0.1:4479");
    await later.release();
  });

  test("shutdown stops a rotation that has not started its server yet", async () => {
    const termination = createGate();
    const { manager, runtime } = createTestManager([4490, 4491], {
      autoAnnounce: false,
      termination,
    });

    const first = manager.acquireCurrent();
    await runtime.settle();
    const rotation = manager.acquireNew();
    await runtime.settle();
    const shutdown = manager.shutdown();
    termination.open();
    await shutdown;

    await expect(first).rejects.toThrow();
    await expect(rotation).rejects.toThrow("OpenCode server manager shut down");
    expect(runtime.launchedPorts).toEqual([4490]);
  });

  test("dedicated server startup is protected from retired cleanup", async () => {
    const { manager, runtime } = createTestManager([4473, 4474], { autoAnnounce: false });

    const currentStart = manager.acquireCurrent();
    await runtime.settle();
    runtime.processForPort(4473).announceListening();
    const currentAcquisition = await currentStart;

    const dedicatedStart = manager.acquireDedicated({ env: { TEST_ENV: "custom" } });
    await runtime.settle();

    await currentAcquisition.release();

    runtime.processForPort(4474).announceListening();
    const dedicatedAcquisition = await dedicatedStart;

    expect(dedicatedAcquisition.server.url).toBe("http://127.0.0.1:4474");

    await dedicatedAcquisition.release();
    expect(runtime.terminatedPorts).toEqual([4474]);
  });

  test("passes a wrapped dedicated launch's caller agent ID to server environment decoration", async () => {
    const decorations: Array<{ options: { callerAgentId?: string } | undefined }> = [];
    const { manager, runtime } = createTestManager([4482, 4483], {
      decorateServerEnv: (env, options) => {
        decorations.push({ options });
        return { ...env, DECORATED_CALLER: options?.callerAgentId ?? "shared" };
      },
    });
    const wrap = ["/opt/sandbox/bin/run", "--profile", "a b"] as const;

    const shared = await manager.acquireCurrent();
    const dedicated = await manager.acquireDedicated({
      env: {},
      wrap: [...wrap],
      callerAgentId: "agent-plugin",
    });

    expect(decorations.map(({ options }) => options)).toEqual([
      undefined,
      { callerAgentId: "agent-plugin" },
    ]);
    expect(shared.environment.DECORATED_CALLER).toBe("shared");
    expect(dedicated.environment.DECORATED_CALLER).toBe("agent-plugin");
    expect(runtime.spawnCalls[1]?.options.wrap).toEqual([...wrap]);
    await shared.release();
    await dedicated.release();
  });

  test("a dedicated server starts behind its session's wrap and the shared server does not", async () => {
    const { manager, runtime } = createTestManager([4477, 4478]);

    const shared = await manager.acquireCurrent();
    const wrapped = await manager.acquireDedicated({
      env: { PASEO_AGENT_ID: "wrapped" },
      wrap: ["/opt/sandbox/bin/run", "--profile", "a b"],
    });

    expect(runtime.spawnCalls.map(({ args, options }) => ({ args, wrap: options.wrap }))).toEqual([
      { args: ["serve", "--port", "4477"], wrap: undefined },
      { args: ["serve", "--port", "4478"], wrap: ["/opt/sandbox/bin/run", "--profile", "a b"] },
    ]);
    await shared.release();
    await wrapped.release();
  });

  test("acquireExisting keeps a retired dedicated server alive until every reference releases", async () => {
    const { manager, runtime } = createTestManager([4475]);

    const dedicatedAcquisition = await manager.acquireDedicated({
      env: { PASEO_AGENT_ID: "parent" },
    });
    const existingAcquisition = manager.acquireExisting(dedicatedAcquisition.server.url);

    expect(existingAcquisition?.server.url).toBe("http://127.0.0.1:4475");

    await dedicatedAcquisition.release();
    expect(runtime.terminatedPorts).toEqual([]);

    await existingAcquisition?.release();
    expect(runtime.terminatedPorts).toEqual([4475]);
  });

  test("acquireExisting returns null for unknown or dead server urls", async () => {
    const { manager, runtime } = createTestManager([4476]);

    const acquisition = await manager.acquireDedicated({ env: { PASEO_AGENT_ID: "parent" } });
    const url = acquisition.server.url;

    expect(manager.acquireExisting("http://127.0.0.1:9999")).toBe(null);

    await acquisition.release();
    expect(runtime.terminatedPorts).toEqual([4476]);
    expect(manager.acquireExisting(url)).toBe(null);
  });

  test("repeated rotations leave zero unreferenced retired servers", async () => {
    const { manager, runtime } = createTestManager([4501, 4502, 4503]);

    const firstAcquisition = await manager.acquireCurrent();
    const secondAcquisition = await manager.acquireNew();
    await secondAcquisition.release();
    const thirdAcquisition = await manager.acquireNew();
    await thirdAcquisition.release();
    await firstAcquisition.release();

    expect(runtime.terminatedPorts).toEqual([4502, 4501]);
  });

  test("grace expiry detaches the terminating generation before a concurrent acquire", async () => {
    vi.useFakeTimers();
    const { manager, runtime } = createTestManager([4551, 4552]);

    const first = await manager.acquireCurrent();
    await first.release();
    vi.advanceTimersByTime(60_000);
    const next = await manager.acquireCurrent();

    expect(next.server.url).toBe("http://127.0.0.1:4552");
    expect(runtime.terminatedPorts).toEqual([4551]);
  });
});

describe("OpenCodeServerManager idle grace period", () => {
  test("sequential probes within the grace period share one server", async () => {
    vi.useFakeTimers();
    const { manager, runtime } = createTestManager([4701, 4702]);

    const first = await manager.acquireCurrent();
    await first.release();
    await vi.advanceTimersByTimeAsync(59_999);
    const second = await manager.acquireCurrent();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(second.server.url).toBe("http://127.0.0.1:4701");
    expect(runtime.launchedPorts).toEqual([4701]);
    expect(runtime.terminatedPorts).toEqual([]);
  });

  test("an idle server stops when the grace period expires", async () => {
    vi.useFakeTimers();
    const { manager, runtime } = createTestManager([4711, 4712], { idleGraceMs: 1_000 });

    await probeOnce(manager);
    await vi.advanceTimersByTimeAsync(999);
    expect(runtime.terminatedPorts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(runtime.terminatedPorts).toEqual([4711]);
    expect(await runtime.managedProcesses.list()).toEqual([]);
    const next = await manager.acquireCurrent();
    expect(next.server.url).toBe("http://127.0.0.1:4712");
  });

  test("a forced refresh stops the idle server immediately", async () => {
    vi.useFakeTimers();
    const { manager, runtime } = createTestManager([4721, 4722]);

    await probeOnce(manager);
    const fresh = await manager.acquireNew();

    expect(fresh.server.url).toBe("http://127.0.0.1:4722");
    expect(runtime.terminatedPorts).toEqual([4721]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runtime.terminatedPorts).toEqual([4721]);
  });

  test("a probe that claims the idle server keeps it through a simultaneous refresh", async () => {
    const { manager, runtime } = createTestManager([4731, 4732]);
    await probeOnce(manager);

    const [warm] = await Promise.all([manager.acquireCurrent(), manager.acquireNew()]);

    expect(warm.server.url).toBe("http://127.0.0.1:4731");
    expect(runtime.terminatedPorts).toEqual([]);
    await warm.release();
    expect(runtime.terminatedPorts).toEqual([4731]);
  });

  test("shutdown stops the idle server and leaves no timer behind", async () => {
    vi.useFakeTimers();
    const { manager, runtime } = createTestManager([4741]);
    await probeOnce(manager);

    await manager.shutdown();

    expect(runtime.terminatedPorts).toEqual([4741]);
    expect(await runtime.managedProcesses.list()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("a lease released while shutdown terminates its server starts no grace period", async () => {
    vi.useFakeTimers();
    const termination = createGate();
    const { manager } = createTestManager([4746], { termination });
    const lease = await manager.acquireCurrent();

    const shutdown = manager.shutdown();
    await termination.entered;
    const released = lease.release();

    expect(vi.getTimerCount()).toBe(0);
    termination.open();
    await Promise.all([shutdown, released]);
  });

  test("shutdown waits for an expired server that is still terminating", async () => {
    vi.useFakeTimers();
    const termination = createGate();
    const { manager, runtime } = createTestManager([4751], { termination });
    await probeOnce(manager);
    await vi.advanceTimersByTimeAsync(60_000);

    const terminatedAtShutdown = manager.shutdown().then(() => [...runtime.terminatedPorts]);
    await vi.advanceTimersByTimeAsync(0);
    termination.open();

    expect(await terminatedAtShutdown).toEqual([4751]);
  });

  test("shutdown waits for the idle server a forced refresh is still stopping", async () => {
    vi.useFakeTimers();
    const termination = createGate();
    const { manager, runtime } = createTestManager([4756, 4757], { termination });
    await probeOnce(manager);
    const refresh = expect(manager.acquireNew()).rejects.toThrow(
      "OpenCode server manager shut down",
    );
    await termination.entered;

    const terminatedAtShutdown = manager.shutdown().then(() => [...runtime.terminatedPorts]);
    await vi.advanceTimersByTimeAsync(0);
    termination.open();

    expect(await terminatedAtShutdown).toEqual([4756]);
    await refresh;
    expect(runtime.launchedPorts).toEqual([4756]);
  });

  test("an idle server that exits on its own is replaced on the next probe", async () => {
    vi.useFakeTimers();
    const { manager, runtime } = createTestManager([4761, 4762]);
    await probeOnce(manager);

    runtime.processForPort(4761).exitNormally();
    const next = await manager.acquireCurrent();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(next.server.url).toBe("http://127.0.0.1:4762");
    expect(runtime.terminatedPorts).toEqual([]);
    expect(await runtime.managedProcesses.list()).toEqual([
      expect.objectContaining({ metadata: { port: 4762 } }),
    ]);
  });

  test("dedicated and retired servers stop on final release without waiting", async () => {
    vi.useFakeTimers();
    const { manager, runtime } = createTestManager([4771, 4772, 4773]);
    const replaced = await manager.acquireCurrent();
    await manager.acquireNew();
    const dedicated = await manager.acquireDedicated({ env: { PASEO_AGENT_ID: "own" } });

    await replaced.release();
    await dedicated.release();

    expect(runtime.terminatedPorts).toEqual([4771, 4773]);
  });
});

describe("OpenCodeServerManager managed process ledger", () => {
  test("records helper server starts and removes the record on process exit", async () => {
    const { manager, runtime } = createTestManager([4601]);

    await manager.acquireCurrent();

    expect(await runtime.managedProcesses.list()).toEqual([
      {
        id: "managed-process-1",
        owner: { provider: "opencode", kind: "helper-server" },
        pid: 14601,
        command: "opencode",
        args: ["serve", "--port", "4601"],
        metadata: { port: 4601 },
        identity: { commandLine: null, startedAt: null },
        createdAt: "test-created-at",
      },
    ]);

    runtime.processForPort(4601).exitNormally();
    await runtime.settle();

    expect(await runtime.managedProcesses.list()).toEqual([]);
  });

  test("removes helper server records on shutdown", async () => {
    const { manager, runtime } = createTestManager([4602]);

    await manager.acquireCurrent();

    await manager.shutdown();

    expect(runtime.terminatedPorts).toEqual([4602]);
    expect(await runtime.managedProcesses.list()).toEqual([]);
  });

  test("starts helper server from opencode-home", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "opencode-server-home-"));
    const opencodeHomeDir = path.join(tempDir, "opencode-home");
    try {
      const { manager, runtime } = createTestManager([4603], { opencodeHomeDir });

      const acquisition = await manager.acquireCurrent();

      expect(runtime.spawnCalls).toEqual([
        expect.objectContaining({
          command: "opencode",
          args: ["serve", "--port", "4603"],
          options: expect.objectContaining({ cwd: opencodeHomeDir }),
        }),
      ]);

      await acquisition.release();
      await manager.shutdown();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe.runIf(process.platform === "win32")(
  "OpenCodeServerManager Windows OpenCode npm install",
  () => {
    test("resolves the Windows npm shim to its native helper executable", async () => {
      const detectedOpenCode = await findExecutable("opencode");
      expect(detectedOpenCode, "Windows CI must install opencode-ai before server tests").not.toBe(
        null,
      );
      expect(path.extname(detectedOpenCode!).toLowerCase()).toBe(".cmd");

      const tempDir = mkdtempSync(path.join(os.tmpdir(), "opencode-real-windows-"));
      const opencodeHomeDir = path.join(tempDir, "opencode-home");
      const runtime = new FakeOpenCodeServerRuntime([4604], { autoAnnounce: true });
      const manager = new OpenCodeServerManager({
        logger: createTestLogger(),
        managedProcesses: runtime.managedProcesses,
        resolveHomeDir: () => opencodeHomeDir,
        portAllocator: runtime.allocatePort,
        spawnServerProcess: runtime.spawnServerProcess,
        terminateProcess: runtime.terminateProcess,
      });

      try {
        // Resolve the actual npm installation. Generation lifecycle coverage above
        // owns process readiness; this regression owns the Windows launch command.
        const acquisition = await manager.acquireCurrent();
        const records = await runtime.managedProcesses.list();
        expect(records).toHaveLength(1);
        const record = records[0]!;
        expect(path.extname(record.command).toLowerCase()).toBe(".exe");
        expect(path.normalize(record.command).toLowerCase()).toMatch(
          /opencode-(?:ai|windows-(?:x64|arm64))[\\/]bin[\\/]opencode\.exe$/,
        );
        expect(record.command.toLowerCase()).not.toBe(detectedOpenCode!.toLowerCase());
        expect(record.args).toEqual(["serve", "--port", String(acquisition.server.port)]);
        await acquisition.release();
      } finally {
        await manager.shutdown();
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  },
);

function createTestManager(
  ports: number[],
  options: {
    autoAnnounce?: boolean;
    baseEnv?: Record<string, string>;
    opencodeHomeDir?: string;
    logger?: Logger;
    idleGraceMs?: number;
    termination?: Gate;
    portAllocation?: Gate;
    decorateServerEnv?: (
      env: Record<string, string>,
      options?: { callerAgentId?: string },
    ) => Record<string, string>;
  } = {},
): {
  manager: OpenCodeServerManager;
  runtime: FakeOpenCodeServerRuntime;
} {
  const { opencodeHomeDir } = options;
  const runtime = new FakeOpenCodeServerRuntime(ports, {
    autoAnnounce: options.autoAnnounce ?? true,
  });
  const { portAllocation } = options;
  const heldPortAllocator: OpenCodePortAllocator = async () => {
    await portAllocation?.hold();
    return runtime.allocatePort();
  };
  const manager = new OpenCodeServerManager({
    logger: options.logger ?? createTestLogger(),
    baseEnv: options.baseEnv,
    idleGraceMs: options.idleGraceMs,
    managedProcesses: runtime.managedProcesses,
    portAllocator: portAllocation ? heldPortAllocator : runtime.allocatePort,
    resolveCommandPrefix: runtime.resolveCommandPrefix,
    ...(opencodeHomeDir ? { resolveHomeDir: () => opencodeHomeDir } : {}),
    ...(options.decorateServerEnv ? { decorateServerEnv: options.decorateServerEnv } : {}),
    spawnServerProcess: runtime.spawnServerProcess,
    terminateProcess: async (target, terminateOptions) => {
      await options.termination?.hold();
      return runtime.terminateProcess(target, terminateOptions);
    },
  });
  cleanups.push(() => {
    portAllocation?.open();
    options.termination?.open();
    return manager.shutdown();
  });
  return { manager, runtime };
}

async function probeOnce(manager: OpenCodeServerManager): Promise<void> {
  const lease = await manager.acquireCurrent();
  await lease.release();
}

interface Gate {
  /** Resolves once a caller is waiting on the gate. */
  entered: Promise<void>;
  hold: () => Promise<void>;
  open: () => void;
}

function createGate(): Gate {
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const hold = () => {
    enter();
    return opened;
  };
  return { entered, hold, open };
}

function createCapturingLogger(): { logger: Logger; records: Array<Record<string, unknown>> } {
  const records: Array<Record<string, unknown>> = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      records.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      callback();
    },
  });
  return { logger: pino({ level: "info" }, stream), records };
}

class FakeOpenCodeServerRuntime {
  readonly managedProcesses = new FakeManagedProcesses();
  readonly terminatedPorts: number[] = [];
  readonly spawnCalls: Array<{
    command: string;
    args: string[];
    options: Parameters<OpenCodeServerProcessSpawner>[2];
  }> = [];
  private readonly ports: number[];
  private readonly autoAnnounce: boolean;
  private readonly processesByChild = new Map<ChildProcess, FakeOpenCodeProcess>();
  private readonly processesByPort = new Map<number, FakeOpenCodeProcess>();

  constructor(ports: number[], options: { autoAnnounce: boolean }) {
    this.ports = [...ports];
    this.autoAnnounce = options.autoAnnounce;
  }

  get launchedPorts(): number[] {
    return Array.from(this.processesByPort.keys());
  }

  readonly allocatePort: OpenCodePortAllocator = async () => {
    const port = this.ports.shift();
    if (!port) {
      throw new Error("No fake OpenCode port available");
    }
    return port;
  };

  readonly resolveCommandPrefix: OpenCodeCommandPrefixResolver = async () => ({
    command: "opencode",
    args: [],
  });

  readonly spawnServerProcess: OpenCodeServerProcessSpawner = (command, args, options) => {
    this.spawnCalls.push({ command, args, options });
    const port = Number(args.at(-1));
    const process = new FakeOpenCodeProcess({ port, pid: 10_000 + port });
    this.processesByChild.set(process.child, process);
    this.processesByPort.set(port, process);
    if (this.autoAnnounce) {
      queueMicrotask(() => process.announceListening());
    }
    return process.child;
  };

  readonly terminateProcess: ProcessTerminator = async (target: TreeKillTarget) => {
    const process = this.processForChild(target as ChildProcess);
    this.terminatedPorts.push(process.port);
    process.exitBySignal("SIGTERM");
    return "terminated";
  };

  processForPort(port: number): FakeOpenCodeProcess {
    const process = this.processesByPort.get(port);
    if (!process) {
      throw new Error(`No fake OpenCode process for port ${port}`);
    }
    return process;
  }

  async settle(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
  }

  private processForChild(child: ChildProcess): FakeOpenCodeProcess {
    const process = this.processesByChild.get(child);
    if (!process) {
      throw new Error("Unknown fake OpenCode process");
    }
    return process;
  }
}

class FakeOpenCodeProcess extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly child: ChildProcess;
  readonly port: number;
  readonly pid: number;
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor(options: { port: number; pid: number }) {
    super();
    this.port = options.port;
    this.pid = options.pid;
    this.child = this as unknown as ChildProcess;
  }

  announceListening(): void {
    this.stdout.emit("data", Buffer.from("listening on"));
  }

  exitNormally(): void {
    this.exitCode = 0;
    this.emit("exit", 0, null);
  }

  exitBySignal(signal: NodeJS.Signals): void {
    this.killed = true;
    this.signalCode = signal;
    this.emit("exit", null, signal);
  }

  markKillSignalSent(): void {
    this.killed = true;
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.exitBySignal(signal ?? "SIGTERM");
    return true;
  }
}

class FakeManagedProcesses implements ManagedProcessRegistry {
  private records: ManagedProcessRecord[] = [];

  async record(input: ManagedProcessRecordInput): Promise<ManagedProcessRecord> {
    const record: ManagedProcessRecord = {
      id: `managed-process-${this.records.length + 1}`,
      ...input,
      metadata: input.metadata ?? {},
      identity: { commandLine: null, startedAt: null },
      createdAt: "test-created-at",
    };
    this.records.push(record);
    return record;
  }

  async remove(id: string): Promise<void> {
    this.records = this.records.filter((record) => record.id !== id);
  }

  async list(): Promise<ManagedProcessRecord[]> {
    return this.records;
  }

  async reapStale(): Promise<ManagedProcessReapResult> {
    return {
      checked: 0,
      dead: 0,
      mismatched: 0,
      removed: 0,
      terminated: 0,
      errors: [],
    };
  }
}

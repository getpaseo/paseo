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

afterEach(() => {
  vi.useRealTimers();
});

describe("OpenCodeServerManager generations", () => {
  test("getInstance returns distinct managers for distinct runtime settings", async () => {
    const runtimeA = new FakeOpenCodeServerRuntime([5001, 5002], { autoAnnounce: true });
    const runtimeB = new FakeOpenCodeServerRuntime([5011, 5012], { autoAnnounce: true });
    const logger = createTestLogger();

    const managerA = OpenCodeServerManager.getInstance({
      logger,
      runtimeSettings: { command: "opencode-a" },
      managedProcesses: runtimeA.managedProcesses,
      portAllocator: runtimeA.allocatePort,
      resolveCommandPrefix: runtimeA.resolveCommandPrefix,
      spawnServerProcess: runtimeA.spawnServerProcess,
      terminateProcess: runtimeA.terminateProcess,
    });

    const managerB = OpenCodeServerManager.getInstance({
      logger,
      runtimeSettings: { command: "opencode-b" },
      managedProcesses: runtimeB.managedProcesses,
      portAllocator: runtimeB.allocatePort,
      resolveCommandPrefix: runtimeB.resolveCommandPrefix,
      spawnServerProcess: runtimeB.spawnServerProcess,
      terminateProcess: runtimeB.terminateProcess,
    });

    expect(managerA).not.toBe(managerB);

    const acquisitionA = await managerA.acquireCurrent();
    const acquisitionB = await managerB.acquireCurrent();

    expect(acquisitionA.server.url).toBe("http://127.0.0.1:5001");
    expect(acquisitionB.server.url).toBe("http://127.0.0.1:5011");
    expect(runtimeA.launchedPorts).toEqual([5001]);
    expect(runtimeB.launchedPorts).toEqual([5011]);

    await acquisitionA.release();
    await acquisitionB.release();
    await managerA.shutdown();
    await managerB.shutdown();
    expect(runtimeA.terminatedPorts).toEqual([5001]);
    expect(runtimeB.terminatedPorts).toEqual([5011]);
  });

  test("getInstance returns same manager for identical runtime settings", async () => {
    const runtime = new FakeOpenCodeServerRuntime([5101], { autoAnnounce: true });
    const logger = createTestLogger();

    const manager1 = OpenCodeServerManager.getInstance({
      logger,
      runtimeSettings: { command: "opencode-same" },
      managedProcesses: runtime.managedProcesses,
      portAllocator: runtime.allocatePort,
      resolveCommandPrefix: runtime.resolveCommandPrefix,
      spawnServerProcess: runtime.spawnServerProcess,
      terminateProcess: runtime.terminateProcess,
    });

    const manager2 = OpenCodeServerManager.getInstance({
      logger,
      runtimeSettings: { command: "opencode-same" },
      managedProcesses: runtime.managedProcesses,
      portAllocator: runtime.allocatePort,
      resolveCommandPrefix: runtime.resolveCommandPrefix,
      spawnServerProcess: runtime.spawnServerProcess,
      terminateProcess: runtime.terminateProcess,
    });

    expect(manager1).toBe(manager2);

    const acquisition = await manager1.acquireCurrent();
    expect(acquisition.server.url).toBe("http://127.0.0.1:5101");
    await acquisition.release();
    await manager1.shutdown();
    expect(runtime.terminatedPorts).toEqual([5101]);
  });

  test("getInstance isolates identical runtime settings across server scopes", async () => {
    const logger = createTestLogger();
    const scopeA = {};
    const scopeB = {};
    const settings = { command: "opencode-scoped" };

    const managerA = OpenCodeServerManager.getInstance({
      logger,
      runtimeSettings: settings,
      scope: scopeA,
    });
    const managerB = OpenCodeServerManager.getInstance({
      logger,
      runtimeSettings: settings,
      scope: scopeB,
    });

    expect(managerA).not.toBe(managerB);
    expect(
      OpenCodeServerManager.getInstance({ logger, runtimeSettings: settings, scope: scopeA }),
    ).toBe(managerA);
    await managerA.shutdown();
    await managerB.shutdown();
  });

  test("getInstance shares a manager when environment entries have different insertion order", async () => {
    const logger = createTestLogger();
    const first = OpenCodeServerManager.getInstance({
      logger,
      runtimeSettings: { env: { Z_KEY: "last", A_KEY: "first" } },
    });
    const second = OpenCodeServerManager.getInstance({
      logger,
      runtimeSettings: { env: { A_KEY: "first", Z_KEY: "last" } },
    });

    expect(second).toBe(first);
    await first.shutdown();
  });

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
        expect.objectContaining({ msg: "OpenCode server generation released", port: 4082 }),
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

    expect(runtime.terminatedPorts).toEqual([4102, 4101]);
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

    expect(runtime.terminatedPorts).toEqual([4302, 4301]);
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
    const { runtime } = createTestManager([4478, 4479]);
    let releasePort!: () => void;
    const portHeld = new Promise<void>((resolve) => {
      releasePort = resolve;
    });
    const manager = new OpenCodeServerManager({
      logger: createTestLogger(),
      managedProcesses: runtime.managedProcesses,
      portAllocator: async () => {
        await portHeld;
        return runtime.allocatePort();
      },
      resolveCommandPrefix: runtime.resolveCommandPrefix,
      spawnServerProcess: runtime.spawnServerProcess,
      terminateProcess: runtime.terminateProcess,
    });

    const acquisition = manager.acquireCurrent();
    const shutdown = manager.shutdown();
    releasePort();
    await shutdown;

    await expect(acquisition).rejects.toThrow("OpenCode server manager shut down");
    expect(runtime.launchedPorts).toEqual([]);
    expect(await runtime.managedProcesses.list()).toEqual([]);

    const later = await manager.acquireCurrent();
    expect(later.server.url).toBe("http://127.0.0.1:4479");
    await later.release();
  });

  test("shutdown stops a rotation that has not started its server yet", async () => {
    const { runtime } = createTestManager([4490, 4491], { autoAnnounce: false });
    let releaseStop!: () => void;
    const stopHeld = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const manager = new OpenCodeServerManager({
      logger: createTestLogger(),
      managedProcesses: runtime.managedProcesses,
      portAllocator: runtime.allocatePort,
      resolveCommandPrefix: runtime.resolveCommandPrefix,
      spawnServerProcess: runtime.spawnServerProcess,
      terminateProcess: async (target, options) => {
        await stopHeld;
        return runtime.terminateProcess(target, options);
      },
    });

    const first = manager.acquireCurrent();
    await runtime.settle();
    const rotation = manager.acquireNew();
    await runtime.settle();
    const shutdown = manager.shutdown();
    releaseStop();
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
    expect(runtime.terminatedPorts).toEqual([4473]);

    runtime.processForPort(4474).announceListening();
    const dedicatedAcquisition = await dedicatedStart;

    expect(dedicatedAcquisition.server.url).toBe("http://127.0.0.1:4474");

    await dedicatedAcquisition.release();
    expect(runtime.terminatedPorts).toEqual([4473, 4474]);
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

    expect(runtime.terminatedPorts).toEqual([4502, 4503, 4501]);
  });

  test("final release detaches the terminating generation before a concurrent acquire", async () => {
    const { manager, runtime } = createTestManager([4551, 4552]);

    const first = await manager.acquireCurrent();
    const release = first.release();
    const next = await manager.acquireCurrent();

    await release;
    expect(next.server.url).toBe("http://127.0.0.1:4552");
    expect(runtime.terminatedPorts).toEqual([4551]);

    await next.release();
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
  } = {},
): {
  manager: OpenCodeServerManager;
  runtime: FakeOpenCodeServerRuntime;
} {
  const { opencodeHomeDir } = options;
  const runtime = new FakeOpenCodeServerRuntime(ports, {
    autoAnnounce: options.autoAnnounce ?? true,
  });
  return {
    manager: new OpenCodeServerManager({
      logger: options.logger ?? createTestLogger(),
      baseEnv: options.baseEnv,
      managedProcesses: runtime.managedProcesses,
      portAllocator: runtime.allocatePort,
      resolveCommandPrefix: runtime.resolveCommandPrefix,
      ...(opencodeHomeDir ? { resolveHomeDir: () => opencodeHomeDir } : {}),
      spawnServerProcess: runtime.spawnServerProcess,
      terminateProcess: runtime.terminateProcess,
    }),
    runtime,
  };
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

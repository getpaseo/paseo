import { execFile, execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { scheduler } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findFreePort } from "./workspace-service-port-allocator.js";
import { ScriptHealthMonitor, type ScriptHealthEntry } from "./script-health-monitor.js";
import { spawnWorkspaceScript } from "./worktree-bootstrap.js";
import { createTestProjectConfigStore } from "../test-utils/project-config-store.js";
import { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import type { TerminalManager } from "../terminal/terminal-manager.js";

interface TcpServerHandle {
  port: number;
  server: net.Server;
}

function createWorkspaceRepo(options?: {
  branchName?: string;
  paseoConfig?: Record<string, unknown>;
}): { tempDir: string; repoDir: string; cleanup: () => void } {
  const tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "script-health-monitor-")));
  const repoDir = path.join(tempDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", options?.branchName ?? "main"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "user.email", "test@test.com"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "pipe" });
  writeFileSync(path.join(repoDir, "README.md"), "hello\n");
  if (options?.paseoConfig) {
    writeFileSync(path.join(repoDir, "paseo.json"), JSON.stringify(options.paseoConfig, null, 2));
  }
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "initial"], {
    cwd: repoDir,
    stdio: "pipe",
  });

  return {
    tempDir,
    repoDir,
    cleanup: () => {
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

function createStubTerminalManager(
  createTerminalCalls: Array<{ cwd: string; name?: string; env?: Record<string, string> }>,
) {
  return {
    async getTerminals() {
      return [];
    },
    async createTerminal(options: { cwd: string; name?: string; env?: Record<string, string> }) {
      createTerminalCalls.push(options);
      return {
        id: `term-${options.name ?? "terminal"}`,
        name: options.name ?? "Terminal",
        cwd: options.cwd,
        send: () => {},
        subscribe: () => () => {},
        onExit: () => () => {},
        onCommandFinished: () => () => {},
        hasOutput: () => true,
        kill: () => {},
        onTitleChange: () => () => {},
        getSize: () => ({ rows: 1, cols: 1 }),
        getTitle: () => undefined,
        getExitInfo: () => null,
        killAndWait: async () => {},
      };
    },
    registerCwdEnv() {},
    getTerminal() {
      return undefined;
    },
    killTerminal() {},
    async killTerminalAndWait() {},
    listDirectories() {
      return [];
    },
    killAll() {},
    subscribeTerminalsChanged() {
      return () => {};
    },
  };
}

async function startTcpServer(host = "127.0.0.1"): Promise<TcpServerHandle> {
  const server = net.createServer((socket) => {
    socket.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to resolve TCP server address");
  }

  return { port: address.port, server };
}

async function closeServer(server: net.Server): Promise<void> {
  if (!server.listening) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

async function advancePoll(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 20; i += 1) {
    await scheduler.yield();
  }
}

class FakeProbeSocket extends EventEmitter {
  destroyed = false;
  private readonly onSetTimeout?: () => void;

  constructor(options?: { onSetTimeout?: () => void }) {
    super();
    this.onSetTimeout = options?.onSetTimeout;
  }

  setTimeout(_timeout: number): this {
    this.onSetTimeout?.();
    return this;
  }

  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

async function captureUnhandledRejections(
  run: (unhandledRejections: unknown[]) => Promise<void>,
): Promise<void> {
  const unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on("unhandledRejection", onUnhandledRejection);
  try {
    await run(unhandledRejections);
  } finally {
    process.off("unhandledRejection", onUnhandledRejection);
  }
}

function registerRunningService(
  runtimeStore: WorkspaceScriptRuntimeStore,
  input: { workspaceId: string; scriptName: string; port: number },
): void {
  runtimeStore.set({
    workspaceId: input.workspaceId,
    scriptName: input.scriptName,
    type: "service",
    lifecycle: "running",
    terminalId: `term-${input.scriptName}`,
    exitCode: null,
    port: input.port,
  });
}

describe("ScriptHealthMonitor", () => {
  const servers = new Set<net.Server>();

  afterEach(async () => {
    vi.useRealTimers();

    await Promise.all(Array.from(servers, (server) => closeServer(server)));
    servers.clear();
  });

  it.each(["127.0.0.1", "::1"])("reports a service bound only to %s as healthy", async (host) => {
    const service = await startTcpServer(host);
    servers.add(service.server);
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    registerRunningService(runtimeStore, {
      workspaceId: "workspace-a",
      scriptName: "api",
      port: service.port,
    });
    const updates: ScriptHealthEntry[][] = [];
    const monitor = new ScriptHealthMonitor({
      runtimeStore,
      onChange: (_workspaceId, scripts) => updates.push(scripts),
      pollIntervalMs: 10,
      probeTimeoutMs: 100,
      graceMs: 0,
      failuresBeforeStopped: 1,
    });
    monitor.start();
    try {
      await vi.waitFor(() => {
        expect(updates).toEqual([
          [
            {
              scriptName: "api",
              port: service.port,
              health: "healthy",
            },
          ],
        ]);
      });
    } finally {
      monitor.stop();
    }
  });

  it("starts new running services in pending and transitions to healthy after the grace period", async () => {
    vi.useFakeTimers();

    const healthy = await startTcpServer();
    servers.add(healthy.server);

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const onChange = vi.fn<(workspaceId: string, services: ScriptHealthEntry[]) => void>();
    const monitor = new ScriptHealthMonitor({
      runtimeStore,
      onChange,
      pollIntervalMs: 1_000,
      probeTimeoutMs: 100,
      graceMs: 5_000,
    });

    monitor.start();
    registerRunningService(runtimeStore, {
      workspaceId: "workspace-a",
      scriptName: "api",
      port: healthy.port,
    });

    expect(monitor.getHealthForScript("workspace-a", "api")).toBe("pending");

    await advancePoll(4_000);
    expect(monitor.getHealthForScript("workspace-a", "api")).toBe("pending");
    expect(onChange).not.toHaveBeenCalled();

    await advancePoll(1_000);
    monitor.stop();

    expect(monitor.getHealthForScript("workspace-a", "api")).toBe("healthy");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("workspace-a", [
      {
        scriptName: "api",
        port: healthy.port,
        health: "healthy",
      },
    ]);
  });

  it("transitions pending services to unhealthy after the grace period and required failures", async () => {
    vi.useFakeTimers();

    const deadPort = await findFreePort();
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    registerRunningService(runtimeStore, {
      workspaceId: "workspace-a",
      scriptName: "api",
      port: deadPort,
    });

    const onChange = vi.fn<(workspaceId: string, services: ScriptHealthEntry[]) => void>();
    const monitor = new ScriptHealthMonitor({
      runtimeStore,
      onChange,
      pollIntervalMs: 1_000,
      probeTimeoutMs: 100,
      graceMs: 2_000,
      failuresBeforeStopped: 2,
    });

    expect(monitor.getHealthForScript("workspace-a", "api")).toBe("pending");

    monitor.start();
    await advancePoll(2_000);
    expect(monitor.getHealthForScript("workspace-a", "api")).toBe("pending");
    expect(onChange).not.toHaveBeenCalled();

    await advancePoll(1_000);
    monitor.stop();

    expect(monitor.getHealthForScript("workspace-a", "api")).toBe("unhealthy");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("workspace-a", [
      {
        scriptName: "api",
        port: deadPort,
        health: "unhealthy",
      },
    ]);
  });

  it("does not emit when status has not changed", async () => {
    vi.useFakeTimers();

    const healthy = await startTcpServer();
    servers.add(healthy.server);

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    registerRunningService(runtimeStore, {
      workspaceId: "workspace-a",
      scriptName: "api",
      port: healthy.port,
    });

    const onChange = vi.fn<(workspaceId: string, services: ScriptHealthEntry[]) => void>();
    const monitor = new ScriptHealthMonitor({
      runtimeStore,
      onChange,
      pollIntervalMs: 1_000,
      probeTimeoutMs: 100,
      graceMs: 0,
    });

    monitor.start();
    await advancePoll(3_000);
    monitor.stop();

    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("requires 2 consecutive failures before marking a previously healthy service unhealthy", async () => {
    vi.useFakeTimers();

    const healthy = await startTcpServer();
    servers.add(healthy.server);

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    registerRunningService(runtimeStore, {
      workspaceId: "workspace-a",
      scriptName: "api",
      port: healthy.port,
    });

    const onChange = vi.fn<(workspaceId: string, services: ScriptHealthEntry[]) => void>();
    const monitor = new ScriptHealthMonitor({
      runtimeStore,
      onChange,
      pollIntervalMs: 1_000,
      probeTimeoutMs: 100,
      graceMs: 0,
      failuresBeforeStopped: 2,
    });

    monitor.start();
    await advancePoll(1_000);
    expect(onChange).toHaveBeenCalledTimes(1);

    await closeServer(healthy.server);
    servers.delete(healthy.server);

    await advancePoll(1_000);
    expect(monitor.getHealthForScript("workspace-a", "api")).toBe("healthy");
    expect(onChange).toHaveBeenCalledTimes(1);

    await advancePoll(1_000);
    monitor.stop();

    expect(monitor.getHealthForScript("workspace-a", "api")).toBe("unhealthy");
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith("workspace-a", [
      {
        scriptName: "api",
        port: healthy.port,
        health: "unhealthy",
      },
    ]);
  });

  it("stops polling stopped services and clears their health state", async () => {
    vi.useFakeTimers();

    const healthy = await startTcpServer();
    servers.add(healthy.server);

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    registerRunningService(runtimeStore, {
      workspaceId: "workspace-a",
      scriptName: "api",
      port: healthy.port,
    });

    const onChange = vi.fn<(workspaceId: string, services: ScriptHealthEntry[]) => void>();
    const monitor = new ScriptHealthMonitor({
      runtimeStore,
      onChange,
      pollIntervalMs: 1_000,
      probeTimeoutMs: 100,
      graceMs: 0,
      failuresBeforeStopped: 2,
    });

    monitor.start();
    await advancePoll(1_000);
    expect(monitor.getHealthForScript("workspace-a", "api")).toBe("healthy");
    expect(onChange).toHaveBeenCalledTimes(1);

    runtimeStore.set({
      workspaceId: "workspace-a",
      scriptName: "api",
      type: "service",
      lifecycle: "stopped",
      terminalId: "term-api",
      exitCode: 0,
      port: null,
    });
    await closeServer(healthy.server);
    servers.delete(healthy.server);

    await advancePoll(3_000);
    monitor.stop();

    expect(monitor.getHealthForScript("workspace-a", "api")).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("calls onChange with the full service list when multiple services change in one workspace", async () => {
    vi.useFakeTimers();

    const api = await startTcpServer();
    const web = await startTcpServer();
    servers.add(api.server);
    servers.add(web.server);

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    registerRunningService(runtimeStore, {
      workspaceId: "workspace-a",
      scriptName: "api",
      port: api.port,
    });
    registerRunningService(runtimeStore, {
      workspaceId: "workspace-a",
      scriptName: "web",
      port: web.port,
    });

    const onChange = vi.fn<(workspaceId: string, services: ScriptHealthEntry[]) => void>();
    const monitor = new ScriptHealthMonitor({
      runtimeStore,
      onChange,
      pollIntervalMs: 1_000,
      probeTimeoutMs: 100,
      graceMs: 0,
    });

    monitor.start();
    await advancePoll(1_000);
    monitor.stop();

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("workspace-a", [
      {
        scriptName: "api",
        port: api.port,
        health: "healthy",
      },
      {
        scriptName: "web",
        port: web.port,
        health: "healthy",
      },
    ]);
  });

  it("only probes running services and ignores plain scripts", async () => {
    vi.useFakeTimers();

    const service = await startTcpServer();
    servers.add(service.server);

    const workspace = createWorkspaceRepo({
      paseoConfig: {
        scripts: {
          typecheck: { command: "npm run typecheck" },
          api: { type: "service", command: "npm run api", port: service.port },
        },
      },
    });
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const createTerminalCalls: Array<{ cwd: string; name?: string; env?: Record<string, string> }> =
      [];

    try {
      const projectConfigStore = createTestProjectConfigStore();
      await Promise.all(
        ["typecheck", "api"].map((scriptName) =>
          spawnWorkspaceScript({
            repoRoot: workspace.repoDir,
            workspaceId: workspace.repoDir,
            branchName: null,
            scriptName,
            runtimeStore,
            projectConfigStore,
            terminalManager: createStubTerminalManager(
              createTerminalCalls,
            ) as unknown as TerminalManager,
          }),
        ),
      );

      expect(createTerminalCalls).toHaveLength(2);
      expect(runtimeStore.listRunningServices()).toEqual([
        {
          workspaceId: workspace.repoDir,
          scriptName: "api",
          type: "service",
          lifecycle: "running",
          terminalId: "term-api",
          exitCode: null,
          port: service.port,
        },
      ]);

      const onChange = vi.fn<(workspaceId: string, services: ScriptHealthEntry[]) => void>();
      const monitor = new ScriptHealthMonitor({
        runtimeStore,
        onChange,
        pollIntervalMs: 1_000,
        probeTimeoutMs: 100,
        graceMs: 0,
      });

      monitor.start();
      await advancePoll(1_000);
      monitor.stop();

      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledWith(workspace.repoDir, [
        {
          scriptName: "api",
          port: service.port,
          health: "healthy",
        },
      ]);
      expect(monitor.getHealthForScript(workspace.repoDir, "typecheck")).toBeNull();
    } finally {
      workspace.cleanup();
    }
  });

  it("coalesces multiple service changes in the same workspace into one onChange call per poll cycle", async () => {
    vi.useFakeTimers();

    const api = await startTcpServer();
    const web = await startTcpServer();
    servers.add(api.server);
    servers.add(web.server);

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    registerRunningService(runtimeStore, {
      workspaceId: "workspace-a",
      scriptName: "api",
      port: api.port,
    });
    registerRunningService(runtimeStore, {
      workspaceId: "workspace-a",
      scriptName: "web",
      port: web.port,
    });

    const onChange = vi.fn<(workspaceId: string, services: ScriptHealthEntry[]) => void>();
    const monitor = new ScriptHealthMonitor({
      runtimeStore,
      onChange,
      pollIntervalMs: 1_000,
      probeTimeoutMs: 100,
      graceMs: 0,
      failuresBeforeStopped: 2,
    });

    monitor.start();
    await advancePoll(1_000);
    expect(onChange).toHaveBeenCalledTimes(1);

    onChange.mockClear();
    await closeServer(api.server);
    await closeServer(web.server);
    servers.delete(api.server);
    servers.delete(web.server);

    await advancePoll(1_000);
    expect(onChange).not.toHaveBeenCalled();

    await advancePoll(1_000);
    monitor.stop();

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("workspace-a", [
      {
        scriptName: "api",
        port: api.port,
        health: "unhealthy",
      },
      {
        scriptName: "web",
        port: web.port,
        health: "unhealthy",
      },
    ]);
  });

  it("does not emit an unhandled rejection when a runtime store lookup fails during poll", async () => {
    vi.useFakeTimers();

    const healthy = await startTcpServer();
    servers.add(healthy.server);

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    registerRunningService(runtimeStore, {
      workspaceId: "workspace-a",
      scriptName: "api",
      port: healthy.port,
    });

    const realListRunningServices = runtimeStore.listRunningServices.bind(runtimeStore);
    let shouldFail = false;
    runtimeStore.listRunningServices = () => {
      if (shouldFail) {
        shouldFail = false;
        throw new Error("store lookup failed");
      }
      return realListRunningServices();
    };

    const warn = vi.fn();
    const onChange = vi.fn<(workspaceId: string, services: ScriptHealthEntry[]) => void>();
    const monitor = new ScriptHealthMonitor({
      runtimeStore,
      onChange,
      logger: { warn },
      pollIntervalMs: 1_000,
      probeTimeoutMs: 100,
      graceMs: 0,
    });

    await captureUnhandledRejections(async (unhandledRejections) => {
      try {
        // Seed state before enabling the failing poll lookup.
        monitor.start();
        shouldFail = true;

        await advancePoll(1_000);
        expect(unhandledRejections).toEqual([]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(onChange).not.toHaveBeenCalled();

        // Next poll tick recovers cleanly after the failed poll.
        await advancePoll(1_000);
        expect(unhandledRejections).toEqual([]);
        expect(monitor.getHealthForScript("workspace-a", "api")).toBe("healthy");
        expect(onChange).toHaveBeenCalledTimes(1);
      } finally {
        monitor.stop();
      }
    });
  });

  it("treats an out-of-range port as unhealthy without aborting healthy services in the same poll", async () => {
    vi.useFakeTimers();

    const healthy = await startTcpServer();
    servers.add(healthy.server);

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    registerRunningService(runtimeStore, {
      workspaceId: "workspace-a",
      scriptName: "api",
      port: healthy.port,
    });
    registerRunningService(runtimeStore, {
      workspaceId: "workspace-a",
      scriptName: "bad-port",
      port: 70_000,
    });

    const onChange = vi.fn<(workspaceId: string, services: ScriptHealthEntry[]) => void>();
    const monitor = new ScriptHealthMonitor({
      runtimeStore,
      onChange,
      pollIntervalMs: 1_000,
      probeTimeoutMs: 100,
      graceMs: 0,
      failuresBeforeStopped: 1,
    });

    await captureUnhandledRejections(async (unhandledRejections) => {
      try {
        monitor.start();
        await advancePoll(1_000);

        expect(unhandledRejections).toEqual([]);
        expect(monitor.getHealthForScript("workspace-a", "api")).toBe("healthy");
        expect(monitor.getHealthForScript("workspace-a", "bad-port")).toBe("unhealthy");
        expect(onChange).toHaveBeenCalledTimes(1);
        expect(onChange).toHaveBeenCalledWith("workspace-a", [
          {
            scriptName: "api",
            port: healthy.port,
            health: "healthy",
          },
          {
            scriptName: "bad-port",
            port: 70_000,
            health: "unhealthy",
          },
        ]);
      } finally {
        monitor.stop();
      }
    });
  });

  it("cancels pending probe sockets on stop() and ignores post-stop poll completions", async () => {
    vi.useFakeTimers();

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    registerRunningService(runtimeStore, {
      workspaceId: "workspace-a",
      scriptName: "api",
      port: 4123,
    });

    const sockets: FakeProbeSocket[] = [];
    const onChange = vi.fn<(workspaceId: string, services: ScriptHealthEntry[]) => void>();
    const monitor = new ScriptHealthMonitor({
      runtimeStore,
      onChange,
      connectToService: () => {
        const socket = new FakeProbeSocket();
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 1_000,
      probeTimeoutMs: 100,
      graceMs: 0,
      failuresBeforeStopped: 1,
    });

    try {
      monitor.start();
      expect(monitor.getHealthForScript("workspace-a", "api")).toBe("pending");

      vi.advanceTimersByTime(1_000);
      expect(sockets).toHaveLength(1);
      expect(sockets[0].destroyed).toBe(false);

      // Stopping must destroy the in-flight probe socket and discard the settled poll result.
      monitor.stop();
      expect(sockets[0].destroyed).toBe(true);

      // Drain microtasks from the cancelled probe and simulate any late connect event.
      await scheduler.yield();
      sockets[0].emit("connect");
      await scheduler.yield();

      expect(onChange).not.toHaveBeenCalled();
      expect(monitor.getHealthForScript("workspace-a", "api")).toBe("pending");
    } finally {
      monitor.stop();
    }
  });

  it("unrefs its polling interval so an active monitor does not keep Node alive", async () => {
    const execFileAsync = promisify(execFile);
    const monitorUrl = pathToFileURL(
      path.resolve(import.meta.dirname, "script-health-monitor.ts"),
    ).href;
    const storeUrl = pathToFileURL(
      path.resolve(import.meta.dirname, "workspace-script-runtime-store.ts"),
    ).href;

    const script = `
      const { ScriptHealthMonitor } = await import(${JSON.stringify(monitorUrl)});
      const { WorkspaceScriptRuntimeStore } = await import(${JSON.stringify(storeUrl)});
      const monitor = new ScriptHealthMonitor({
        runtimeStore: new WorkspaceScriptRuntimeStore(),
        onChange: () => {},
        pollIntervalMs: 60_000,
      });
      monitor.start();
      process.stdout.write("unref-ok");
      // Intentionally do NOT call monitor.stop(): the interval must be unref'd.
    `;

    const result = await execFileAsync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      { timeout: 10_000 },
    );
    expect(result.stdout.trim()).toBe("unref-ok");
  });

  it("catches probe rejections, logs a warning, and recovers on the next poll", async () => {
    vi.useFakeTimers();

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    registerRunningService(runtimeStore, {
      workspaceId: "workspace-a",
      scriptName: "api",
      port: 4123,
    });

    const warn = vi.fn();
    let shouldFailProbe = true;
    const sockets: FakeProbeSocket[] = [];
    const onChange = vi.fn<(workspaceId: string, services: ScriptHealthEntry[]) => void>();
    const monitor = new ScriptHealthMonitor({
      runtimeStore,
      onChange,
      logger: { warn },
      connectToService: () => {
        const failThisProbe = shouldFailProbe;
        shouldFailProbe = false;
        const socket = new FakeProbeSocket({
          onSetTimeout: failThisProbe
            ? () => {
                throw new Error("probe rejected");
              }
            : undefined,
        });
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 1_000,
      graceMs: 0,
    });

    await captureUnhandledRejections(async (unhandledRejections) => {
      try {
        monitor.start();
        vi.advanceTimersByTime(1_000);
        await scheduler.yield();

        expect(unhandledRejections).toEqual([]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(onChange).not.toHaveBeenCalled();
        expect(monitor.getHealthForScript("workspace-a", "api")).toBe("pending");

        vi.advanceTimersByTime(1_000);
        expect(sockets).toHaveLength(2);
        sockets[1].emit("connect");
        await scheduler.yield();

        expect(unhandledRejections).toEqual([]);
        expect(monitor.getHealthForScript("workspace-a", "api")).toBe("healthy");
        expect(onChange).toHaveBeenCalledTimes(1);
      } finally {
        monitor.stop();
      }
    });
  });

  it("ignores stale poll completions across stop() and immediate start()", async () => {
    vi.useFakeTimers();

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    registerRunningService(runtimeStore, {
      workspaceId: "workspace-a",
      scriptName: "api",
      port: 4123,
    });

    const sockets: FakeProbeSocket[] = [];
    const onChange = vi.fn<(workspaceId: string, services: ScriptHealthEntry[]) => void>();
    const monitor = new ScriptHealthMonitor({
      runtimeStore,
      onChange,
      connectToService: () => {
        const socket = new FakeProbeSocket();
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 1_000,
      graceMs: 0,
      failuresBeforeStopped: 1,
    });

    try {
      monitor.start();
      vi.advanceTimersByTime(1_000);
      expect(sockets).toHaveLength(1);

      // Stop cancels run 1's probe (resolving false on microtasks), then start() restores intervalHandle
      // before run 1's post-await continuation executes.
      monitor.stop();
      expect(sockets[0].destroyed).toBe(true);
      monitor.start();

      // Run 1's stale continuation must be ignored by the generation check even though intervalHandle is set.
      await scheduler.yield();
      expect(monitor.getHealthForScript("workspace-a", "api")).toBe("pending");
      expect(onChange).not.toHaveBeenCalled();

      // Run 2 polls cleanly and publishes healthy state.
      vi.advanceTimersByTime(1_000);
      expect(sockets).toHaveLength(2);
      sockets[1].emit("connect");
      await scheduler.yield();

      expect(monitor.getHealthForScript("workspace-a", "api")).toBe("healthy");
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenLastCalledWith("workspace-a", [
        {
          scriptName: "api",
          port: 4123,
          health: "healthy",
        },
      ]);
    } finally {
      monitor.stop();
    }
  });
});

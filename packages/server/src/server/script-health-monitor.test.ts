import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { scheduler } from "node:timers/promises";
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
});

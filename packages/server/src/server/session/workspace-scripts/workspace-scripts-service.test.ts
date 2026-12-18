import { DaemonConfigStore } from "../../daemon-config-store.js";
import type { PaseoServicePortAllocation } from "@getpaseo/protocol/paseo-config-schema";
import { buildServiceTunnelExposureId } from "../../tunnels/index.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pino } from "pino";
import { afterEach, describe, expect, test } from "vitest";
import type {
  ScriptStatusUpdateMessage,
  SessionOutboundMessage,
  StartWorkspaceScriptRequest,
} from "../../messages.js";
import type { TerminalManager } from "../../../terminal/terminal-manager.js";
import type { TunnelTarget } from "@getpaseo/plugin/server";
import type {
  PersistedProjectRecord,
  PersistedWorkspaceRecord,
  WorkspaceRegistry,
} from "../../workspace-registry.js";
import { createNoGitWorkspaceRuntimeSnapshot } from "../../test-utils/workspace-git-service-stub.js";
import { TunnelManager } from "../../tunnels/index.js";
import { WorkspaceScriptRuntimeStore } from "../../workspace-script-runtime-store.js";
import type {
  SpawnWorkspaceScriptOptions,
  WorktreeScriptResult,
} from "../../worktree-bootstrap.js";
import type { WorkspaceRuntimeStore } from "../../workspace-runtime-store/index.js";
import { createTestProjectConfigStore } from "../../../test-utils/project-config-store.js";
import { createWorkspaceScriptsService } from "./workspace-scripts-service.js";
import type { PluginLifecycle } from "../../plugins/lifecycle/index.js";
import type { DaemonCaller } from "../../authorization/index.js";

const logger = pino({ level: "silent" });

function fakeWorkspaceRegistry(
  record: PersistedWorkspaceRecord | null,
): Pick<WorkspaceRegistry, "get"> {
  return {
    async get() {
      return record;
    },
  };
}

function fakeRuntimeStore() {
  const snapshot = createNoGitWorkspaceRuntimeSnapshot("/tmp/repo");
  snapshot.git = {
    ...snapshot.git,
    isGit: true,
    repoRoot: "/tmp/repo",
    currentBranch: "feature/scripts",
    remoteUrl: "https://github.com/getpaseo/paseo.git",
    hasRemote: true,
  };

  return {
    get() {
      return snapshot;
    },
  };
}

const availableTerminalManager = {} as unknown as TerminalManager;

interface BuildOptions {
  scriptRuntimeStore?: WorkspaceScriptRuntimeStore | null;
  terminalManager?: TerminalManager | null;
  tunnelManager?: TunnelManager | null;
  workspace?: PersistedWorkspaceRecord | null;
  spawnThrows?: string;
  spawnImpl?: (options: SpawnWorkspaceScriptOptions) => Promise<WorktreeScriptResult>;
  runtimeStore?: Pick<WorkspaceRuntimeStore, "get">;
  automationError?: Error;
  getGlobalServicePorts?: () => Promise<PaseoServicePortAllocation | undefined>;
  lifecycle?: Pick<PluginLifecycle, "before">;
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function buildService(options: BuildOptions = {}) {
  const emitted: SessionOutboundMessage[] = [];
  const published: ScriptStatusUpdateMessage[] = [];
  const spawnCalls: SpawnWorkspaceScriptOptions[] = [];
  const workspace =
    options.workspace === undefined
      ? ({ workspaceId: "ws-1", cwd: "/tmp/repo" } as PersistedWorkspaceRecord)
      : options.workspace;

  const service = createWorkspaceScriptsService({
    scriptRuntimeStore:
      options.scriptRuntimeStore === undefined
        ? new WorkspaceScriptRuntimeStore()
        : options.scriptRuntimeStore,
    terminalManager:
      options.terminalManager === undefined ? availableTerminalManager : options.terminalManager,
    tunnelManager: options.tunnelManager ?? null,
    projectConfigStore: createTestProjectConfigStore(),
    workspaceRegistry: fakeWorkspaceRegistry(workspace),
    workspaceRuntimeStore: options.runtimeStore ?? fakeRuntimeStore(),
    getDaemonTcpHost: () => "127.0.0.1",
    resolveScriptHealth: null,
    getGlobalServicePorts: options.getGlobalServicePorts ?? (async () => undefined),
    lifecycle: options.lifecycle ?? null,
    logger,
    emit: (message) => emitted.push(message),
    publishStatusUpdate: (message) => published.push(message),
    async spawnWorkspaceScript(spawnOptions): Promise<WorktreeScriptResult> {
      spawnCalls.push(spawnOptions);
      if (options.spawnThrows) {
        throw new Error(options.spawnThrows);
      }
      if (options.spawnImpl) {
        return options.spawnImpl(spawnOptions);
      }
      spawnOptions.onLifecycleChanged?.();
      return {
        scriptName: spawnOptions.scriptName,
        port: null,
        terminalId: "terminal-1",
      };
    },
    assertAutomationAllowed: async () => {
      if (options.automationError) throw options.automationError;
    },
  });

  return { service, emitted, published, spawnCalls };
}

const request: StartWorkspaceScriptRequest = {
  type: "start_workspace_script_request",
  workspaceId: "ws-1",
  scriptName: "app",
  requestId: "req-1",
};

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("reads external service-port edits at the next launch without construction IO", async () => {
  const home = mkdtempSync(join(tmpdir(), "workspace-service-ports-"));
  tempDirs.push(home);
  const store = new DaemonConfigStore(home, {
    providers: {},
    mcp: { enabled: true, injectIntoAgents: false },
  });
  const { service, spawnCalls } = buildService({
    getGlobalServicePorts: () => store.readServicePorts(),
  });
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ worktrees: { servicePorts: { range: "9000-9999" } } }),
  );
  await service.start(request);
  expect(spawnCalls.map((call) => call.globalServicePorts)).toEqual([{ range: "9000-9999" }]);
});

describe("buildSnapshot", () => {
  test("returns no scripts when the runtime store is unavailable", async () => {
    const { service } = buildService({ scriptRuntimeStore: null });
    expect(
      await service.buildSnapshot({
        workspaceId: "ws-1",
        cwd: "/tmp/repo",
      } as PersistedWorkspaceRecord),
    ).toEqual([]);
  });

  test("returns no scripts for a workspace without a paseo.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "workspace-scripts-"));
    tempDirs.push(dir);
    const { service } = buildService();
    expect(
      await service.buildSnapshot({ workspaceId: "ws-1", cwd: dir } as PersistedWorkspaceRecord),
    ).toEqual([]);
  });

  test("projects service scripts without a Git snapshot and falls back to workspace branch", async () => {
    const directory = mkdtempSync(join(tmpdir(), "workspace-scripts-"));
    tempDirs.push(directory);
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({ scripts: { app: { type: "service", command: "npm run app", port: 3000 } } }),
    );
    const project = {
      projectId: "prj_no_snapshot",
      rootPath: directory,
      kind: "git",
      displayName: "app",
      customName: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
    } as PersistedProjectRecord;
    const workspace = {
      workspaceId: "ws-no-snapshot",
      projectId: project.projectId,
      cwd: directory,
      branch: "feature/persisted",
    } as PersistedWorkspaceRecord;
    const { service, spawnCalls } = buildService({
      workspace,
      runtimeStore: { get: () => null },
    });

    expect((await service.buildSnapshot(workspace, project))[0]).toMatchObject({
      scriptName: "app",
      type: "service",
      port: 3000,
      localProxyUrl: null,
      publicProxyUrl: null,
      proxyUrl: null,
      tunnel: null,
    });
    await service.start({ ...request, workspaceId: workspace.workspaceId });
    expect(spawnCalls[0]?.branchName).toBe(workspace.branch);
  });
});

describe("emitStatusUpdate", () => {
  test("publishes one script_status_update carrying the snapshot", async () => {
    const { service, emitted, published } = buildService();
    await service.emitStatusUpdate("ws-1", "/tmp/repo");
    expect(emitted).toEqual([]);
    expect(published).toEqual([
      { type: "script_status_update", payload: { workspaceId: "ws-1", scripts: [] } },
    ]);
  });
});

describe("stop", () => {
  test("closes any active service tunnel, kills the supervised terminal, and returns stopped metadata", async () => {
    const dir = mkdtempSync(join(tmpdir(), "workspace-scripts-"));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, "paseo.json"),
      JSON.stringify({ scripts: { web: { type: "service", command: "npm run web", port: 3000 } } }),
    );
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    runtimeStore.set({
      workspaceId: "ws-1",
      scriptName: "web",
      type: "service",
      lifecycle: "running",
      terminalId: "terminal-1",
      exitCode: null,
      port: 3000,
    });
    const tunnelManager = new TunnelManager();
    let tunnelClosed = false;
    tunnelManager.registerProvider({
      id: "cloudflared",
      pluginId: "cloudflared-tunnel",
      label: "Cloudflare Tunnel",
      status: async () => ({ status: "available" }),
      open(_id, _target, callbacks) {
        callbacks.onEvent({
          type: "ready",
          url: "https://web.trycloudflare.com",
          stability: "ephemeral",
        });
        return {
          async close() {
            tunnelClosed = true;
            callbacks.onClosed();
          },
        };
      },
    });
    const exposureId = buildServiceTunnelExposureId("ws-1", "web");
    await tunnelManager.expose({
      id: exposureId,
      providerId: "cloudflared",
      host: "127.0.0.1",
      port: 3000,
    });
    expect(tunnelManager.getExposure(exposureId)).not.toBeNull();

    const terminalManager = {
      getTerminal: (terminalId: string) => (terminalId === "terminal-1" ? {} : undefined),
      async killTerminalAndWait(terminalId: string) {
        expect(terminalId).toBe("terminal-1");
        runtimeStore.set({
          workspaceId: "ws-1",
          scriptName: "web",
          type: "service",
          lifecycle: "stopped",
          terminalId,
          exitCode: 143,
          port: null,
        });
      },
    } as unknown as TerminalManager;
    const { service } = buildService({
      workspace: { workspaceId: "ws-1", cwd: dir } as PersistedWorkspaceRecord,
      scriptRuntimeStore: runtimeStore,
      terminalManager,
      tunnelManager,
    });

    await expect(service.stop({ workspaceId: "ws-1", scriptName: "web" })).resolves.toMatchObject({
      scriptName: "web",
      type: "service",
      port: 3000,
      lifecycle: "stopped",
      exitCode: 143,
      terminalId: "terminal-1",
      tunnel: null,
      proxyUrl: null,
    });
    expect(tunnelClosed).toBe(true);
    expect(tunnelManager.getExposure(exposureId)).toBeNull();
  });
});

describe("tunnels", () => {
  function listenOnIpv6Loopback(): Promise<{ port: number; close(): Promise<void> }> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => socket.destroy());
      server.once("error", reject);
      server.listen(0, "::1", () => {
        const address = server.address();
        if (address === null || typeof address === "string") {
          reject(new Error("Server has no TCP address"));
          return;
        }
        resolve({
          port: address.port,
          close: () => new Promise<void>((done) => server.close(() => done())),
        });
      });
    });
  }

  function createTunnelManager(targets: TunnelTarget[]): TunnelManager {
    const tunnelManager = new TunnelManager();
    tunnelManager.registerProvider({
      id: "cloudflared",
      pluginId: "cloudflared-tunnel",
      label: "Cloudflare Tunnel",
      status: async () => ({ status: "available" }),
      open(_id, target, callbacks) {
        targets.push(target);
        callbacks.onEvent({
          type: "ready",
          url: "https://web.trycloudflare.com",
          stability: "ephemeral",
        });
        return {
          async close() {
            callbacks.onClosed();
          },
        };
      },
    });
    return tunnelManager;
  }

  function writeServiceConfig(port: number): string {
    const dir = mkdtempSync(join(tmpdir(), "workspace-scripts-"));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, "paseo.json"),
      JSON.stringify({ scripts: { web: { type: "service", command: "npm run web", port } } }),
    );
    return dir;
  }

  test("opens a tunnel to the loopback address the service listens on, then closes it", async () => {
    const listener = await listenOnIpv6Loopback();
    try {
      const dir = writeServiceConfig(listener.port);
      const runtimeStore = new WorkspaceScriptRuntimeStore();
      runtimeStore.set({
        workspaceId: "ws-1",
        scriptName: "web",
        type: "service",
        lifecycle: "running",
        terminalId: "terminal-1",
        exitCode: null,
        port: listener.port,
      });
      const targets: TunnelTarget[] = [];
      const { service, published } = buildService({
        workspace: { workspaceId: "ws-1", cwd: dir } as PersistedWorkspaceRecord,
        scriptRuntimeStore: runtimeStore,
        tunnelManager: createTunnelManager(targets),
      });

      const opened = await service.openTunnel({
        workspaceId: "ws-1",
        scriptName: "web",
        providerId: "cloudflared",
      });

      expect(targets).toEqual([
        expect.objectContaining({
          host: "::1",
          port: listener.port,
          slug: "web--feature-scripts--paseo",
        }),
      ]);
      expect(opened.tunnel).toMatchObject({
        exposureId: buildServiceTunnelExposureId("ws-1", "web"),
        state: "ready",
        url: "https://web.trycloudflare.com",
      });

      const closed = await service.closeTunnel({ workspaceId: "ws-1", scriptName: "web" });
      expect(closed.tunnel).toBeNull();
      await new Promise((resolve) => setImmediate(resolve));
      expect(published.at(-1)?.payload.scripts[0]?.tunnel ?? null).toBeNull();
    } finally {
      await listener.close();
    }
  });

  test("refuses to open a tunnel for a service that is not running", async () => {
    const dir = writeServiceConfig(3000);
    const targets: TunnelTarget[] = [];
    const { service } = buildService({
      workspace: { workspaceId: "ws-1", cwd: dir } as PersistedWorkspaceRecord,
      tunnelManager: createTunnelManager(targets),
    });

    await expect(
      service.openTunnel({ workspaceId: "ws-1", scriptName: "web", providerId: "cloudflared" }),
    ).rejects.toThrow("Service 'web' is not running");
    expect(targets).toEqual([]);
  });
});

describe("start", () => {
  test("refuses to start a script while repository automation is blocked", async () => {
    const { service, emitted, spawnCalls } = buildService({
      automationError: new Error(
        "Scripts are blocked for PR #42 from contributor/paseo. Run setup to allow them.",
      ),
    });

    await service.start(request);

    expect(spawnCalls).toEqual([]);
    expect(emitted).toContainEqual({
      type: "start_workspace_script_response",
      payload: {
        requestId: "req-1",
        workspaceId: "ws-1",
        scriptName: "app",
        terminalId: null,
        error: "Scripts are blocked for PR #42 from contributor/paseo. Run setup to allow them.",
      },
    });
  });

  test("reports an error when workspace scripts are unavailable", async () => {
    const { service, emitted, spawnCalls } = buildService({ terminalManager: null });
    await service.start(request);
    expect(spawnCalls).toEqual([]);
    expect(emitted).toEqual([
      {
        type: "start_workspace_script_response",
        payload: {
          requestId: "req-1",
          workspaceId: "ws-1",
          scriptName: "app",
          terminalId: null,
          error: "Workspace scripts are not available on this daemon",
        },
      },
    ]);
  });

  test("reports an error when the workspace is not found", async () => {
    const { service, emitted, spawnCalls } = buildService({ workspace: null });
    await service.start(request);
    expect(spawnCalls).toEqual([]);
    expect(emitted).toEqual([
      {
        type: "start_workspace_script_response",
        payload: {
          requestId: "req-1",
          workspaceId: "ws-1",
          scriptName: "app",
          terminalId: null,
          error: "Workspace not found: ws-1",
        },
      },
    ]);
  });

  test("spawns the script with resolved branch metadata and reports success", async () => {
    const { service, emitted, published, spawnCalls } = buildService();
    await service.start(request);

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]).toMatchObject({
      repoRoot: "/tmp/repo",
      workspaceId: "ws-1",
      branchName: "feature/scripts",
      scriptName: "app",
      daemonListenHost: "127.0.0.1",
    });
    await expect
      .poll(() => published)
      .toContainEqual({
        type: "script_status_update",
        payload: { workspaceId: "ws-1", scripts: [] },
      });
    expect(emitted).toContainEqual({
      type: "start_workspace_script_response",
      payload: {
        requestId: "req-1",
        workspaceId: "ws-1",
        scriptName: "app",
        terminalId: "terminal-1",
        error: null,
      },
    });
  });

  test("hands command.run.before the caller that starts the script", async () => {
    const hookCallers: Array<DaemonCaller | undefined> = [];
    const lifecycle: Pick<PluginLifecycle, "before"> = {
      async before(_name, hookRequest, caller) {
        hookCallers.push(caller);
        return hookRequest;
      },
    };
    const caller: DaemonCaller = {
      account: { id: "acct-1", service: false, label: "Phone", permissions: [], metadata: {} },
      origin: { sessionId: "session-1", transport: "direct" },
    };
    const { service, spawnCalls } = buildService({ lifecycle });
    await service.start(request, caller);
    await spawnCalls[0].prepareCommand?.({ command: "/usr/bin/portmake", env: {} });

    expect(hookCallers).toEqual([caller]);
  });

  test("reports the launcher error when spawning fails", async () => {
    const { service, emitted } = buildService({ spawnThrows: "boom" });
    await service.start(request);
    expect(emitted).toEqual([
      {
        type: "start_workspace_script_response",
        payload: {
          requestId: "req-1",
          workspaceId: "ws-1",
          scriptName: "app",
          terminalId: null,
          error: "boom",
        },
      },
    ]);
  });
});

describe("launch concurrency", () => {
  function writeScriptsConfig(scripts: Record<string, { command: string }>): string {
    const dir = mkdtempSync(join(tmpdir(), "workspace-scripts-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "paseo.json"), JSON.stringify({ scripts }));
    return dir;
  }

  function registeringSpawnImpl(
    runtimeStore: WorkspaceScriptRuntimeStore,
    gate: { promise: Promise<void> },
    onEntered: () => void,
  ) {
    return async (spawnOptions: SpawnWorkspaceScriptOptions): Promise<WorktreeScriptResult> => {
      onEntered();
      await gate.promise;
      const terminalId = `terminal-${spawnOptions.scriptName}`;
      runtimeStore.set({
        workspaceId: spawnOptions.workspaceId,
        scriptName: spawnOptions.scriptName,
        type: "script",
        lifecycle: "running",
        terminalId,
        exitCode: null,
        port: null,
      });
      spawnOptions.onLifecycleChanged?.();
      return { scriptName: spawnOptions.scriptName, port: null, terminalId };
    };
  }

  test("rejects a second concurrent launch of the same script and spawns only one process", async () => {
    const dir = writeScriptsConfig({ app: { command: "npm run app" } });
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const gate = deferred();
    const entered = deferred();
    const { service, spawnCalls } = buildService({
      workspace: { workspaceId: "ws-1", cwd: dir } as PersistedWorkspaceRecord,
      scriptRuntimeStore: runtimeStore,
      spawnImpl: registeringSpawnImpl(runtimeStore, gate, () => entered.resolve()),
    });

    const first = service.launch({ workspaceId: "ws-1", scriptName: "app" });
    await entered.promise;

    const second = service.launch({ workspaceId: "ws-1", scriptName: "app" });
    const secondAssertion = expect(second).rejects.toThrow("Script 'app' is already running");
    gate.resolve();

    await expect(first).resolves.toMatchObject({
      scriptName: "app",
      lifecycle: "running",
      terminalId: "terminal-app",
    });
    await secondAssertion;
    expect(spawnCalls).toHaveLength(1);
  });

  test("launches different scripts concurrently", async () => {
    const dir = writeScriptsConfig({
      app: { command: "npm run app" },
      web: { command: "npm run web" },
    });
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const gate = deferred();
    const bothEntered = deferred();
    let enteredCount = 0;
    const { service, spawnCalls } = buildService({
      workspace: { workspaceId: "ws-1", cwd: dir } as PersistedWorkspaceRecord,
      scriptRuntimeStore: runtimeStore,
      spawnImpl: registeringSpawnImpl(runtimeStore, gate, () => {
        enteredCount += 1;
        if (enteredCount === 2) {
          bothEntered.resolve();
        }
      }),
    });

    const appLaunch = service.launch({ workspaceId: "ws-1", scriptName: "app" });
    const webLaunch = service.launch({ workspaceId: "ws-1", scriptName: "web" });
    await bothEntered.promise;
    expect(spawnCalls.map((call) => call.scriptName)).toEqual(["app", "web"]);

    gate.resolve();
    await expect(appLaunch).resolves.toMatchObject({ scriptName: "app", lifecycle: "running" });
    await expect(webLaunch).resolves.toMatchObject({ scriptName: "web", lifecycle: "running" });
    expect(runtimeStore.listForWorkspace("ws-1")).toHaveLength(2);
  });

  test("stop during launch waits for the launch and kills its terminal without orphans", async () => {
    const dir = writeScriptsConfig({ app: { command: "npm run app" } });
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const gate = deferred();
    const entered = deferred();
    const killedTerminalIds: string[] = [];
    const terminalManager = {
      getTerminal: (terminalId: string) => (terminalId === "terminal-app" ? {} : undefined),
      async killTerminalAndWait(terminalId: string) {
        killedTerminalIds.push(terminalId);
        runtimeStore.set({
          workspaceId: "ws-1",
          scriptName: "app",
          type: "script",
          lifecycle: "stopped",
          terminalId,
          exitCode: 143,
          port: null,
        });
      },
    } as unknown as TerminalManager;
    const { service, spawnCalls } = buildService({
      workspace: { workspaceId: "ws-1", cwd: dir } as PersistedWorkspaceRecord,
      scriptRuntimeStore: runtimeStore,
      terminalManager,
      spawnImpl: registeringSpawnImpl(runtimeStore, gate, () => entered.resolve()),
    });

    const launch = service.launch({ workspaceId: "ws-1", scriptName: "app" });
    await entered.promise;

    const stop = service.stop({ workspaceId: "ws-1", scriptName: "app" });
    const stopAssertion = expect(stop).resolves.toMatchObject({
      scriptName: "app",
      lifecycle: "stopped",
      terminalId: "terminal-app",
    });
    await new Promise((resolve) => setImmediate(resolve));
    gate.resolve();

    await expect(launch).resolves.toMatchObject({
      scriptName: "app",
      terminalId: "terminal-app",
    });
    await stopAssertion;
    expect(spawnCalls).toHaveLength(1);
    expect(killedTerminalIds).toEqual(["terminal-app"]);
    expect(runtimeStore.get({ workspaceId: "ws-1", scriptName: "app" })).toMatchObject({
      lifecycle: "stopped",
      terminalId: "terminal-app",
    });
  });
});

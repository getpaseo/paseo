import { renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  TerminalSession,
  WorkspaceLaunchTerminalMetadata,
  WorkspacePortBlockTerminalMetadata,
} from "../terminal/terminal.js";
import {
  createTerminalManager as createRealTerminalManager,
  type TerminalManager,
} from "../terminal/terminal-manager.js";
import {
  createTerminalWorkerPool,
  NoTerminalWorkerAvailableError,
} from "../terminal/terminal-worker-pool.js";
import { withTerminalCreateHook } from "../terminal/terminal-create-hook.js";
import { toDaemonCaller, type DaemonCaller } from "./authorization/index.js";
import { createWorkspaceScriptsService } from "./session/workspace-scripts/workspace-scripts-service.js";
import {
  WorkspaceLaunchManager,
  type WorkspaceLaunchManagerDependencies,
} from "./workspace-launch-manager.js";
import { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import {
  ensureWorkspaceServicePortPlan,
  getAllReservedWorkspaceServicePorts,
  releaseWorkspaceServicePortPlan,
} from "./workspace-service-port-registry.js";
import { WorkspaceRuntimeEnvironmentService } from "./workspace-runtime-environment.js";
import { createPersistedWorkspaceRecord } from "./workspace-registry.js";
import { spawnWorkspaceScript } from "./worktree-bootstrap.js";
import { createTestProjectConfigStore } from "../test-utils/project-config-store.js";
import { createTempDirSync, removeTempDirSync } from "../test-utils/temp-dir.js";

type TestLaunchDependencies = Omit<WorkspaceLaunchManagerDependencies, "projectConfigStore">;

function createLaunchManager(dependencies: TestLaunchDependencies): WorkspaceLaunchManager {
  return new WorkspaceLaunchManager({
    ...dependencies,
    projectConfigStore: createTestProjectConfigStore(),
  });
}

describe("WorkspaceLaunchManager", () => {
  const tempDirs: string[] = [];

  function createWorkspaceDirectory(prefix: string): string {
    const directory = createTempDirSync(prefix, { cleanup: "manual" });
    tempDirs.push(directory);
    return directory;
  }

  afterEach(() => {
    for (const directory of tempDirs.splice(0)) {
      removeTempDirSync(directory);
    }
  });

  it.each(["dev", ""])(
    "switches active launch %j while retaining its shared workspace environment",
    async (initialName) => {
      const directory = createWorkspaceDirectory("paseo-workspace-launch-");
      const port = await getFreePort();
      writeFileSync(
        join(directory, "paseo.json"),
        JSON.stringify({
          worktree: { servicePorts: { range: `${port}-${port}`, blockSize: 1 } },
          launches: {
            [initialName]: { command: "./bin/dev" },
            full: { command: "./bin/dev --full" },
          },
        }),
      );

      const terminalManager = createTerminalManager();
      const runtimeEnvironment = new WorkspaceRuntimeEnvironmentService();
      const hookCallers: DaemonCaller[] = [];
      const initialCaller: DaemonCaller = {
        account: { id: "alice", label: "Alice", service: false, permissions: [], metadata: {} },
        origin: { sessionId: "session-a", transport: "local_ipc" },
      };
      const switchCaller: DaemonCaller = {
        account: { id: "bob", label: "Bob", service: false, permissions: [], metadata: {} },
        origin: { sessionId: "session-b", transport: "local_ipc" },
      };
      const manager = createLaunchManager({
        terminalManager: withTerminalCreateHook(
          {
            ...terminalManager.manager,
            adoptTerminals: async () => 0,
            closeTerminals: async () => {},
            detach: async () => {},
          },
          {
            async before(name, request, caller) {
              if (name === "terminal.create.before") hookCallers.push(toDaemonCaller(caller));
              return request;
            },
          },
        ),

        workspaceRuntimeEnvironment: runtimeEnvironment,
        assertAutomationAllowed: async () => {},

        emitWorkspaceUpdates: async () => {},
        logger: pino({ level: "silent" }),
      });
      const context = {
        workspaceId: "workspace-launch-test",
        workspaceDirectory: directory,
        projectSlug: "example-project",
        branchName: "feature/launch",
      };

      const dev = await manager.start(context, initialName, { caller: initialCaller });
      expect(hookCallers).toEqual([initialCaller]);
      expect(dev).toMatchObject({
        launchName: initialName,
        lifecycle: "running",
        active: true,
        portBase: port,
        portEnd: port,
        portCount: 1,
      });
      expect(terminalManager.created[0]?.env).toMatchObject({
        PASEO_PORT_BASE: String(port),
        PASEO_PORT_END: String(port),
        PASEO_PORT_COUNT: "1",
        PASEO_LAUNCH_NAME: initialName,
        COMPOSE_PROJECT_NAME: dev.composeProjectName,
        PASEO_COMPOSE_PROJECT_NAME: dev.composeProjectName,
      });
      expect(await manager.start(context, initialName)).toEqual(dev);
      expect(terminalManager.created).toHaveLength(1);

      terminalManager.failNextCreate();
      await expect(manager.start(context, "full", { caller: switchCaller })).rejects.toThrow(
        "Failed to create terminal",
      );
      expect(hookCallers).toEqual([initialCaller, switchCaller, switchCaller]);
      expect(terminalManager.killed).toEqual([dev.terminalId, expect.any(String)]);
      expect(await manager.buildSnapshot(context)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ launchName: initialName, lifecycle: "running", active: true }),
          expect.objectContaining({ launchName: "full", lifecycle: "stopped", active: false }),
        ]),
      );
      const restoredDev = (await manager.buildSnapshot(context)).find(
        (launch) => launch.launchName === initialName,
      );
      expect(restoredDev?.terminalId).not.toBe(dev.terminalId);

      const full = await manager.start(context, "full");
      expect(terminalManager.killed).toEqual([
        dev.terminalId,
        expect.any(String),
        // Rollback replaced the stopped dev session and dismissed its retained output.
        dev.terminalId,
        restoredDev?.terminalId,
      ]);
      expect(terminalManager.manager.getTerminal(restoredDev!.terminalId!)).toBeDefined();
      expect(full).toMatchObject({
        launchName: "full",
        lifecycle: "running",
        active: true,
        portBase: port,
        composeProjectName: dev.composeProjectName,
      });
      expect(await manager.buildSnapshot(context)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ launchName: initialName, lifecycle: "stopped", active: false }),
          expect.objectContaining({ launchName: "full", lifecycle: "running", active: true }),
        ]),
      );

      await Promise.all([manager.start(context, initialName), manager.start(context, "full")]);
      const activeLaunches = (await manager.buildSnapshot(context)).filter(
        (launch) => launch.active,
      );
      expect(activeLaunches).toEqual([
        expect.objectContaining({ launchName: "full", lifecycle: "running" }),
      ]);
      const currentTerminalId = activeLaunches[0]!.terminalId!;
      expect(currentTerminalId).not.toBe(full.terminalId);
      const currentTerminal = terminalManager.manager.getTerminal(currentTerminalId);
      expect(currentTerminal).toMatchObject({ id: currentTerminalId });

      await manager.stop(context, "full");
      expect(terminalManager.manager.getTerminal(currentTerminalId)).toBe(currentTerminal);
      expect(currentTerminal?.getExitInfo()).toEqual({ exitCode: 0 });
      expect(await manager.buildSnapshot(context)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            launchName: "full",
            lifecycle: "stopped",
            active: false,
            terminalId: currentTerminalId,
          }),
        ]),
      );
      await manager.disposeWorkspace(context.workspaceId);
    },
  );

  it("cleans an unacknowledged creation before rollback and a later retry", async () => {
    const directory = createWorkspaceDirectory("paseo-launch-lost-reply-");
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: "43000-43003", blockSize: 4 } },
        launches: { dev: { command: "./bin/dev" }, full: { command: "./bin/full" } },
      }),
    );
    let loseReply = false;
    const terminals = createTerminalManager({
      afterCreate: async () => {
        if (loseReply) {
          loseReply = false;
          throw new Error("Creation reply lost");
        }
      },
    });
    const environment = new WorkspaceRuntimeEnvironmentService({
      random: () => 0,
      checkPortAvailable: async () => true,
    });
    const manager = createLaunchManager({
      terminalManager: terminals.manager,

      workspaceRuntimeEnvironment: environment,
      assertAutomationAllowed: async () => {},

      logger: pino({ level: "silent" }),
    });
    const context = {
      workspaceId: "lost-creation-reply",
      workspaceDirectory: directory,
      projectSlug: "app",
      branchName: null,
    };
    try {
      const dev = await manager.start(context, "dev");
      loseReply = true;
      await expect(manager.start(context, "full")).rejects.toThrow("Creation reply lost");
      expect(terminals.created.map((terminal) => terminal.name)).toEqual([
        "launch:dev",
        "launch:full",
        "launch:dev",
      ]);
      expect(terminals.killed).toEqual([dev.terminalId, terminals.created[1]?.id]);
      const afterRollback = await terminals.manager.getTerminals(directory);
      expect(
        afterRollback
          .filter((terminal) => terminal.getExitInfo() === null)
          .map((terminal) => terminal.workspaceLaunch?.launchName),
      ).toEqual(["dev"]);
      await manager.start(context, "full");
      const afterRetry = await terminals.manager.getTerminals(directory);
      expect(
        afterRetry
          .filter((terminal) => terminal.getExitInfo() === null)
          .map((terminal) => terminal.workspaceLaunch?.launchName),
      ).toEqual(["full"]);
    } finally {
      await manager.disposeWorkspace(context.workspaceId);
    }
  });

  it("blocks retry and disposal until an ambiguous creation is confirmed closed", async () => {
    const directory = createWorkspaceDirectory("paseo-launch-pending-cleanup-");
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: "43000-43003", blockSize: 4 } },
        launches: { dev: { command: "./bin/dev" } },
      }),
    );
    let loseReply = true;
    let allowClose = false;
    const terminals = createTerminalManager({
      afterCreate: async () => {
        if (loseReply) {
          loseReply = false;
          throw new Error("Creation reply lost");
        }
      },
      beforeKill: async () => {
        if (!allowClose) throw new Error("IPC unavailable");
      },
    });
    const environment = new WorkspaceRuntimeEnvironmentService({
      random: () => 0,
      checkPortAvailable: async () => true,
    });
    const manager = createLaunchManager({
      terminalManager: terminals.manager,

      workspaceRuntimeEnvironment: environment,
      assertAutomationAllowed: async () => {},

      logger: pino({ level: "silent" }),
    });
    const context = {
      workspaceId: "pending-creation-cleanup",
      workspaceDirectory: directory,
      projectSlug: "app",
      branchName: null,
    };
    try {
      await expect(manager.start(context, "dev")).rejects.toThrow("Cannot confirm launch cleanup");
      await expect(manager.start(context, "dev")).rejects.toThrow("Cannot confirm launch cleanup");
      expect(terminals.created).toHaveLength(1);
      await expect(manager.disposeWorkspace(context.workspaceId)).rejects.toThrow(
        "Cannot confirm launch cleanup",
      );
      expect(environment.get(context.workspaceId)).toMatchObject({ portBase: 43000 });
      await expect(
        environment.ensure({
          workspaceId: "waiting-for-creation-cleanup",
          cwd: directory,
          branchName: null,
          allocation: { range: "43000-43003", blockSize: 4 },
        }),
      ).rejects.toThrow("No available workspace port block");
      allowClose = true;
      await manager.start(context, "dev");
      expect(terminals.created).toHaveLength(2);
      const surviving = await terminals.manager.getTerminals(directory);
      expect(surviving.map((terminal) => terminal.id)).toEqual([terminals.created[1]?.id]);
    } finally {
      allowClose = true;
      await manager.disposeWorkspace(context.workspaceId);
    }
  });

  it("honors the port hook before allocating a workspace block for a launch", async () => {
    const directory = createWorkspaceDirectory("paseo-launch-port-hook-");
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({ launches: { dev: { command: "./bin/dev" } } }),
    );
    const environment = new WorkspaceRuntimeEnvironmentService();
    const manager = createLaunchManager({
      terminalManager: createTerminalManager().manager,
      workspaceRuntimeEnvironment: environment,
      getGlobalServicePorts: async () => ({ portScript: "allocate-ports", blockSize: 4 }),
      assertAutomationAllowed: async () => {},
      logger: pino({ level: "silent" }),
    });
    const context = {
      workspaceId: "launch-hook",
      workspaceDirectory: directory,
      projectSlug: "app",
      branchName: null,
    };
    const seen: string[] = [];
    await expect(
      manager.start(context, "dev", {
        prepareCommand: async ({ env }) => {
          seen.push(env.PASEO_SCRIPTNAME);
          throw new Error("port policy refused");
        },
      }),
    ).rejects.toThrow("port policy refused");
    expect(seen).toEqual(["@workspace"]);
    expect(environment.get(context.workspaceId)).toBeNull();
  });

  it("reads current global policy for new leases while preserving existing workspace blocks", async () => {
    const directory = createWorkspaceDirectory("paseo-launch-live-policy-");
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({ launches: { dev: { command: "./bin/dev" } } }),
    );
    let policy = { range: "42000-42003", blockSize: 4 };
    let reads = 0;
    const terminalManager = createTerminalManager();
    const manager = createLaunchManager({
      terminalManager: terminalManager.manager,

      workspaceRuntimeEnvironment: new WorkspaceRuntimeEnvironmentService({
        random: () => 0,
        checkPortAvailable: async () => true,
      }),
      getGlobalServicePorts: async () => {
        reads++;
        return policy;
      },
      assertAutomationAllowed: async () => {},

      endpointProbe: { probeTcp: async () => false, probeHttp: async () => false },
      logger: pino({ level: "silent" }),
    });
    const original = {
      workspaceId: "policy-original",
      workspaceDirectory: directory,
      projectSlug: "app",
      branchName: null,
    };
    const sibling = { ...original, workspaceId: "policy-sibling" };
    try {
      await expect(manager.start(original, "dev")).resolves.toMatchObject({
        portBase: 42000,
        portCount: 4,
      });
      policy = { range: "43000-43007", blockSize: 8 };
      await expect(manager.start(sibling, "dev")).resolves.toMatchObject({
        portBase: 43000,
        portCount: 8,
      });
      await manager.stop(original, "dev");
      await expect(manager.start(original, "dev")).resolves.toMatchObject({
        portBase: 42000,
        portCount: 4,
      });
      expect(reads).toBe(2);
    } finally {
      await manager.disposeWorkspace(original.workspaceId);
      await manager.disposeWorkspace(sibling.workspaceId);
    }
  });

  it("recovers a surviving launch terminal and its port block after daemon restart", async () => {
    const directory = createWorkspaceDirectory("paseo-workspace-launch-recovery-");
    const port = await getFreePort();
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: `${port}-${port}`, blockSize: 1 } },
        launches: { dev: { command: "./bin/dev" } },
      }),
    );
    const terminalManager = createTerminalManager();
    const context = {
      workspaceId: "workspace-launch-recovery",
      workspaceDirectory: directory,
      projectSlug: "example-project",
      branchName: "feature/recovery",
    };
    const dependencies = {
      terminalManager: terminalManager.manager,

      assertAutomationAllowed: async () => {},

      emitWorkspaceUpdates: async () => {},
      endpointProbe: {
        probeTcp: async () => false,
        probeHttp: async () => false,
      },
      logger: pino({ level: "silent" }),
    };
    const original = createLaunchManager({
      ...dependencies,
      workspaceRuntimeEnvironment: new WorkspaceRuntimeEnvironmentService(),
    });
    const recovered = createLaunchManager({
      ...dependencies,
      workspaceRuntimeEnvironment: new WorkspaceRuntimeEnvironmentService(),
    });

    try {
      const started = await original.start(context, "dev");
      expect(terminalManager.created[0]?.name).toBe("launch:dev");
      writeFileSync(
        join(directory, "paseo.json"),
        JSON.stringify({
          launches: {
            dev: { command: "./bin/edited-dev" },
            full: { command: "./bin/full" },
          },
        }),
      );
      await recovered.initialize([context]);

      expect(await recovered.buildSnapshot(context)).toEqual([
        expect.objectContaining({
          launchName: "dev",
          lifecycle: "running",
          active: true,
          terminalId: started.terminalId,
          portBase: port,
          portEnd: port,
          portCount: 1,
          composeProjectName: started.composeProjectName,
        }),
        expect.objectContaining({ launchName: "full", lifecycle: "stopped", active: false }),
      ]);
      await expect(recovered.start(context, "dev")).resolves.toMatchObject({
        terminalId: started.terminalId,
      });
      expect(terminalManager.created).toHaveLength(1);

      terminalManager.failNextCreate();
      await expect(recovered.start(context, "full")).rejects.toThrow("Failed to create terminal");
      const restored = (await recovered.buildSnapshot(context)).find((launch) => launch.active)!;
      expect(terminalManager.manager.getTerminal(restored.terminalId!)?.workspaceLaunch).toEqual({
        launchName: "dev",
        command: "./bin/dev",
        portBase: port,
        portCount: 1,
      });
      await recovered.stop(context, "dev");
    } finally {
      await recovered.disposeWorkspace(context.workspaceId);
      await original.disposeWorkspace(context.workspaceId);
    }
  });

  it.each(["script", "service"])(
    "restores a surviving %s block without inventing a launch",
    async (name) => {
      const directory = createWorkspaceDirectory("paseo-script-block-recovery-");
      const terminalManager = createTerminalManager();
      await terminalManager.manager.createTerminal({
        cwd: directory,
        workspaceId: "surviving-script",
        name,
        workspacePortBlock: { portBase: 42000, portCount: 4 },
      });
      const environment = new WorkspaceRuntimeEnvironmentService({
        random: () => 0,
        checkPortAvailable: async () => true,
      });
      const context = {
        workspaceId: "surviving-script",
        workspaceDirectory: directory,
        projectSlug: "app",
        branchName: null,
      };
      const manager = createLaunchManager({
        terminalManager: terminalManager.manager,

        workspaceRuntimeEnvironment: environment,
        assertAutomationAllowed: async () => {},

        logger: pino({ level: "silent" }),
      });
      await manager.initialize([context]);
      expect(environment.get(context.workspaceId)).toMatchObject({ portBase: 42000, portCount: 4 });
      expect(await manager.buildSnapshot(context)).toEqual([]);
      await expect(
        environment.ensure({
          workspaceId: context.workspaceId,
          cwd: directory,
          branchName: null,
          allocation: { range: "43000-43003", blockSize: 4 },
        }),
      ).resolves.toMatchObject({ portBase: 42000, portCount: 4 });
      await expect(
        environment.ensure({
          workspaceId: "sibling",
          cwd: directory,
          branchName: null,
          allocation: { range: "42001-42007", blockSize: 4 },
        }),
      ).resolves.toMatchObject({ portBase: 42004, portCount: 4 });
    },
  );

  it.each(["visible", "closing"] as const)(
    "restores a %s dynamic service lease before a launch can allocate",
    async (state) => {
      const directory = createWorkspaceDirectory("paseo-service-port-recovery-");
      writeFileSync(
        join(directory, "paseo.json"),
        JSON.stringify({
          worktree: { servicePorts: { range: "43000-43100", blockSize: 100 } },
          launches: { dev: { command: "./bin/dev" } },
        }),
      );
      const terminals = createTerminalManager();
      const ownerId = "surviving-dynamic-service";
      const service = await terminals.manager.createTerminal({
        cwd: directory,
        workspaceId: ownerId,
        workspaceScriptName: "api",
        workspaceServicePort: 43000,
      });
      if (state === "closing") terminals.manager.killTerminal(service.id);
      const environment = new WorkspaceRuntimeEnvironmentService({
        random: () => 0,
        checkPortAvailable: async () => true,
      });
      const manager = createLaunchManager({
        terminalManager: terminals.manager,
        workspaceRuntimeEnvironment: environment,
        assertAutomationAllowed: async () => {},
        endpointProbe: { probeTcp: async () => false, probeHttp: async () => false },
        logger: pino({ level: "silent" }),
      });
      const context = {
        workspaceId: "launch-after-service-recovery",
        workspaceDirectory: directory,
        projectSlug: "project",
        branchName: null,
      };
      try {
        await manager.initialize([context]);
        expect(getAllReservedWorkspaceServicePorts()).toEqual(new Set([43000]));
        expect(environment.get(ownerId)).toBeNull();
        await expect(manager.start(context, "dev")).resolves.toMatchObject({
          portBase: 43001,
          portEnd: 43100,
        });
        await manager.disposeWorkspace(ownerId);
        expect(terminals.killed).toContain(service.id);
        expect(getAllReservedWorkspaceServicePorts()).toEqual(new Set());
      } finally {
        await manager.disposeWorkspace(context.workspaceId);
        await manager.disposeWorkspace(ownerId);
      }
    },
  );

  it("restores a surviving service without a project as the running owner until its terminal stops", async () => {
    const directory = createWorkspaceDirectory("paseo-service-owner-recovery-");
    const workspaceId = "recovered-service-owner";
    const scriptName = "api";
    const key = { workspaceId, scriptName };
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({ scripts: { api: { type: "service", command: "echo service" } } }),
    );
    const workspace = createPersistedWorkspaceRecord({
      workspaceId,
      projectId: null,
      cwd: directory,
      kind: "directory",
      displayName: "Project",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const terminals = createTerminalManager();
    const terminal = await terminals.manager.createTerminal({
      workspaceId,
      cwd: directory,
      name: "Renamed terminal",
      workspaceScriptName: scriptName,
      workspaceServicePort: 43000,
    });
    const logger = pino({ level: "silent" });
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const closeScriptTunnel = vi.fn(async () => {});
    const emitScriptStatus = vi.fn(async () => {});
    const manager = createLaunchManager({
      terminalManager: terminals.manager,
      workspaceRuntimeEnvironment: new WorkspaceRuntimeEnvironmentService(),
      scriptRuntimeStore: runtimeStore,
      closeScriptTunnel,
      emitScriptStatus,
      assertAutomationAllowed: async () => {},
      logger,
    });
    const getProject = vi.fn(async () => null);
    const scripts = createWorkspaceScriptsService({
      projectConfigStore: createTestProjectConfigStore(),
      terminalManager: terminals.manager,
      scriptRuntimeStore: runtimeStore,
      workspaceRegistry: { get: async () => workspace },
      projectRegistry: { get: getProject },
      workspaceRuntimeStore: { get: () => null },
      getDaemonTcpHost: null,
      resolveScriptHealth: null,
      getGlobalServicePorts: async () => undefined,
      assertAutomationAllowed: async () => {},
      spawnWorkspaceScript,
      logger,
      emit() {},
      publishStatusUpdate() {},
    });
    try {
      await manager.initialize([
        { workspaceId, workspaceDirectory: directory, projectSlug: "project", branchName: null },
      ]);
      await expect(scripts.launch(key)).rejects.toThrow("Script 'api' is already running");
      expect(terminals.created.map(({ id }) => id)).toEqual([terminal.id]);
      await expect(scripts.list(workspaceId)).resolves.toEqual([
        expect.objectContaining({
          scriptName,
          type: "service",
          lifecycle: "running",
          terminalId: terminal.id,
          port: 43000,
        }),
      ]);
      await expect(scripts.stop(key)).resolves.toMatchObject({
        lifecycle: "stopped",
        terminalId: terminal.id,
        exitCode: 0,
        port: null,
      });
      expect(terminals.killed).toEqual([terminal.id]);
      expect(runtimeStore.listRunningServices()).toEqual([]);
      expect(closeScriptTunnel).toHaveBeenCalledExactlyOnceWith(workspaceId, scriptName);
      expect(emitScriptStatus).toHaveBeenCalledExactlyOnceWith(workspaceId);
      expect(getProject).not.toHaveBeenCalled();
    } finally {
      await manager.disposeWorkspace(workspaceId);
      manager.detach();
    }
  });

  it("does not restore a captured script block after workspace disposal", async () => {
    const directory = createWorkspaceDirectory("paseo-recovery-disposal-");
    const captured = createDeferred();
    const resumeDiscovery = createDeferred();
    let firstRead = true;
    const terminalManager = createTerminalManager({
      afterList: async () => {
        if (!firstRead) return;
        firstRead = false;
        captured.resolve();
        await resumeDiscovery.promise;
      },
    });
    const workspaceId = "disposed-during-recovery";
    const owner = await terminalManager.manager.createTerminal({
      cwd: directory,
      workspaceId,
      workspacePortBlock: { portBase: 42000, portCount: 4 },
    });
    const environment = new WorkspaceRuntimeEnvironmentService({
      checkPortAvailable: async () => true,
      random: () => 0,
    });
    const manager = createLaunchManager({
      terminalManager: terminalManager.manager,

      workspaceRuntimeEnvironment: environment,
      assertAutomationAllowed: async () => {},

      logger: pino({ level: "silent" }),
    });
    const recovery = manager.initialize([]);
    await captured.promise;
    try {
      await manager.disposeWorkspace(workspaceId);
      expect(terminalManager.manager.getTerminal(owner.id)).toBeUndefined();
      resumeDiscovery.resolve();
      await recovery;
      expect(environment.get(workspaceId)).toBeNull();
      await expect(
        environment.ensure({
          workspaceId: "replacement-workspace",
          cwd: directory,
          branchName: null,
          allocation: { range: "42000-42003", blockSize: 4 },
        }),
      ).resolves.toMatchObject({ portBase: 42000, portCount: 4 });
    } finally {
      resumeDiscovery.resolve();
      await Promise.allSettled([recovery]);
      await manager.disposeWorkspace(workspaceId);
      environment.release("replacement-workspace");
    }
  });

  it("serializes launch adoption with disposal without restoring stale output", async () => {
    const directory = createWorkspaceDirectory("paseo-adoption-disposal-");
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({ launches: { dev: { command: "./bin/dev" } } }),
    );
    const terminalManager = createTerminalManager();
    const workspaceId = "disposed-during-adoption";
    const owner = await terminalManager.manager.createTerminal({
      cwd: directory,
      workspaceId,
      workspaceLaunch: {
        launchName: "dev",
        command: "./bin/dev",
        portBase: 42000,
        portCount: 4,
      },
    });
    const environment = new WorkspaceRuntimeEnvironmentService();
    const adoptionStarted = createDeferred();
    const resumeAdoption = createDeferred();
    const controlledEnvironment: WorkspaceLaunchManagerDependencies["workspaceRuntimeEnvironment"] =
      {
        get: (id) => environment.get(id),
        ensure: (input) => environment.ensure(input),
        release: (id) => environment.release(id),
        async adopt(input) {
          adoptionStarted.resolve();
          await resumeAdoption.promise;
          return await environment.adopt(input);
        },
      };
    const manager = createLaunchManager({
      terminalManager: terminalManager.manager,

      workspaceRuntimeEnvironment: controlledEnvironment,
      assertAutomationAllowed: async () => {},

      logger: pino({ level: "silent" }),
    });
    const context = {
      workspaceId,
      workspaceDirectory: directory,
      projectSlug: "app",
      branchName: null,
    };
    const recovery = manager.initialize([context]);
    await adoptionStarted.promise;
    const disposal = manager.disposeWorkspace(workspaceId);
    try {
      await flushAsyncWork();
      expect(terminalManager.killed).toEqual([]);
      resumeAdoption.resolve();
      await Promise.all([recovery, disposal]);
      expect(terminalManager.manager.getTerminal(owner.id)).toBeUndefined();
      expect(environment.get(workspaceId)).toBeNull();
      expect(await manager.buildSnapshot(context)).toEqual([
        expect.objectContaining({ launchName: "dev", lifecycle: "stopped", terminalId: null }),
      ]);
    } finally {
      resumeAdoption.resolve();
      await Promise.allSettled([recovery, disposal]);
      await manager.disposeWorkspace(workspaceId);
    }
  });

  it.each(["deleted", "moved"])(
    "closes all block owners before reusing a %s worktree's ports and restarting",
    async (removal) => {
      const directory = createWorkspaceDirectory("paseo-block-owner-cleanup-");
      const terminalManager = createTerminalManager();
      const workspaceId = "removed-block-workspace";
      const sourceBlock = { portBase: 42_000, portCount: 4 };
      const owners = await Promise.all(
        ["script", "service"].map((name) =>
          terminalManager.manager.createTerminal({
            cwd: directory,
            workspaceId,
            name,
            workspacePortBlock: sourceBlock,
          }),
        ),
      );
      const plainShell = await terminalManager.manager.createTerminal({
        cwd: directory,
        workspaceId,
        name: "unrelated-shell",
      });
      const sibling = await terminalManager.manager.createTerminal({
        cwd: directory,
        workspaceId: "sibling-block-workspace",
        workspacePortBlock: { portBase: 42_004, portCount: 4 },
      });
      const environment = new WorkspaceRuntimeEnvironmentService({
        random: () => 0,
        checkPortAvailable: async () => true,
      });
      const dependencies = {
        terminalManager: terminalManager.manager,

        assertAutomationAllowed: async () => {},

        logger: pino({ level: "silent" }),
      };
      const manager = createLaunchManager({
        ...dependencies,
        workspaceRuntimeEnvironment: environment,
      });
      await manager.initialize([]);
      if (removal === "deleted") {
        removeTempDirSync(directory);
      } else {
        const movedDirectory = `${directory}-moved`;
        renameSync(directory, movedDirectory);
        tempDirs.push(movedDirectory);
      }

      await manager.disposeWorkspace(workspaceId);
      expect(terminalManager.killed.sort()).toEqual(owners.map((terminal) => terminal.id).sort());
      expect(owners.map((terminal) => terminalManager.manager.getTerminal(terminal.id))).toEqual([
        undefined,
        undefined,
      ]);
      expect(terminalManager.manager.getTerminal(plainShell.id)).toBe(plainShell);
      expect(terminalManager.manager.getTerminal(sibling.id)).toBe(sibling);
      expect(environment.get(workspaceId)).toBeNull();
      const replacement = await environment.ensure({
        workspaceId: "replacement-block-workspace",
        cwd: process.cwd(),
        branchName: null,
        allocation: { range: "42000-42003", blockSize: 4 },
      });
      await terminalManager.manager.createTerminal({
        cwd: process.cwd(),
        workspaceId: "replacement-block-workspace",
        workspacePortBlock: { portBase: replacement.portBase, portCount: replacement.portCount },
      });

      const restartedEnvironment = new WorkspaceRuntimeEnvironmentService();
      const restarted = createLaunchManager({
        ...dependencies,
        workspaceRuntimeEnvironment: restartedEnvironment,
      });
      await expect(restarted.initialize([])).resolves.toBeUndefined();
      expect(restartedEnvironment.get(workspaceId)).toBeNull();
      expect(restartedEnvironment.get("replacement-block-workspace")).toMatchObject(sourceBlock);
      expect(restartedEnvironment.get(sibling.workspaceId)).toMatchObject({
        portBase: 42_004,
        portCount: 4,
      });
    },
  );

  it("waits for a closing launch before starting a replacement on its block", async () => {
    const directory = createWorkspaceDirectory("launch-switch-closing-");
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({
        launches: { dev: { command: "./bin/dev" }, full: { command: "./bin/full" } },
        worktree: { servicePorts: { range: "43000-43003", blockSize: 4 } },
      }),
    );
    const closeStarted = createDeferred();
    const finishClose = createDeferred();
    const terminals = createTerminalManager({
      beforeKill: async () => {
        closeStarted.resolve();
        await finishClose.promise;
      },
    });
    const environment = new WorkspaceRuntimeEnvironmentService({
      random: () => 0,
      checkPortAvailable: async () => true,
    });
    const manager = createLaunchManager({
      terminalManager: terminals.manager,

      workspaceRuntimeEnvironment: environment,
      assertAutomationAllowed: async () => {},

      logger: pino({ level: "silent" }),
    });
    const context = {
      workspaceId: "closing-launch-switch",
      workspaceDirectory: directory,
      projectSlug: "app",
      branchName: null,
    };
    const launch = await manager.start(context, "dev");
    if (!launch.terminalId) throw new Error("Expected launch terminal");
    terminals.manager.killTerminal(launch.terminalId);
    const replacement = manager.start(context, "full");
    try {
      await closeStarted.promise;
      expect(terminals.created).toHaveLength(1);
      expect(terminals.manager.getClosingTerminals?.()).toHaveLength(1);
      expect(environment.get(context.workspaceId)?.portBase).toBe(43000);
    } finally {
      finishClose.resolve();
    }
    try {
      await expect(replacement).resolves.toMatchObject({
        launchName: "full",
        lifecycle: "running",
        portBase: 43000,
      });
      expect(terminals.created).toHaveLength(2);
    } finally {
      await manager.disposeWorkspace(context.workspaceId);
    }
  });

  it("waits for a hidden closing script before releasing its workspace block", async () => {
    const closeStarted = createDeferred();
    const finishClose = createDeferred();
    const terminals = createTerminalManager({
      beforeKill: async () => {
        closeStarted.resolve();
        await finishClose.promise;
      },
    });
    const owner = await terminals.manager.createTerminal({
      cwd: process.cwd(),
      workspaceId: "hidden-block-owner",
      workspacePortBlock: { portBase: 42000, portCount: 4 },
      workspaceScriptName: "dev",
    });
    const environment = new WorkspaceRuntimeEnvironmentService({
      random: () => 0,
      checkPortAvailable: async () => true,
    });
    const manager = createLaunchManager({
      terminalManager: terminals.manager,

      workspaceRuntimeEnvironment: environment,
      assertAutomationAllowed: async () => {},

      logger: pino({ level: "silent" }),
    });
    await manager.initialize([]);
    terminals.manager.killTerminal(owner.id);
    expect(terminals.manager.listDirectories()).toEqual([]);
    expect(terminals.manager.getTerminal(owner.id)).toBeUndefined();
    const disposal = manager.disposeWorkspace(owner.workspaceId);
    try {
      await closeStarted.promise;
      expect(environment.get(owner.workspaceId)).toMatchObject({ portBase: 42000, portCount: 4 });
      await expect(
        environment.ensure({
          workspaceId: "waiting-for-hidden-owner",
          cwd: process.cwd(),
          branchName: null,
          allocation: { range: "42000-42003", blockSize: 4 },
        }),
      ).rejects.toThrow("No available workspace port block");
    } finally {
      finishClose.resolve();
      await disposal;
    }
    expect(environment.get(owner.workspaceId)).toBeNull();
    expect(terminals.manager.getClosingTerminals?.()).toEqual([]);
  });

  it("retains the block until every owning terminal closes, including after a failed close", async () => {
    const closeStarted = createDeferred();
    const finishClose = createDeferred();
    let failClose = true;
    const terminalManager = createTerminalManager({
      beforeKill: async () => {
        if (failClose) {
          closeStarted.resolve();
          await finishClose.promise;
          throw new Error("Terminal close failed");
        }
      },
    });
    const owner = await terminalManager.manager.createTerminal({
      cwd: process.cwd(),
      workspaceId: "closing-block-workspace",
      workspacePortBlock: { portBase: 42_000, portCount: 4 },
    });
    const environment = new WorkspaceRuntimeEnvironmentService({
      random: () => 0,
      checkPortAvailable: async () => true,
    });
    const manager = createLaunchManager({
      terminalManager: terminalManager.manager,

      workspaceRuntimeEnvironment: environment,
      assertAutomationAllowed: async () => {},

      logger: pino({ level: "silent" }),
    });
    await manager.initialize([]);
    const disposal = manager.disposeWorkspace(owner.workspaceId);
    const failedDisposal = expect(disposal).rejects.toThrow("Terminal close failed");
    try {
      await closeStarted.promise;
      expect(environment.get(owner.workspaceId)).toMatchObject({ portBase: 42_000, portCount: 4 });
      expect(terminalManager.manager.getTerminal(owner.id)).toBe(owner);
      await expect(
        environment.ensure({
          workspaceId: "waiting-for-block",
          cwd: process.cwd(),
          branchName: null,
          allocation: { range: "42000-42003", blockSize: 4 },
        }),
      ).rejects.toThrow("No available workspace port block");
    } finally {
      finishClose.resolve();
    }
    await failedDisposal;
    expect(environment.get(owner.workspaceId)).toMatchObject({ portBase: 42_000, portCount: 4 });
    expect(terminalManager.manager.getTerminal(owner.id)).toBe(owner);

    failClose = false;
    await manager.disposeWorkspace(owner.workspaceId);
    expect(terminalManager.manager.getTerminal(owner.id)).toBeUndefined();
    expect(environment.get(owner.workspaceId)).toBeNull();
    await expect(
      environment.ensure({
        workspaceId: "waiting-for-block",
        cwd: process.cwd(),
        branchName: null,
        allocation: { range: "42000-42003", blockSize: 4 },
      }),
    ).resolves.toMatchObject({ portBase: 42_000, portCount: 4 });
  });

  it.each(["active", "archived", "archive close fails"] as const)(
    "reconciles blocks before another workspace starts (%s)",
    async (owner) => {
      const directory = createWorkspaceDirectory("paseo-launch-startup-reservations-");
      writeFileSync(
        join(directory, "paseo.json"),
        JSON.stringify({
          worktree: { servicePorts: { range: "42004-42019", blockSize: 8 } },
          launches: { dev: { command: "./bin/dev" } },
        }),
      );
      const terminalManager = createTerminalManager({
        beforeKill: async () => {
          if (owner === "archive close fails" && failClose) throw new Error("worker unavailable");
        },
      });
      let failClose = true;
      const firstContext = {
        workspaceId: "startup-launch-a",
        workspaceDirectory: directory,
        projectSlug: "app",
        branchName: "a",
      };
      const secondContext = { ...firstContext, workspaceId: "startup-launch-b", branchName: "b" };
      const survivingTerminal = await terminalManager.manager.createTerminal({
        cwd: directory,
        workspaceId: firstContext.workspaceId,
        name: "launch:dev",
        retainOnExit: true,
        workspaceLaunch: { launchName: "dev", command: "./bin/dev", portBase: 42000, portCount: 8 },
      });
      const environment = new WorkspaceRuntimeEnvironmentService({
        random: () => 0,
        checkPortAvailable: async () => true,
      });
      const manager = createLaunchManager({
        terminalManager: terminalManager.manager,

        workspaceRuntimeEnvironment: environment,
        assertAutomationAllowed: async () => {},

        endpointProbe: { probeTcp: async () => false, probeHttp: async () => false },
        logger: pino({ level: "silent" }),
      });
      try {
        await manager.initialize(
          owner === "active" ? [firstContext, secondContext] : [secondContext],
          new Set(owner === "active" ? [] : [firstContext.workspaceId]),
        );
        const second = await manager.start(secondContext, "dev");
        if (owner === "archived") {
          expect(terminalManager.manager.getTerminal(survivingTerminal.id)).toBeUndefined();
          expect(environment.get(firstContext.workspaceId)).toBeNull();
          expect(second).toMatchObject({ portBase: 42004, portEnd: 42011 });
          return;
        }
        expect(second).toMatchObject({ portBase: 42008, portEnd: 42015 });
        if (owner === "archive close fails") {
          expect(terminalManager.manager.getTerminal(survivingTerminal.id)).toBe(survivingTerminal);
          expect(environment.get(firstContext.workspaceId)).toMatchObject({ portBase: 42000 });
          return;
        }
        expect(await manager.buildSnapshot(firstContext)).toEqual([
          expect.objectContaining({
            active: true,
            terminalId: survivingTerminal.id,
            portBase: 42000,
            portEnd: 42007,
          }),
        ]);
        await expect(
          ensureWorkspaceServicePortPlan({
            workspaceId: "startup-service",
            services: [{ scriptName: "api", port: 42004 }],
            getReservedPorts: () => environment.getReservedPorts(),
            allocatePort: async () => {
              throw new Error("No dynamic allocation expected");
            },
          }),
        ).rejects.toThrow("reserved by a workspace runtime block");
      } finally {
        failClose = false;
        await manager.disposeWorkspace(firstContext.workspaceId);
        await manager.disposeWorkspace(secondContext.workspaceId);
        releaseWorkspaceServicePortPlan("startup-service");
      }
    },
  );

  it("rejects allocation until the worktree config can exclude all explicit ports", async () => {
    const projectDirectory = createWorkspaceDirectory("launch-project-config-");
    const directory = createWorkspaceDirectory("launch-worktree-config-");
    writeFileSync(
      join(projectDirectory, "paseo.json"),
      JSON.stringify({
        launches: { dev: { command: "./bin/dev" } },
        worktree: { servicePorts: { range: "43000-43004", blockSize: 4 } },
      }),
    );
    writeFileSync(join(directory, "paseo.json"), "{");
    const terminals = createTerminalManager();
    const environment = new WorkspaceRuntimeEnvironmentService({
      random: () => 0,
      checkPortAvailable: async () => true,
    });
    const manager = createLaunchManager({
      terminalManager: terminals.manager,

      workspaceRuntimeEnvironment: environment,
      assertAutomationAllowed: async () => {},

      logger: pino({ level: "silent" }),
    });
    const context = {
      workspaceId: "unreadable-worktree-config",
      workspaceDirectory: directory,
      projectConfigDirectory: projectDirectory,
      projectSlug: "app",
      branchName: null,
    };
    try {
      await expect(manager.start(context, "dev")).rejects.toThrow(
        `Failed to parse paseo.json at ${join(directory, "paseo.json")}`,
      );
      expect(environment.get(context.workspaceId)).toBeNull();
      expect(terminals.created).toEqual([]);

      writeFileSync(
        join(directory, "paseo.json"),
        JSON.stringify({
          scripts: { api: { type: "service", command: "./bin/api", port: 43000 } },
        }),
      );
      await expect(manager.start(context, "dev")).resolves.toMatchObject({
        portBase: 43001,
        portEnd: 43004,
      });
    } finally {
      await manager.disposeWorkspace(context.workspaceId);
    }
  });

  it("releases a stopped launch block after its terminal worker has been retired", async () => {
    const directory = createWorkspaceDirectory("paseo-launch-retired-worker-");
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: "43000-43003", blockSize: 4 } },
        launches: { dev: { command: "./bin/dev" } },
      }),
    );
    const terminals = createTerminalManager();
    const environment = new WorkspaceRuntimeEnvironmentService({
      random: () => 0,
      checkPortAvailable: async () => true,
    });
    const deps: TestLaunchDependencies = {
      terminalManager: terminals.manager,

      workspaceRuntimeEnvironment: environment,
      assertAutomationAllowed: async () => {},

      logger: pino({ level: "silent" }),
    };
    const manager = createLaunchManager(deps);
    const context = {
      workspaceId: "retired-worker",
      workspaceDirectory: directory,
      projectSlug: "app",
      branchName: null,
    };
    const launch = await manager.start(context, "dev");
    const terminalId = launch.terminalId;
    if (terminalId === null) throw new Error("Expected launch terminal");
    terminals.created[0]!.triggerExit(1);
    // After confirmed worker death the pool owns no terminals, while the
    // stopped launch still remembers the terminal that produced its output.
    const emptyPool = createTerminalWorkerPool({
      current: null,
      draining: [],
      incompatible: null,
      closeAll: async () => {},
    });
    deps.terminalManager = emptyPool;
    await expect(emptyPool.killTerminalAndWait(terminalId)).rejects.toThrow(
      NoTerminalWorkerAvailableError,
    );
    await expect(manager.disposeWorkspace(context.workspaceId)).resolves.toBeUndefined();
    expect(environment.get(context.workspaceId)).toBeNull();
    await expect(
      environment.ensure({
        workspaceId: "replacement-workspace",
        cwd: directory,
        branchName: null,
        allocation: { range: "43000-43003", blockSize: 4 },
      }),
    ).resolves.toMatchObject({ portBase: 43000, portCount: 4 });
    environment.release("replacement-workspace");
  });

  it("allows empty disposal but preserves leases when the terminal worker is unavailable", async () => {
    const directory = createWorkspaceDirectory("paseo-launch-unavailable-worker-");
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({
        launches: { dev: { command: "./bin/dev" } },
      }),
    );
    const unavailable = new Error("Terminals are held by a newer Paseo");
    const terminalManager = createTerminalManager({ unavailableError: unavailable });
    const environment = new WorkspaceRuntimeEnvironmentService();
    const manager = createLaunchManager({
      terminalManager: terminalManager.manager,

      workspaceRuntimeEnvironment: environment,
      assertAutomationAllowed: async () => {},

      logger: pino({ level: "silent" }),
    });
    const context = {
      workspaceId: "unavailable-worker",
      workspaceDirectory: directory,
      projectSlug: "app",
      branchName: null,
    };
    await manager.initialize([context]);
    expect(await manager.buildSnapshot(context)).toEqual([
      expect.objectContaining({ launchName: "dev", lifecycle: "stopped", terminalId: null }),
    ]);
    await expect(manager.start(context, "dev")).rejects.toThrow(unavailable);
    expect(terminalManager.created).toEqual([]);
    await expect(manager.disposeWorkspace(context.workspaceId)).resolves.toBeUndefined();
    await environment.adopt({ workspaceId: context.workspaceId, portBase: 42000, portCount: 4 });
    try {
      await expect(manager.disposeWorkspace(context.workspaceId)).rejects.toThrow(unavailable);
      expect(environment.get(context.workspaceId)).toMatchObject({ portBase: 42000, portCount: 4 });
    } finally {
      environment.release(context.workspaceId);
    }
  });

  it("releases the shared port before starting a replacement launch", async () => {
    const directory = createWorkspaceDirectory("paseo-workspace-launch-switch-port-");
    const port = await getFreePort();
    const command =
      "node -e \"const net=require('node:net');const server=net.createServer((socket)=>socket.end(process.env.PASEO_LAUNCH_NAME));server.listen(Number(process.env.PASEO_PORT_BASE),'127.0.0.1')\"";
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: `${port}-${port}`, blockSize: 1 } },
        launches: {
          dev: { command },
          full: { command },
        },
      }),
    );

    const terminalManager = createRealTerminalManager();
    const manager = createLaunchManager({
      terminalManager,

      workspaceRuntimeEnvironment: new WorkspaceRuntimeEnvironmentService(),
      assertAutomationAllowed: async () => {},

      emitWorkspaceUpdates: async () => {},
      logger: pino({ level: "silent" }),
    });
    const context = {
      workspaceId: "workspace-launch-switch-port",
      workspaceDirectory: directory,
      projectSlug: "example-project",
      branchName: "feature/launch",
    };

    try {
      await manager.start(context, "dev");
      await expect.poll(() => readTcpMessage(port), { timeout: 10_000 }).toBe("dev");

      await manager.start(context, "full");
      await expect.poll(() => readTcpMessage(port), { timeout: 10_000 }).toBe("full");
      expect(await manager.buildSnapshot(context)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ launchName: "dev", lifecycle: "stopped", active: false }),
          expect.objectContaining({ launchName: "full", lifecycle: "running", active: true }),
        ]),
      );
    } finally {
      await manager.disposeWorkspace(context.workspaceId);
      terminalManager.killAll();
    }
  });

  it("uses the project launch definition and replaces a same-named legacy service", async () => {
    const projectDirectory = createWorkspaceDirectory("paseo-project-launch-");
    const workspaceDirectory = createWorkspaceDirectory("paseo-workspace-launch-");
    const port = await getFreePort();
    writeFileSync(
      join(projectDirectory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: `${port}-${port}`, blockSize: 1 } },
        launches: { dev: { command: "./bin/project-dev" } },
      }),
    );
    const workspaceConfigPath = join(workspaceDirectory, "paseo.json");
    const workspaceConfig = JSON.stringify({
      scripts: { dev: { type: "service", command: "./bin/legacy-dev" } },
    });
    writeFileSync(workspaceConfigPath, workspaceConfig);

    const terminalManager = createTerminalManager();
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const legacyTerminal = await terminalManager.manager.createTerminal({
      cwd: workspaceDirectory,
      workspaceId: "workspace-project-launch-test",
    });
    runtimeStore.set({
      workspaceId: "workspace-project-launch-test",
      scriptName: "dev",
      type: "service",
      lifecycle: "running",
      terminalId: legacyTerminal.id,
      exitCode: null,
    });
    await ensureWorkspaceServicePortPlan({
      workspaceId: "workspace-project-launch-test",
      services: [{ scriptName: "dev" }],
      allocatePort: async () => port,
    });
    const manager = createLaunchManager({
      terminalManager: terminalManager.manager,

      workspaceRuntimeEnvironment: new WorkspaceRuntimeEnvironmentService(),
      scriptRuntimeStore: runtimeStore,
      assertAutomationAllowed: async () => {},

      emitWorkspaceUpdates: async () => {},
      logger: pino({ level: "silent" }),
    });
    const context = {
      workspaceId: "workspace-project-launch-test",
      workspaceDirectory,
      projectConfigDirectory: projectDirectory,
      projectSlug: "example-project",
      branchName: "feature/launch",
    };

    try {
      expect(await manager.buildSnapshot(context)).toEqual([
        expect.objectContaining({ launchName: "dev", lifecycle: "stopped" }),
      ]);

      writeFileSync(workspaceConfigPath, "{");
      await expect(manager.start(context, "dev")).rejects.toThrow("paseo.json");
      expect(terminalManager.killed).toEqual([]);
      expect(
        runtimeStore.get({ workspaceId: context.workspaceId, scriptName: "dev" }),
      ).toMatchObject({ lifecycle: "running", terminalId: legacyTerminal.id });

      writeFileSync(workspaceConfigPath, workspaceConfig);
      await manager.start(context, "dev");

      expect(terminalManager.killed).toEqual([legacyTerminal.id]);
      expect(
        runtimeStore.get({ workspaceId: context.workspaceId, scriptName: "dev" }),
      ).toMatchObject({
        lifecycle: "stopped",
      });
      expect(terminalManager.created[1]?.env).toMatchObject({
        PASEO_PORT_BASE: String(port),
        PASEO_PORT_END: String(port),
        PASEO_LAUNCH_NAME: "dev",
      });
      expect(terminalManager.created[1]?.env).not.toHaveProperty("PASEO_PORT");
    } finally {
      await manager.disposeWorkspace(context.workspaceId);
      releaseWorkspaceServicePortPlan(context.workspaceId);
    }
  });

  it.each([false, true])(
    "stops a surviving same-named script after restart (port block: %s)",
    async (hasPortBlock) => {
      const directory = createWorkspaceDirectory("paseo-script-launch-recovery-");
      const workspaceId = "workspace-script-launch-recovery";
      const portBase = 43200;
      writeFileSync(
        join(directory, "paseo.json"),
        JSON.stringify({
          worktree: { servicePorts: { range: `${portBase}-${portBase}`, blockSize: 1 } },
          launches: { dev: { command: "./bin/dev" } },
        }),
      );
      const closeStarted = createDeferred();
      const finishClose = createDeferred();
      const terminalManager = createTerminalManager({
        beforeKill: async () => {
          closeStarted.resolve();
          await finishClose.promise;
        },
      });
      const survivingScript = await terminalManager.manager.createTerminal({
        cwd: join(directory, "previous-checkout"),
        workspaceId,
        name: "renamed-script-terminal",
        workspaceScriptName: "dev",
        workspacePortBlock: hasPortBlock ? { portBase, portCount: 1 } : undefined,
      });
      const manualTerminal = await terminalManager.manager.createTerminal({
        cwd: directory,
        workspaceId,
        name: "dev",
      });
      const otherWorkspaceScript = await terminalManager.manager.createTerminal({
        cwd: directory,
        workspaceId: "other-workspace",
        workspaceScriptName: "dev",
      });
      const runtimeStore = new WorkspaceScriptRuntimeStore();
      const runtimeEnvironment = new WorkspaceRuntimeEnvironmentService({
        checkPortAvailable: async () => true,
        random: () => 0,
      });
      const manager = createLaunchManager({
        terminalManager: terminalManager.manager,

        workspaceRuntimeEnvironment: runtimeEnvironment,
        scriptRuntimeStore: runtimeStore,
        assertAutomationAllowed: async () => {},

        endpointProbe: { probeTcp: async () => false, probeHttp: async () => false },
        logger: pino({ level: "silent" }),
      });
      const context = {
        workspaceId,
        workspaceDirectory: directory,
        projectSlug: "repo",
        branchName: null,
      };
      try {
        await manager.initialize([context]);
        expect(runtimeStore.get({ workspaceId, scriptName: "dev" })).toBeNull();
        const start = manager.start(context, "dev");
        await closeStarted.promise;
        expect(terminalManager.created).toHaveLength(3);
        expect(terminalManager.killed).toEqual([survivingScript.id]);
        finishClose.resolve();
        const launch = await start;
        expect(launch).toMatchObject({ lifecycle: "running", portBase, portCount: 1 });
        expect(terminalManager.manager.getTerminal(survivingScript.id)).toBeUndefined();
        expect(terminalManager.manager.getTerminal(manualTerminal.id)).toBe(manualTerminal);
        expect(terminalManager.manager.getTerminal(otherWorkspaceScript.id)).toBe(
          otherWorkspaceScript,
        );
      } finally {
        finishClose.resolve();
        await manager.disposeWorkspace(workspaceId);
      }
    },
  );

  it("does not start a replacement launch if its surviving script cannot close", async () => {
    const directory = createWorkspaceDirectory("paseo-script-launch-close-failed-");
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({ launches: { dev: { command: "./bin/dev" } } }),
    );
    const terminalManager = createTerminalManager({
      beforeKill: async () => {
        throw new Error("Script is still running");
      },
    });
    const script = await terminalManager.manager.createTerminal({
      cwd: directory,
      workspaceId: "workspace-close-failed",
      workspaceScriptName: "dev",
    });
    const runtimeEnvironment = new WorkspaceRuntimeEnvironmentService();
    const manager = createLaunchManager({
      terminalManager: terminalManager.manager,

      workspaceRuntimeEnvironment: runtimeEnvironment,
      scriptRuntimeStore: new WorkspaceScriptRuntimeStore(),
      assertAutomationAllowed: async () => {},

      logger: pino({ level: "silent" }),
    });
    await expect(
      manager.start(
        {
          workspaceId: "workspace-close-failed",
          workspaceDirectory: directory,
          projectSlug: "repo",
          branchName: null,
        },
        "dev",
      ),
    ).rejects.toThrow("Script is still running");
    expect(terminalManager.created).toHaveLength(1);
    expect(terminalManager.manager.getTerminal(script.id)).toBe(script);
    expect(runtimeEnvironment.get("workspace-close-failed")).toBeNull();
  });

  it("discovers live TCP listeners and proxies only HTTP endpoints from a project launch", async () => {
    const projectDirectory = createWorkspaceDirectory("paseo-project-launch-proxy-");
    const workspaceDirectory = createWorkspaceDirectory("paseo-workspace-launch-proxy-");
    const port = await getFreePortBlock(3);
    const context = {
      workspaceId: "workspace-launch-proxy-test",
      workspaceDirectory,
      projectConfigDirectory: projectDirectory,
      projectSlug: "example-project",
      branchName: "feature/launch",
    };
    writeFileSync(
      join(projectDirectory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: `${port}-${port + 2}`, blockSize: 3 } },
        launches: { dev: { command: "./bin/dev" } },
      }),
    );
    writeFileSync(
      join(workspaceDirectory, "paseo.json"),
      JSON.stringify({
        scripts: { dev: { type: "service", command: "./bin/legacy-dev" } },
      }),
    );

    const runtimeEnvironment = new WorkspaceRuntimeEnvironmentService();
    await runtimeEnvironment.ensure({
      workspaceId: context.workspaceId,
      cwd: context.workspaceDirectory,
      branchName: context.branchName,
      allocation: { range: `${port}-${port + 2}`, blockSize: 3 },
    });
    const firstServer = http.createServer((_request, response) => response.end("ok"));
    const secondServer = net.createServer((socket) => socket.destroy());
    const thirdServer = http.createServer((_request, response) => response.end("ok"));
    await listen(firstServer, port);
    await listen(secondServer, port + 1);
    await listen(thirdServer, port + 2);
    const manager = createLaunchManager({
      terminalManager: createTerminalManager().manager,

      workspaceRuntimeEnvironment: runtimeEnvironment,
      assertAutomationAllowed: async () => {},

      emitWorkspaceUpdates: async () => {},
      logger: pino({ level: "silent" }),
    });

    try {
      await manager.start(context, "dev");
      await vi.waitFor(async () => {
        expect((await manager.buildSnapshot(context))[0]?.endpoints).toEqual([
          expect.objectContaining({
            id: "dev:p0",
            port,
            proxyUrl: null,
          }),
          {
            id: "dev:p1",
            port: port + 1,
            hostname: "127.0.0.1",
            protocol: "tcp",
            localProxyUrl: null,
            publicProxyUrl: null,
            proxyUrl: null,
            health: null,
          },
          expect.objectContaining({
            id: "dev:p2",
            port: port + 2,
            proxyUrl: null,
          }),
        ]);
      });
    } finally {
      await manager.disposeWorkspace(context.workspaceId);
      await close(firstServer);
      await close(secondServer);
      await close(thirdServer);
    }
  });

  it("discovers an HTTP listener bound only to IPv6 loopback", async () => {
    const directory = createWorkspaceDirectory("paseo-workspace-launch-ipv6-");
    const server = http.createServer((_request, response) => response.end("ok"));
    const workspaceRuntimeEnvironment = new WorkspaceRuntimeEnvironmentService();
    const context = {
      workspaceId: "workspace-launch-ipv6",
      workspaceDirectory: directory,
      projectSlug: "example-project",
      branchName: "feature/ipv6",
    };
    const environment = await workspaceRuntimeEnvironment.ensure({
      workspaceId: context.workspaceId,
      cwd: context.workspaceDirectory,
      branchName: context.branchName,
      allocation: { blockSize: 1 },
    });
    const port = environment.portBase;
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: `${port}-${port}`, blockSize: 1 } },
        launches: { dev: { command: "./bin/dev" } },
      }),
    );
    const manager = createLaunchManager({
      terminalManager: createTerminalManager().manager,

      workspaceRuntimeEnvironment,
      assertAutomationAllowed: async () => {},

      logger: pino({ level: "silent" }),
    });

    try {
      await listen(server, port, "::1");
      await manager.start(context, "dev");
      await vi.waitFor(async () => {
        expect((await manager.buildSnapshot(context))[0]?.endpoints).toEqual([
          expect.objectContaining({ port, protocol: "http", proxyUrl: null }),
        ]);
      });
    } finally {
      await manager.disposeWorkspace(context.workspaceId);
      await close(server);
    }
  });

  it("discovers an HTTP listener without implicitly publishing a route", async () => {
    const directory = createWorkspaceDirectory("paseo-workspace-launch-route-");
    const launchPort = await getFreePort();
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: `${launchPort}-${launchPort}`, blockSize: 1 } },
        launches: { dev: { command: "./bin/dev" } },
      }),
    );

    const manager = createLaunchManager({
      terminalManager: createTerminalManager().manager,

      workspaceRuntimeEnvironment: new WorkspaceRuntimeEnvironmentService(),
      assertAutomationAllowed: async () => {},

      emitWorkspaceUpdates: async () => {},
      endpointProbe: {
        probeTcp: async (candidate) => candidate === launchPort,
        probeHttp: async () => true,
      },
      logger: pino({ level: "silent" }),
    });
    const context = {
      workspaceId: "workspace-launch-route",
      workspaceDirectory: directory,
      projectSlug: "example-project",
      branchName: "feature/launch",
    };

    try {
      await manager.start(context, "dev");
      await vi.waitFor(async () =>
        expect((await manager.buildSnapshot(context))[0]?.endpoints).toHaveLength(1),
      );

      expect((await manager.buildSnapshot(context))[0]?.endpoints).toEqual([
        expect.objectContaining({
          hostname: "127.0.0.1",
          port: launchPort,
        }),
      ]);

      await manager.stop(context, "dev");
      expect((await manager.buildSnapshot(context))[0]?.endpoints).toEqual([]);
    } finally {
      await manager.disposeWorkspace(context.workspaceId);
    }
  });

  it("keeps a removed launch visible only until its active runtime stops", async () => {
    const directory = createWorkspaceDirectory("paseo-workspace-launch-config-");
    const port = await getFreePort();
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: `${port}-${port}`, blockSize: 1 } },
        launches: { dev: { command: "./bin/dev" } },
      }),
    );

    const manager = createLaunchManager({
      terminalManager: createTerminalManager().manager,

      workspaceRuntimeEnvironment: new WorkspaceRuntimeEnvironmentService(),
      assertAutomationAllowed: async () => {},

      emitWorkspaceUpdates: async () => {},
      logger: pino({ level: "silent" }),
    });
    const context = {
      workspaceId: "workspace-launch-config",
      workspaceDirectory: directory,
      projectSlug: "example-project",
      branchName: "feature/launch",
    };

    try {
      await manager.start(context, "dev");
      writeFileSync(join(directory, "paseo.json"), JSON.stringify({ launches: {} }));

      expect(await manager.buildSnapshot(context)).toEqual([
        expect.objectContaining({ launchName: "dev", lifecycle: "running" }),
      ]);

      await manager.stop(context, "dev");
      expect(await manager.buildSnapshot(context)).toEqual([]);
    } finally {
      await manager.disposeWorkspace(context.workspaceId);
    }
  });

  it("preserves retained launch output across configuration and restart failures", async () => {
    const directory = createWorkspaceDirectory("paseo-launch-config-read-failure-");
    const port = await getFreePort();
    const configPath = join(directory, "paseo.json");
    const config = JSON.stringify({
      worktree: { servicePorts: { range: `${port}-${port}`, blockSize: 1 } },
      launches: { dev: { command: "./bin/dev" } },
    });
    writeFileSync(configPath, config);
    const terminalManager = createTerminalManager();
    const manager = createLaunchManager({
      terminalManager: terminalManager.manager,

      workspaceRuntimeEnvironment: new WorkspaceRuntimeEnvironmentService(),
      assertAutomationAllowed: async () => {},

      logger: pino({ level: "silent" }),
    });
    const context = {
      workspaceId: "workspace-launch-config-read-failure",
      workspaceDirectory: directory,
      projectSlug: "example-project",
      branchName: "feature/launch",
    };

    try {
      const launch = await manager.start(context, "dev");
      const terminalId = launch.terminalId!;
      const terminal = terminalManager.manager.getTerminal(terminalId);
      expect(terminal).toMatchObject({ id: terminalId });
      terminalManager.created[0]?.triggerExit(17);
      const retainedLaunch = expect.objectContaining({
        launchName: "dev",
        lifecycle: "stopped",
        terminalId,
        exitCode: 17,
      });

      writeFileSync(configPath, "{");
      expect(await manager.buildSnapshot(context)).toEqual([retainedLaunch]);
      expect(terminalManager.manager.getTerminal(terminalId)).toBe(terminal);

      writeFileSync(configPath, config);
      expect(await manager.buildSnapshot(context)).toEqual([retainedLaunch]);
      expect(terminalManager.manager.getTerminal(terminalId)).toBe(terminal);

      terminalManager.failNextCreate();
      await expect(manager.start(context, "dev")).rejects.toThrow("Failed to create terminal");
      expect(await manager.buildSnapshot(context)).toEqual([retainedLaunch]);
      expect(terminalManager.manager.getTerminal(terminalId)).toBe(terminal);

      const restarted = await manager.start(context, "dev");
      expect(restarted).toMatchObject({ lifecycle: "running", active: true });
      expect(terminalManager.manager.getTerminal(terminalId)).toBeUndefined();
      await manager.stop(context, "dev");

      writeFileSync(configPath, JSON.stringify({ launches: {} }));
      expect(await manager.buildSnapshot(context)).toEqual([]);
      expect(terminalManager.manager.getTerminal(restarted.terminalId!)).toBeUndefined();
    } finally {
      await manager.disposeWorkspace(context.workspaceId);
    }
  });

  it("keeps dynamic service leases from every workspace outside the launch port block", async () => {
    const directory = createWorkspaceDirectory("paseo-workspace-launch-planned-port-");
    const plannedServicePort = 44_000;
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: "44000-44200" } },
        scripts: { api: { type: "service", command: "./bin/api" } },
        launches: { dev: { command: "./bin/dev" } },
      }),
    );

    const context = {
      workspaceId: "workspace-launch-planned-port",
      workspaceDirectory: directory,
      projectSlug: "example-project",
      branchName: "feature/launch",
    };
    const serviceWorkspaceId = "workspace-launch-planned-port-service";
    await ensureWorkspaceServicePortPlan({
      workspaceId: serviceWorkspaceId,
      services: [{ scriptName: "api" }],
      allocatePort: async () => plannedServicePort,
    });
    const manager = createLaunchManager({
      terminalManager: createTerminalManager().manager,

      workspaceRuntimeEnvironment: new WorkspaceRuntimeEnvironmentService({
        random: () => 0,
        checkPortAvailable: async () => true,
      }),
      assertAutomationAllowed: async () => {},

      emitWorkspaceUpdates: async () => {},
      endpointProbe: {
        probeTcp: async () => false,
        probeHttp: async () => false,
      },
      logger: pino({ level: "silent" }),
    });

    try {
      const launch = await manager.start(context, "dev");

      expect(launch).toMatchObject({
        portBase: plannedServicePort + 1,
        portEnd: plannedServicePort + 100,
      });
    } finally {
      await manager.disposeWorkspace(context.workspaceId);
      releaseWorkspaceServicePortPlan(serviceWorkspaceId);
    }
  });

  it("does not exclude a superseded service port from its launch block", async () => {
    const projectDirectory = createWorkspaceDirectory("paseo-launch-superseded-project-");
    const workspaceDirectory = createWorkspaceDirectory("paseo-launch-superseded-worktree-");
    writeFileSync(
      join(projectDirectory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: "43000-43003", blockSize: 4 } },
        scripts: { dev: { type: "service", command: "./bin/legacy-dev", port: 43000 } },
        launches: { dev: { command: "./bin/dev" } },
      }),
    );
    writeFileSync(
      join(workspaceDirectory, "paseo.json"),
      JSON.stringify({
        scripts: { dev: { type: "service", command: "./bin/worktree-dev", port: 43000 } },
      }),
    );
    const context = {
      workspaceId: "workspace-launch-superseded-port",
      workspaceDirectory,
      projectConfigDirectory: projectDirectory,
      projectSlug: "example-project",
      branchName: "feature/launch",
    };
    const manager = createLaunchManager({
      terminalManager: createTerminalManager().manager,

      workspaceRuntimeEnvironment: new WorkspaceRuntimeEnvironmentService({
        random: () => 0,
        checkPortAvailable: async () => true,
      }),
      assertAutomationAllowed: async () => {},

      emitWorkspaceUpdates: async () => {},
      endpointProbe: { probeTcp: async () => false, probeHttp: async () => false },
      logger: pino({ level: "silent" }),
    });

    try {
      await expect(manager.start(context, "dev")).resolves.toMatchObject({
        portBase: 43000,
        portEnd: 43003,
        portCount: 4,
      });
    } finally {
      await manager.disposeWorkspace(context.workspaceId);
    }
  });

  it("releases cached reservations for idle peer services suppressed by project launches", async () => {
    const directory = createWorkspaceDirectory("paseo-launch-idle-peer-service-");
    const workspaceId = "workspace-launch-idle-peer-service";
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: "43000-43003", blockSize: 4 } },
        scripts: {
          dev: { type: "service", command: "./bin/dev", port: 43_000 },
          full: { type: "service", command: "./bin/full", port: 43_001 },
        },
        launches: {
          dev: { command: "./bin/dev" },
          full: { command: "./bin/full" },
        },
      }),
    );
    await ensureWorkspaceServicePortPlan({
      workspaceId,
      services: [
        { scriptName: "dev", port: 43_000 },
        { scriptName: "full", port: 43_001 },
      ],
      allocatePort: async () => {
        throw new Error("Configured service ports must not request dynamic allocation");
      },
    });
    const runtimeEnvironment = new WorkspaceRuntimeEnvironmentService({
      random: () => 0,
      checkPortAvailable: async () => true,
    });
    const manager = createLaunchManager({
      terminalManager: createTerminalManager().manager,

      workspaceRuntimeEnvironment: runtimeEnvironment,
      assertAutomationAllowed: async () => {},

      endpointProbe: { probeTcp: async () => false, probeHttp: async () => false },
      logger: pino({ level: "silent" }),
    });
    const context = {
      workspaceId,
      workspaceDirectory: directory,
      projectSlug: "example-project",
      branchName: "feature/launch",
    };

    try {
      expect(getAllReservedWorkspaceServicePorts()).toEqual(new Set([43_000, 43_001]));
      await expect(manager.start(context, "dev")).resolves.toMatchObject({
        portBase: 43_000,
        portEnd: 43_003,
        portCount: 4,
      });
      expect(getAllReservedWorkspaceServicePorts()).toEqual(new Set());
    } finally {
      await manager.disposeWorkspace(workspaceId);
      releaseWorkspaceServicePortPlan(workspaceId);
    }
  });

  it.each(["idle", "runtime store", "visible worker", "closing worker"] as const)(
    "reconciles a sibling's suppressed service lease (%s)",
    async (owner) => {
      const directory = createWorkspaceDirectory("paseo-launch-sibling-lease-");
      writeFileSync(
        join(directory, "paseo.json"),
        JSON.stringify({
          worktree: { servicePorts: { range: "43000-43007", blockSize: 4 } },
          launches: { dev: { command: "./bin/dev" } },
        }),
      );
      const siblingId = "sibling-service-plan";
      const unrelatedId = "unrelated-service-plan";
      for (const [workspaceId, port] of [
        [siblingId, 43000],
        [unrelatedId, 43100],
      ] as const) {
        await ensureWorkspaceServicePortPlan({
          workspaceId,
          services: [{ scriptName: "dev", port }],
          allocatePort: async () => {
            throw new Error("An explicit port must not be allocated");
          },
        });
      }
      const terminals = createTerminalManager();
      const runtimeStore = new WorkspaceScriptRuntimeStore();
      if (owner === "runtime store") {
        runtimeStore.set({
          workspaceId: siblingId,
          scriptName: "dev",
          type: "service",
          lifecycle: "running",
          terminalId: "service-terminal",
          exitCode: null,
          port: 43000,
        });
      }
      if (owner === "visible worker" || owner === "closing worker") {
        const terminal = await terminals.manager.createTerminal({
          cwd: directory,
          workspaceId: siblingId,
          workspaceScriptName: "dev",
          workspaceServicePort: 43000,
        });
        if (owner === "closing worker") terminals.manager.killTerminal(terminal.id);
      }
      const environment = new WorkspaceRuntimeEnvironmentService({
        random: () => 0,
        checkPortAvailable: async () => true,
      });
      const manager = createLaunchManager({
        terminalManager: terminals.manager,
        workspaceRuntimeEnvironment: environment,
        scriptRuntimeStore: runtimeStore,
        getSiblingWorkspaceIds: async () => [siblingId],
        assertAutomationAllowed: async () => {},
        endpointProbe: { probeTcp: async () => false, probeHttp: async () => false },
        logger: pino({ level: "silent" }),
      });
      const context = {
        workspaceId: "launch-next-to-sibling",
        workspaceDirectory: directory,
        projectSlug: "project",
        branchName: null,
      };
      const expectedBase = owner === "idle" ? 43000 : 43001;
      const expectedPorts = owner === "idle" ? [43100] : [43000, 43100];
      try {
        await expect(manager.start(context, "dev")).resolves.toMatchObject({
          portBase: expectedBase,
        });
        expect(getAllReservedWorkspaceServicePorts()).toEqual(new Set(expectedPorts));
      } finally {
        await manager.disposeWorkspace(context.workspaceId);
        await manager.disposeWorkspace(siblingId);
        releaseWorkspaceServicePortPlan(unrelatedId);
      }
    },
  );

  it("reconciles sibling leases without deadlocking concurrent launch starts", async () => {
    const directory = createWorkspaceDirectory("paseo-concurrent-sibling-launches-");
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: "43000-43007", blockSize: 4 } },
        launches: { dev: { command: "./bin/dev" } },
      }),
    );
    const workspaceIds = ["sibling-launch-a", "sibling-launch-b"];
    for (const [index, workspaceId] of workspaceIds.entries()) {
      await ensureWorkspaceServicePortPlan({
        workspaceId,
        services: [{ scriptName: "dev", port: 43000 + index }],
        allocatePort: async () => {
          throw new Error("An explicit port must not be allocated");
        },
      });
    }
    const environment = new WorkspaceRuntimeEnvironmentService({
      random: () => 0,
      checkPortAvailable: async () => true,
    });
    const manager = createLaunchManager({
      terminalManager: createTerminalManager().manager,
      workspaceRuntimeEnvironment: environment,
      getSiblingWorkspaceIds: async (id) => workspaceIds.filter((other) => other !== id),
      assertAutomationAllowed: async () => {},
      endpointProbe: { probeTcp: async () => false, probeHttp: async () => false },
      logger: pino({ level: "silent" }),
    });
    try {
      const launches = await Promise.all(
        workspaceIds.map((workspaceId) =>
          manager.start(
            {
              workspaceId,
              workspaceDirectory: directory,
              projectSlug: "project",
              branchName: null,
            },
            "dev",
          ),
        ),
      );
      expect(launches.map((launch) => launch.portBase).sort()).toEqual([43000, 43004]);
      expect(getAllReservedWorkspaceServicePorts()).toEqual(new Set());
    } finally {
      await Promise.all(workspaceIds.map((id) => manager.disposeWorkspace(id)));
    }
  });

  it.each(["runtime store", "surviving worker", "unstamped worker"] as const)(
    "protects a peer service port tracked by the %s",
    async (owner) => {
      const directory = createWorkspaceDirectory("paseo-launch-running-peer-service-");
      const workspaceId = "workspace-launch-running-peer-service";
      writeFileSync(
        join(directory, "paseo.json"),
        JSON.stringify({
          worktree: { servicePorts: { range: "43000-43007", blockSize: 4 } },
          scripts: {
            dev: { type: "service", command: "./bin/dev", port: 43_000 },
            full: { type: "service", command: "./bin/full", port: 43_001 },
          },
          launches: {
            dev: { command: "./bin/dev" },
            full: { command: "./bin/full" },
          },
        }),
      );
      const terminalManager = createTerminalManager();
      const scriptRuntimeStore = new WorkspaceScriptRuntimeStore();
      if (owner !== "runtime store") {
        const terminal = await terminalManager.manager.createTerminal({
          cwd: join(directory, "previous-checkout"),
          workspaceId,
          name: owner === "unstamped worker" ? "full" : "renamed-service-terminal",
          workspaceScriptName: owner === "unstamped worker" ? undefined : "full",
        });
        if (owner === "unstamped worker")
          Object.assign(terminal, { mayBeUnstampedWorkspaceScript: true });
      } else {
        await ensureWorkspaceServicePortPlan({
          workspaceId,
          services: [
            { scriptName: "dev", port: 43_000 },
            { scriptName: "full", port: 43_001 },
          ],
          allocatePort: async () => {
            throw new Error("Configured service ports must not request dynamic allocation");
          },
        });
        scriptRuntimeStore.set({
          workspaceId,
          scriptName: "full",
          type: "service",
          lifecycle: "running",
          terminalId: "terminal-full-service",
          exitCode: null,
        });
      }
      const manager = createLaunchManager({
        terminalManager: terminalManager.manager,

        scriptRuntimeStore,
        workspaceRuntimeEnvironment: new WorkspaceRuntimeEnvironmentService({
          random: () => 0,
          checkPortAvailable: async () => true,
        }),
        assertAutomationAllowed: async () => {},

        endpointProbe: { probeTcp: async () => false, probeHttp: async () => false },
        logger: pino({ level: "silent" }),
      });
      const context = {
        workspaceId,
        workspaceDirectory: directory,
        projectSlug: "example-project",
        branchName: "feature/launch",
      };

      try {
        await expect(manager.start(context, "dev")).resolves.toMatchObject({
          portBase: 43_002,
          portEnd: 43_005,
          portCount: 4,
        });
        expect(getAllReservedWorkspaceServicePorts()).toEqual(
          new Set(owner === "runtime store" ? [43_001] : []),
        );
        expect(terminalManager.killed).toEqual([]);
        if (owner === "unstamped worker") {
          await expect(manager.start(context, "full")).rejects.toThrow(
            "Close the existing terminal named 'full'",
          );
          expect(terminalManager.killed).toEqual([]);
        }
      } finally {
        await manager.disposeWorkspace(workspaceId);
        releaseWorkspaceServicePortPlan(workspaceId);
      }
    },
  );

  it("reserves service ports shadowed only by a worktree-local launch", async () => {
    const projectDirectory = createWorkspaceDirectory("paseo-launch-project-service-");
    const workspaceDirectory = createWorkspaceDirectory("paseo-launch-worktree-service-");
    writeFileSync(
      join(projectDirectory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: "43000-43004", blockSize: 4 } },
        launches: { dev: { command: "./bin/dev" } },
      }),
    );
    writeFileSync(
      join(workspaceDirectory, "paseo.json"),
      JSON.stringify({
        scripts: { api: { type: "service", command: "./bin/api", port: 43_000 } },
        launches: { api: { command: "./bin/worktree-api" } },
      }),
    );
    const context = {
      workspaceId: "workspace-launch-worktree-service",
      workspaceDirectory,
      projectConfigDirectory: projectDirectory,
      projectSlug: "example-project",
      branchName: "feature/launch",
    };
    const runtimeEnvironment = new WorkspaceRuntimeEnvironmentService({
      random: () => 0,
      checkPortAvailable: async () => true,
    });
    const manager = createLaunchManager({
      terminalManager: createTerminalManager().manager,

      workspaceRuntimeEnvironment: runtimeEnvironment,
      assertAutomationAllowed: async () => {},

      endpointProbe: { probeTcp: async () => false, probeHttp: async () => false },
      logger: pino({ level: "silent" }),
    });

    try {
      await expect(manager.start(context, "dev")).resolves.toMatchObject({
        portBase: 43_001,
        portEnd: 43_004,
        portCount: 4,
      });
      const servicePorts = await ensureWorkspaceServicePortPlan({
        workspaceId: context.workspaceId,
        services: [{ scriptName: "api", port: 43_000 }],
        getReservedPorts: () => runtimeEnvironment.getReservedPorts(),
        allocatePort: async () => {
          throw new Error("An explicit service port must not request dynamic allocation");
        },
      });
      expect(servicePorts).toEqual(new Map([["api", 43_000]]));
    } finally {
      await manager.disposeWorkspace(context.workspaceId);
      releaseWorkspaceServicePortPlan(context.workspaceId);
    }
  });

  it("waits for an in-flight service plan before leasing a launch port block", async () => {
    const directory = createWorkspaceDirectory("paseo-workspace-launch-service-race-");
    const plannedServicePort = 44_000;
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: "44000-44200" } },
        scripts: { api: { type: "service", command: "./bin/api" } },
        launches: { dev: { command: "./bin/dev" } },
      }),
    );

    const context = {
      workspaceId: "workspace-launch-service-race",
      workspaceDirectory: directory,
      projectSlug: "example-project",
      branchName: "feature/launch",
    };
    const serviceWorkspaceId = "workspace-launch-service-race-service";
    const servicePlanStarted = createDeferred();
    const allowServicePlan = createDeferred();
    const servicePlan = ensureWorkspaceServicePortPlan({
      workspaceId: serviceWorkspaceId,
      services: [{ scriptName: "api" }],
      allocatePort: async () => {
        servicePlanStarted.resolve();
        await allowServicePlan.promise;
        return plannedServicePort;
      },
    });
    await servicePlanStarted.promise;

    const manager = createLaunchManager({
      terminalManager: createTerminalManager().manager,

      workspaceRuntimeEnvironment: new WorkspaceRuntimeEnvironmentService({
        random: () => 0,
        checkPortAvailable: async () => true,
      }),
      assertAutomationAllowed: async () => {},

      emitWorkspaceUpdates: async () => {},
      endpointProbe: {
        probeTcp: async () => false,
        probeHttp: async () => false,
      },
      logger: pino({ level: "silent" }),
    });

    try {
      const launch = manager.start(context, "dev");
      await flushAsyncWork();
      allowServicePlan.resolve();
      await servicePlan;

      await expect(launch).resolves.toMatchObject({
        portBase: plannedServicePort + 1,
        portEnd: plannedServicePort + 100,
      });
    } finally {
      allowServicePlan.resolve();
      await manager.disposeWorkspace(context.workspaceId);
      releaseWorkspaceServicePortPlan(serviceWorkspaceId);
    }
  });

  it("revalidates a queued start after workspace archive and disposal", async () => {
    const workspaceId = "workspace-archived-start";
    const runtimeEnvironment = new WorkspaceRuntimeEnvironmentService();
    let archived = false;
    const assertAutomationAllowed = vi.fn(async () => {
      if (archived) throw new Error(`Workspace not found: ${workspaceId}`);
    });
    const manager = createLaunchManager({
      terminalManager: null,

      workspaceRuntimeEnvironment: runtimeEnvironment,
      assertAutomationAllowed,

      logger: pino({ level: "silent" }),
    });
    const operationStarted = createDeferred();
    const finishOperation = createDeferred();
    const operation = manager.runWorkspaceOperation(workspaceId, async () => {
      operationStarted.resolve();
      await finishOperation.promise;
    });
    await operationStarted.promise;
    const disposal = manager.disposeWorkspace(workspaceId);
    const start = manager.start(
      { workspaceId, workspaceDirectory: "/removed/repo", projectSlug: "repo", branchName: null },
      "dev",
    );
    const rejectedStart = expect(start).rejects.toThrow(`Workspace not found: ${workspaceId}`);
    expect(assertAutomationAllowed).not.toHaveBeenCalled();
    archived = true;
    finishOperation.resolve();
    await Promise.all([operation, disposal, rejectedStart]);
    expect(assertAutomationAllowed).toHaveBeenCalledWith(workspaceId);
    expect(runtimeEnvironment.get(workspaceId)).toBeNull();
  });

  it("waits for an in-flight workspace script spawn before releasing its port block", async () => {
    const workspaceId = "workspace-script-spawn-race";
    const runtimeEnvironment = new WorkspaceRuntimeEnvironmentService({
      checkPortAvailable: async () => true,
      random: () => 0,
    });
    const manager = createLaunchManager({
      terminalManager: null,

      workspaceRuntimeEnvironment: runtimeEnvironment,
      assertAutomationAllowed: async () => {},

      logger: pino({ level: "silent" }),
    });
    const spawnStarted = createDeferred();
    const allowSpawnToFinish = createDeferred();
    const spawn = manager.runWorkspaceOperation(workspaceId, async () => {
      const environment = await runtimeEnvironment.ensure({
        workspaceId,
        cwd: "/tmp/repo",
        branchName: null,
        allocation: undefined,
      });
      spawnStarted.resolve();
      await allowSpawnToFinish.promise;
      return environment;
    });
    await spawnStarted.promise;

    const disposal = manager.disposeWorkspace(workspaceId);
    await flushAsyncWork();
    expect(runtimeEnvironment.get(workspaceId)).not.toBeNull();

    allowSpawnToFinish.resolve();
    await Promise.all([spawn, disposal]);
    expect(runtimeEnvironment.get(workspaceId)).toBeNull();
  });

  it.each([0, 17])(
    "observes real command exit %i without interactive shell integration",
    async (exitCode) => {
      const directory = createWorkspaceDirectory("paseo-launch-process-exit-");
      writeFileSync(
        join(directory, "paseo.json"),
        JSON.stringify({
          worktree: { servicePorts: { blockSize: 1 } },
          launches: { dev: { command: `echo launch-output; exit ${exitCode}` } },
        }),
      );
      const terminalManager = createRealTerminalManager();
      const manager = createLaunchManager({
        terminalManager,

        workspaceRuntimeEnvironment: new WorkspaceRuntimeEnvironmentService(),
        assertAutomationAllowed: async () => {},

        logger: pino({ level: "silent" }),
      });
      const context = {
        workspaceId: "real-exit",
        workspaceDirectory: directory,
        projectSlug: "app",
        branchName: null,
      };
      try {
        const launch = await manager.start(context, "dev");
        await vi.waitFor(
          async () => {
            expect(await manager.buildSnapshot(context)).toEqual([
              expect.objectContaining({
                lifecycle: "stopped",
                active: false,
                exitCode,
                endpoints: [],
              }),
            ]);
          },
          { timeout: 10_000 },
        );
        if (!launch.terminalId) {
          throw new Error("Expected launch terminal ID");
        }
        expect(terminalManager.getTerminal(launch.terminalId)).toBeDefined();
        const captured = await terminalManager.captureTerminal(launch.terminalId, {
          stripAnsi: true,
        });
        expect(captured.lines.join("\n")).toContain("launch-output");
      } finally {
        await manager.disposeWorkspace(context.workspaceId);
        terminalManager.killAll();
      }
    },
  );

  it("marks a launch stopped when its foreground command finishes", async () => {
    const directory = createWorkspaceDirectory("paseo-workspace-launch-command-finished-");
    const port = await getFreePort();
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: `${port}-${port}`, blockSize: 1 } },
        launches: { dev: { command: "./bin/dev" } },
      }),
    );

    const terminalManager = createTerminalManager();
    const manager = createLaunchManager({
      terminalManager: terminalManager.manager,

      workspaceRuntimeEnvironment: new WorkspaceRuntimeEnvironmentService(),
      assertAutomationAllowed: async () => {},

      emitWorkspaceUpdates: async () => {},
      logger: pino({ level: "silent" }),
    });
    const context = {
      workspaceId: "workspace-launch-command-finished",
      workspaceDirectory: directory,
      projectSlug: "example-project",
      branchName: "feature/launch",
    };

    try {
      await manager.start(context, "dev");
      expect(terminalManager.created[0]?.retainOnExit).toBe(true);
      terminalManager.created[0]?.triggerExit(17);

      expect(await manager.buildSnapshot(context)).toEqual([
        expect.objectContaining({
          launchName: "dev",
          lifecycle: "stopped",
          active: false,
          exitCode: 17,
        }),
      ]);
    } finally {
      await manager.disposeWorkspace(context.workspaceId);
    }
  });

  it("does not register endpoints after a launch stops while probes are pending", async () => {
    const directory = createWorkspaceDirectory("paseo-workspace-launch-stop-race-");
    const port = await getFreePort();
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: `${port}-${port}`, blockSize: 1 } },
        launches: { dev: { command: "./bin/dev" } },
      }),
    );

    const probeStarted = createDeferred();
    const continueProbe = createDeferred();
    const manager = createLaunchManager({
      terminalManager: createTerminalManager().manager,

      workspaceRuntimeEnvironment: new WorkspaceRuntimeEnvironmentService(),
      assertAutomationAllowed: async () => {},

      emitWorkspaceUpdates: async () => {},
      endpointProbe: {
        probeTcp: async () => {
          probeStarted.resolve();
          await continueProbe.promise;
          return true;
        },
        probeHttp: async () => true,
      },
      logger: pino({ level: "silent" }),
    });
    const context = {
      workspaceId: "workspace-launch-stop-race",
      workspaceDirectory: directory,
      projectSlug: "example-project",
      branchName: "feature/launch",
    };

    try {
      await manager.start(context, "dev");
      await probeStarted.promise;
      await manager.stop(context, "dev");
      continueProbe.resolve();
      await flushAsyncWork();

      expect((await manager.buildSnapshot(context))[0]?.endpoints).toEqual([]);
      expect((await manager.buildSnapshot(context))[0]?.endpoints).toEqual([]);
    } finally {
      continueProbe.resolve();
      await manager.disposeWorkspace(context.workspaceId);
    }
  });

  it("bounds TCP and HTTP probes across large concurrent workspace scans", async () => {
    const directory = createWorkspaceDirectory("paseo-launch-probe-limit-");
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: "30000-31999", blockSize: 1000 } },
        launches: { dev: { command: "./bin/dev" } },
      }),
    );
    const allowTcp = createDeferred();
    const allowHttp = createDeferred();
    let active = 0;
    let peak = 0;
    const probeTcp = vi.fn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await allowTcp.promise;
      active -= 1;
      return true;
    });
    const probeHttp = vi.fn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await allowHttp.promise;
      active -= 1;
      return false;
    });
    const manager = createLaunchManager({
      terminalManager: createTerminalManager().manager,

      workspaceRuntimeEnvironment: new WorkspaceRuntimeEnvironmentService({
        random: () => 0,
        checkPortAvailable: async () => true,
      }),
      assertAutomationAllowed: async () => {},

      endpointProbe: { probeTcp, probeHttp },
      logger: pino({ level: "silent" }),
    });
    const first = {
      workspaceId: "probe-limit-1",
      workspaceDirectory: directory,
      projectSlug: "app",
      branchName: "one",
    };
    const second = { ...first, workspaceId: "probe-limit-2", branchName: "two" };
    try {
      await Promise.all([manager.start(first, "dev"), manager.start(second, "dev")]);
      await flushAsyncWork();
      expect(probeTcp).toHaveBeenCalledTimes(16);
      expect(peak).toBe(16);
      allowTcp.resolve();
      await flushAsyncWork();
      expect(probeTcp).toHaveBeenCalledTimes(2000);
      expect(probeHttp).toHaveBeenCalledTimes(16);
      expect(peak).toBe(16);
      allowHttp.resolve();
      await flushAsyncWork();
      expect(probeHttp).toHaveBeenCalledTimes(2000);
      expect(peak).toBe(16);
      expect(active).toBe(0);
      expect((await manager.buildSnapshot(first))[0]?.endpoints).toHaveLength(1000);
      expect((await manager.buildSnapshot(second))[0]?.endpoints).toHaveLength(1000);
    } finally {
      allowTcp.resolve();
      allowHttp.resolve();
      await manager.disposeWorkspace(first.workspaceId);
      await manager.disposeWorkspace(second.workspaceId);
    }
  });

  it("backs off HTTP retries, discovers slow servers, and resets after disappearance", async () => {
    const directory = createWorkspaceDirectory("paseo-launch-probe-");
    const port = await getFreePort();
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: `${port}-${port}`, blockSize: 1 } },
        launches: { dev: { command: "./bin/dev" } },
      }),
    );
    let listening = true;
    let now = 1_000;
    const probeHttp = vi.fn().mockResolvedValue(false);
    const manager = createLaunchManager({
      terminalManager: createTerminalManager().manager,

      workspaceRuntimeEnvironment: new WorkspaceRuntimeEnvironmentService(),
      assertAutomationAllowed: async () => {},

      endpointProbe: { probeTcp: async () => listening, probeHttp },
      now: () => now,
      logger: pino({ level: "silent" }),
    });
    const context = {
      workspaceId: "ws",
      workspaceDirectory: directory,
      projectSlug: "app",
      branchName: "feature",
    };
    try {
      await manager.start(context, "dev");
      await flushAsyncWork();
      expect(probeHttp).toHaveBeenCalledExactlyOnceWith(port);
      expect((await manager.buildSnapshot(context))[0]?.endpoints).toEqual([
        expect.objectContaining({ port, protocol: "tcp" }),
      ]);
      manager.updateWorkspaceBranch(context.workspaceId, context.branchName);
      await flushAsyncWork();
      manager.updateWorkspaceBranch(context.workspaceId, context.branchName);
      await flushAsyncWork();
      expect(probeHttp).toHaveBeenCalledTimes(1);

      // Failed classifications retry at 5, 10, 20, 40, then at most 60 seconds.
      for (const [index, retryAt] of [6_000, 16_000, 36_000, 76_000, 136_000].entries()) {
        now = retryAt - 1;
        manager.updateWorkspaceBranch(context.workspaceId, context.branchName);
        await flushAsyncWork();
        expect(probeHttp).toHaveBeenCalledTimes(index + 1);
        now = retryAt;
        manager.updateWorkspaceBranch(context.workspaceId, context.branchName);
        await flushAsyncWork();
        expect(probeHttp).toHaveBeenCalledTimes(index + 2);
      }
      probeHttp.mockResolvedValue(true);
      now = 196_000;
      manager.updateWorkspaceBranch(context.workspaceId, context.branchName);
      await flushAsyncWork();
      expect(probeHttp).toHaveBeenCalledTimes(7);
      expect((await manager.buildSnapshot(context))[0]?.endpoints).toEqual([
        expect.objectContaining({ port, protocol: "http", proxyUrl: null }),
      ]);

      const httpEndpoints = (await manager.buildSnapshot(context))[0]?.endpoints;
      probeHttp.mockResolvedValue(false);
      manager.updateWorkspaceBranch(context.workspaceId, context.branchName);
      await flushAsyncWork();
      expect((await manager.buildSnapshot(context))[0]?.endpoints).toEqual(httpEndpoints);
      expect(probeHttp).toHaveBeenCalledTimes(7);

      listening = false;
      manager.updateWorkspaceBranch(context.workspaceId, context.branchName);
      await flushAsyncWork();
      expect((await manager.buildSnapshot(context))[0]?.endpoints).toEqual([]);
      listening = true;
      probeHttp.mockResolvedValue(true);
      manager.updateWorkspaceBranch(context.workspaceId, context.branchName);
      await flushAsyncWork();
      expect(probeHttp).toHaveBeenCalledTimes(8);
      expect((await manager.buildSnapshot(context))[0]?.endpoints).toEqual([
        expect.objectContaining({ port, protocol: "http", proxyUrl: null }),
      ]);
    } finally {
      await manager.disposeWorkspace(context.workspaceId);
    }
  });

  it("uses the latest branch when it discovers a launch endpoint after a rename", async () => {
    const directory = createWorkspaceDirectory("paseo-workspace-launch-branch-");
    const port = await getFreePort();
    writeFileSync(
      join(directory, "paseo.json"),
      JSON.stringify({
        worktree: { servicePorts: { range: `${port}-${port}`, blockSize: 1 } },
        launches: { dev: { command: "./bin/dev" } },
      }),
    );

    let portIsListening = false;
    const manager = createLaunchManager({
      terminalManager: createTerminalManager().manager,

      workspaceRuntimeEnvironment: new WorkspaceRuntimeEnvironmentService(),
      assertAutomationAllowed: async () => {},

      emitWorkspaceUpdates: async () => {},
      endpointProbe: {
        probeTcp: async (candidate) => candidate === port && portIsListening,
        probeHttp: async () => true,
      },
      logger: pino({ level: "silent" }),
    });
    const context = {
      workspaceId: "ws",
      workspaceDirectory: directory,
      projectSlug: "app",
      branchName: "feature/original",
    };

    try {
      await manager.start(context, "dev");
      await flushAsyncWork();
      portIsListening = true;
      manager.updateWorkspaceBranch(context.workspaceId, "feature/renamed");
      await flushAsyncWork();

      expect((await manager.buildSnapshot(context))[0]?.endpoints).toEqual([
        expect.objectContaining({
          port,
          hostname: "127.0.0.1",
          proxyUrl: null,
        }),
      ]);
    } finally {
      await manager.disposeWorkspace(context.workspaceId);
    }
  });
});

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function flushAsyncWork(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function createTerminalManager(
  managerOptions: {
    unavailableError?: Error;
    beforeKill?: (terminalId: string) => Promise<void>;
    afterCreate?: (terminal: TerminalSession) => Promise<void>;
    afterList?: () => Promise<void>;
  } = {},
): {
  manager: TerminalManager;
  created: Array<{
    id: string;
    env: Record<string, string> | undefined;
    name: string;
    retainOnExit: boolean;
    triggerExit: (exitCode: number | null) => void;
  }>;
  killed: string[];
  failNextCreate: () => void;
} {
  const sessions = new Map<string, TerminalSession>();
  const closingSessions = new Map<string, TerminalSession>();
  const created: Array<{
    id: string;
    env: Record<string, string> | undefined;
    name: string;
    retainOnExit: boolean;
    triggerExit: (exitCode: number | null) => void;
  }> = [];
  const killed: string[] = [];
  let nextId = 0;
  let failNextCreate = false;
  const unavailableError = managerOptions.unavailableError;
  const manager = {
    getUnavailableError: () => unavailableError ?? null,
    listDirectories: () =>
      Array.from(new Set(Array.from(sessions.values(), (session) => session.cwd))),
    createTerminal: async (options: {
      id?: string;
      cwd: string;
      workspaceId: string;
      name?: string;
      env?: Record<string, string>;
      retainOnExit?: boolean;
      workspaceLaunch?: WorkspaceLaunchTerminalMetadata;
      workspacePortBlock?: WorkspacePortBlockTerminalMetadata;
      workspaceServicePort?: number;
      workspaceScriptName?: string;
    }) => {
      if (failNextCreate) {
        failNextCreate = false;
        throw new Error("Failed to create terminal");
      }
      const id = options.id ?? `terminal-${++nextId}`;
      let exitListener: ((info: { exitCode: number | null }) => void) | null = null;
      let exitInfo: { exitCode: number | null } | null = null;
      const triggerExit = (exitCode: number | null) => {
        exitInfo = { exitCode };
        exitListener?.(exitInfo);
      };
      const terminal = {
        id,
        name: options.name ?? id,
        cwd: options.cwd,
        workspaceId: options.workspaceId,
        workspaceLaunch: options.workspaceLaunch,
        workspacePortBlock: options.workspacePortBlock,
        workspaceServicePort: options.workspaceServicePort,
        workspaceScriptName: options.workspaceScriptName,
        getState: () => ({ scrollback: [], grid: [[{ char: "$" }]] }),
        subscribe: () => () => {},
        onExit: (listener: (info: { exitCode: number | null }) => void) => {
          if (exitInfo) {
            queueMicrotask(() => listener(exitInfo!));
            return () => {};
          }
          exitListener = listener;
          return () => {
            exitListener = null;
          };
        },
        getExitInfo: () => exitInfo,
        hasOutput: () => true,
        send: vi.fn(),
      } as unknown as TerminalSession;
      sessions.set(id, terminal);
      created.push({
        id,
        env: options.env,
        name: terminal.name,
        retainOnExit: options.retainOnExit === true,
        triggerExit,
      });
      // Keep the exit callback with the fake terminal rather than exposing an
      // implementation-only method through the production interface.
      Object.assign(terminal, {
        __exit: () => triggerExit(0),
      });
      await managerOptions.afterCreate?.(terminal);
      return terminal;
    },
    getTerminals: async (cwd: string, options?: { workspaceId?: string }) => {
      if (unavailableError) throw unavailableError;
      const terminals = Array.from(sessions.values()).filter(
        (session) =>
          session.cwd === cwd &&
          (options?.workspaceId === undefined || session.workspaceId === options.workspaceId),
      );
      await managerOptions.afterList?.();
      return terminals;
    },
    getTerminal: (id: string) => sessions.get(id),
    getClosingTerminals: () => Array.from(closingSessions.values()),
    killTerminal: (id: string) => {
      const session = sessions.get(id);
      if (session) closingSessions.set(id, session);
      sessions.delete(id);
    },
    killTerminalAndWait: async (id: string, options?: { preserveSession?: boolean }) => {
      killed.push(id);
      await managerOptions.beforeKill?.(id);
      const terminal = (sessions.get(id) ?? closingSessions.get(id)) as
        | (TerminalSession & { __exit?: () => void })
        | undefined;
      terminal?.__exit?.();
      if (!options?.preserveSession) {
        sessions.delete(id);
        closingSessions.delete(id);
      }
    },
  } as unknown as TerminalManager;
  return {
    manager,
    created,
    killed,
    failNextCreate: () => {
      failNextCreate = true;
    },
  };
}

async function getFreePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to obtain free TCP port");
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
  return address.port;
}

async function readTcpMessage(port: number): Promise<string> {
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.once("error", reject);
    socket.once("timeout", () => {
      socket.destroy();
      reject(new Error(`Timed out reading launch listener on port ${port}`));
    });
    socket.setTimeout(500);
  });
}

async function getFreePortBlock(count: number): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const base = await getFreePort();
    if (base + count - 1 > 65_535) {
      continue;
    }
    const reservations = Array.from({ length: count }, () => net.createServer());
    try {
      await Promise.all(reservations.map((server, offset) => listen(server, base + offset)));
      return base;
    } catch {
      // A neighboring port became busy while choosing the block. Try again.
    } finally {
      await Promise.all(reservations.map((server) => close(server)));
    }
  }
  throw new Error(`Failed to find ${count} adjacent free ports`);
}

async function listen(server: net.Server, port: number, host = "127.0.0.1"): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
}

async function close(server: net.Server): Promise<void> {
  if (!server.listening) return;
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

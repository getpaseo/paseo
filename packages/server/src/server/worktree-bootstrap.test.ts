import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import { execFileSync } from "child_process";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createServer } from "node:net";
import { promisify } from "node:util";
import {
  buildWorktreeSetupDetail,
  runWorktreeAutoTerminals,
  spawnWorkspaceScript,
} from "./worktree-bootstrap.js";
import { buildServiceTunnelExposureId } from "./tunnels/index.js";
import { TunnelManager } from "./tunnels/index.js";
import {
  ensureWorkspaceServicePortPlan,
  getAllReservedWorkspaceServicePorts,
  releaseWorkspaceServicePortPlan,
} from "./workspace-service-port-registry.js";
import { WorkspaceRuntimeEnvironmentService } from "./workspace-runtime-environment.js";
import { createTestProjectConfigStore } from "../test-utils/project-config-store.js";
import { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import {
  createWorktree as createWorktreePrimitive,
  type WorktreeConfig,
  resolveWorktreeRuntimeEnv,
} from "../utils/worktree.js";
import type { TerminalManager } from "../terminal/terminal-manager.js";
import type { TerminalSession } from "../terminal/terminal.js";

interface CreateAgentWorktreeTestOptions {
  cwd: string;
  branchName: string;
  baseBranch: string;
  worktreeSlug: string;
  paseoHome?: string;
}

interface CreateAgentWorktreeTestResult {
  worktree: WorktreeConfig;
  shouldBootstrap: boolean;
}

async function cleanupTerminalManager(terminalManager: TerminalManager): Promise<void> {
  const terminalsByCwd = await Promise.all(
    terminalManager.listDirectories().map((cwd) => terminalManager.getTerminals(cwd)),
  );
  const terminals = terminalsByCwd.flat();
  await Promise.all(terminals.map((terminal) => killTerminal(terminalManager, terminal)));
  terminalManager.killAll();
}

function killTerminal(terminalManager: TerminalManager, terminal: TerminalSession): Promise<void> {
  return terminalManager.killTerminalAndWait(terminal.id, {
    gracefulTimeoutMs: 100,
    forceTimeoutMs: 100,
  });
}

async function createBootstrapWorktreeForTest(
  options: CreateAgentWorktreeTestOptions,
): Promise<CreateAgentWorktreeTestResult> {
  const worktree = await createWorktreePrimitive({
    cwd: options.cwd,
    worktreeSlug: options.worktreeSlug,
    source: {
      kind: "branch-off",
      baseBranch: options.baseBranch,
      branchName: options.branchName,
    },

    paseoHome: options.paseoHome,
  });
  return { worktree, shouldBootstrap: true };
}

describe("workspace setup detail", () => {
  it("serializes output only in command logs while retaining the legacy string field", () => {
    const detail = buildWorktreeSetupDetail({
      worktree: { worktreePath: "/workspace", branchName: "feature" },
      results: [
        {
          command: "echo ready",
          cwd: "/workspace",
          stdout: "ready\n",
          stderr: "",
          exitCode: 0,
          durationMs: 10,
        },
      ],
    });
    const serialized = JSON.stringify(detail);
    expect(JSON.parse(serialized)).toMatchObject({
      log: "",
      commands: [{ log: "ready\n", status: "completed", exitCode: 0 }],
    });
    expect(serialized.split("ready\\n")).toHaveLength(2);
  });
  it("retains bounded per-command output and truncation without an aggregate copy", () => {
    const detail = buildWorktreeSetupDetail({
      worktree: { worktreePath: "/workspace", branchName: "feature" },
      results: [
        {
          command: "large-output",
          cwd: "/workspace",
          stdout: "prefix-" + "x".repeat(100000) + "-suffix",
          stderr: "",
          exitCode: 0,
          durationMs: 10,
        },
      ],
    });
    expect(detail.log).toBe("");
    expect(detail.truncated).toBe(true);
    expect(detail.commands[0]?.log).toContain("prefix-");
    expect(detail.commands[0]?.log).toContain("-suffix");
    expect(detail.commands[0]?.log).toContain("...<output truncated in the middle>...");
    expect(Buffer.byteLength(detail.commands[0]!.log)).toBeLessThanOrEqual(64 * 1024);
  });
});

describe("runWorktreeAutoTerminals", () => {
  let tempDir: string;
  let repoDir: string;
  let paseoHome: string;
  let realTerminalManagers: TerminalManager[];

  beforeEach(() => {
    realTerminalManagers = [];
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "worktree-bootstrap-test-")));
    repoDir = join(tempDir, "repo");
    paseoHome = join(tempDir, "paseo-home");

    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "pipe" });
    writeFileSync(join(repoDir, "file.txt"), "hello\n");
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "initial"], {
      cwd: repoDir,
      stdio: "pipe",
    });
  });

  afterEach(async () => {
    await Promise.all(realTerminalManagers.map(cleanupTerminalManager));
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("waits for terminal output before sending bootstrap commands", async () => {
    writeFileSync(
      join(repoDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          terminals: [
            {
              name: "Ready Terminal",
              command: "echo ready",
            },
          ],
        },
      }),
    );
    execFileSync("git", ["add", "paseo.json"], { cwd: repoDir, stdio: "pipe" });
    execFileSync(
      "git",
      ["-c", "commit.gpgsign=false", "commit", "-m", "add terminal bootstrap config"],
      {
        cwd: repoDir,
        stdio: "pipe",
      },
    );

    const worktreeBootstrap = await createBootstrapWorktreeForTest({
      cwd: repoDir,
      branchName: "feature-terminal-readiness",
      baseBranch: "main",
      worktreeSlug: "feature-terminal-readiness",
      paseoHome,
    });

    let readyAt = 0;
    let sendAt = 0;
    let outputListener: ((chunk: { data: string }) => void) | null = null;

    await runWorktreeAutoTerminals({
      workspaceId: "ws-terminal-readiness",
      worktree: worktreeBootstrap.worktree,
      workspaceCwd: worktreeBootstrap.worktree.worktreePath,
      runtimeEnv: await resolveWorktreeRuntimeEnv(worktreeBootstrap.worktree),
      projectConfigStore: createTestProjectConfigStore(),
      terminalManager: {
        async getTerminals() {
          return [];
        },
        async createTerminal(options) {
          setTimeout(() => {
            readyAt = Date.now();
            outputListener?.({ data: "$ " });
          }, 25);
          return {
            id: "term-ready",
            name: options.name ?? "Terminal",
            cwd: options.cwd,
            send: () => {
              sendAt = Date.now();
            },
            subscribe: (listener) => {
              outputListener = (chunk) => listener({ type: "output", data: chunk.data });
              return () => {
                outputListener = null;
              };
            },
            onExit: () => () => {},
            onCommandFinished: () => () => {},
            onTitleChange: () => () => {},
            getSize: () => ({ rows: 0, cols: 0 }),
            getTitle: () => undefined,
            getExitInfo: () => null,
            hasOutput: () => false,

            kill: () => {},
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
      },
    });

    expect(readyAt).toBeGreaterThan(0);
    expect(sendAt).toBeGreaterThan(0);
    expect(sendAt).toBeGreaterThanOrEqual(readyAt);
  });

  interface CreateTerminalCall {
    cwd: string;
    workspaceId?: string;
    name?: string;
    title?: string;
    env?: Record<string, string>;
    workspacePortBlock?: TerminalSession["workspacePortBlock"];
    workspaceServicePort?: number;
    workspaceScriptName?: string;
  }

  interface StubTerminalRecord {
    id: string;
    triggerExit: (exitCode: number) => void;
    triggerCommandFinished: (exitCode: number) => void;
    sentInputs: string[];
  }

  function createStubTerminalManager(
    createTerminalCalls: CreateTerminalCall[],
    terminalRecords: StubTerminalRecord[] = [],
  ): TerminalManager {
    let terminalCounter = 0;
    const sessionsById = new Map<string, TerminalSession>();

    return {
      async getTerminals() {
        return [];
      },
      async createTerminal(options: CreateTerminalCall): Promise<TerminalSession> {
        createTerminalCalls.push(options);
        terminalCounter += 1;
        const terminalId = `term-${terminalCounter}`;
        let exitHandler: ((info: { exitCode: number | null }) => void) | null = null;
        let commandFinishedHandler: ((info: { exitCode: number | null }) => void) | null = null;
        const sentInputs: string[] = [];
        terminalRecords.push({
          id: terminalId,
          sentInputs,
          triggerCommandFinished: (exitCode) => {
            commandFinishedHandler?.({ exitCode });
          },
          triggerExit: (exitCode) => {
            if (exitHandler) {
              exitHandler({ exitCode });
            }
          },
        });

        const session: TerminalSession = {
          id: terminalId,
          name: options.name ?? "Terminal",
          cwd: options.cwd,
          workspaceId: options.workspaceId,
          workspacePortBlock: options.workspacePortBlock,
          workspaceServicePort: options.workspaceServicePort,
          workspaceScriptName: options.workspaceScriptName,
          send: (message) => {
            if (message.type === "input") {
              sentInputs.push(message.data);
            }
          },
          subscribe: () => () => {},
          onExit: (handler) => {
            exitHandler = handler;
            return () => {
              if (exitHandler === handler) {
                exitHandler = null;
              }
            };
          },
          onCommandFinished: (handler) => {
            commandFinishedHandler = handler;
            return () => {
              if (commandFinishedHandler === handler) {
                commandFinishedHandler = null;
              }
            };
          },
          hasOutput: () => true,

          kill: () => {},
          onTitleChange: () => () => {},
          onActivityChange: () => () => {},
          getSize: () => ({ rows: 1, cols: 1 }),
          getTitle: () => undefined,
          getActivity: () => null,
          setActivity: () => {},
          getExitInfo: () => null,
          killAndWait: async () => {},
        };
        sessionsById.set(terminalId, session);
        return session;
      },
      registerCwdEnv() {},
      getTerminal(id) {
        return sessionsById.get(id);
      },
      async getTerminalState() {
        return null;
      },
      async setTerminalTitle() {
        return false;
      },
      async setTerminalActivity() {
        return false;
      },
      killTerminal() {},
      async killTerminalAndWait() {},
      async captureTerminal() {
        return { lines: [], totalLines: 0 };
      },
      listDirectories() {
        return [];
      },
      killAll() {},
      subscribeTerminalsChanged() {
        return () => {};
      },
      subscribeTerminalActivity() {
        return () => {};
      },
    };
  }

  function assertServiceTerminalCallSelfEnv(params: {
    createTerminalCalls: CreateTerminalCall[];
    terminalRecords: StubTerminalRecord[];
    repoDir: string;
  }): void {
    const { createTerminalCalls, terminalRecords, repoDir: testRepoDir } = params;
    expect(createTerminalCalls).toHaveLength(1);
    expect(createTerminalCalls[0]?.cwd).toBe(testRepoDir);
    expect(createTerminalCalls[0]?.name).toBe("api");
    expect(createTerminalCalls[0]?.workspaceScriptName).toBe("api");
    expect(terminalRecords[0]?.sentInputs).toEqual(["npm run api\r"]);
    expect(createTerminalCalls[0]?.env).not.toHaveProperty("PORT");
    const apiPort = createTerminalCalls[0]?.env?.PASEO_PORT;
    expect(apiPort).toEqual(expect.stringMatching(/^\d+$/));
    expect(createTerminalCalls[0]?.workspaceServicePort).toBe(Number(apiPort));
    expect(createTerminalCalls[0]?.env?.HOST).toBe("127.0.0.1");
    expect(createTerminalCalls[0]?.env?.PASEO_URL).toBe(`http://localhost:${apiPort}`);
    expect(createTerminalCalls[0]?.env?.PASEO_SERVICE_API_PORT).toBe(apiPort);
    expect(createTerminalCalls[0]?.env?.PASEO_SERVICE_API_URL).toBe(`http://localhost:${apiPort}`);
  }

  async function assertServiceTerminalCallPeerEnv(params: {
    createTerminalCalls: CreateTerminalCall[];
    repoDir: string;
  }): Promise<void> {
    const { createTerminalCalls, repoDir: testRepoDir } = params;
    const plannedPorts = await ensureWorkspaceServicePortPlan({
      workspaceId: testRepoDir,
      services: [{ scriptName: "api" }, { scriptName: "app-server" }],
      allocatePort: async () => {
        throw new Error("Peer env test should reuse the existing service port plan");
      },
    });
    const plannedAppServerPort = plannedPorts.get("app-server");
    if (plannedAppServerPort === undefined) {
      throw new Error("Expected app-server to be present in the service port plan");
    }
    expect(createTerminalCalls[0]?.env?.PASEO_SERVICE_APP_SERVER_PORT).toBe(
      String(plannedAppServerPort),
    );
    expect(createTerminalCalls[0]?.env?.PASEO_SERVICE_APP_SERVER_URL).toBe(
      `http://localhost:${plannedAppServerPort}`,
    );
  }

  async function assertServiceTerminalCallEnv(params: {
    createTerminalCalls: CreateTerminalCall[];
    terminalRecords: StubTerminalRecord[];
    repoDir: string;
  }): Promise<void> {
    assertServiceTerminalCallSelfEnv(params);
    await assertServiceTerminalCallPeerEnv({
      createTerminalCalls: params.createTerminalCalls,
      repoDir: params.repoDir,
    });
  }

  function commitPaseoConfig(config: Record<string, unknown>, message = "add script config"): void {
    writeFileSync(join(repoDir, "paseo.json"), JSON.stringify(config));
    execFileSync("git", ["add", "paseo.json"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", message], {
      cwd: repoDir,
      stdio: "pipe",
    });
  }

  function commitPaseoScripts(
    scripts: Record<string, { command: string; type?: "script" | "service" }>,
    message = "add script config",
  ): void {
    commitPaseoConfig({ scripts }, message);
  }

  it("spawns plain scripts in persistent shell terminals without env injection or routes", async () => {
    commitPaseoScripts({
      web: {
        command: "npm run dev",
      },
    });

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const createTerminalCalls: CreateTerminalCall[] = [];
    const terminalRecords: StubTerminalRecord[] = [];

    const result = await spawnWorkspaceScript({
      repoRoot: repoDir,
      workspaceId: repoDir,
      branchName: "feature-socket-service",
      scriptName: "web",
      runtimeStore,
      projectConfigStore: createTestProjectConfigStore(),
      terminalManager: createStubTerminalManager(createTerminalCalls, terminalRecords),
    });

    expect(result).toBeDefined();
    expect(createTerminalCalls).toHaveLength(1);
    expect(createTerminalCalls[0]?.cwd).toBe(repoDir);
    expect(createTerminalCalls[0]?.name).toBe("web");
    expect(createTerminalCalls[0]?.title).toBe("web");
    expect(createTerminalCalls[0]?.env).toBeUndefined();
    expect(terminalRecords[0]?.sentInputs).toEqual(["npm run dev\r"]);
    expect(runtimeStore.get({ workspaceId: repoDir, scriptName: "web" })).toMatchObject({
      type: "script",
      lifecycle: "running",
      exitCode: null,
      terminalId: "term-1",
      port: null,
    });
  });

  it.each(["script", "service"] as const)(
    "rejects an unavailable worker before a %s leases any ports",
    async (type) => {
      commitPaseoConfig({
        worktree: { servicePorts: { range: "43000-43003", blockSize: 4 } },
        scripts: { dev: { type, command: "npm run dev" } },
      });
      const workspaceId = "unavailable-script-worker";
      const runtimeStore = new WorkspaceScriptRuntimeStore();
      const createTerminalCalls: CreateTerminalCall[] = [];
      const unavailable = new Error("Terminals are held by a newer Paseo");
      const terminalManager = {
        ...createStubTerminalManager(createTerminalCalls),
        getUnavailableError: () => unavailable,
      };
      const environment = new WorkspaceRuntimeEnvironmentService({
        random: () => 0,
        checkPortAvailable: async () => true,
      });
      await expect(
        spawnWorkspaceScript({
          projectConfigStore: createTestProjectConfigStore(),
          repoRoot: repoDir,
          workspaceId,
          branchName: null,
          scriptName: "dev",
          runtimeStore,
          terminalManager,
          workspaceRuntimeEnvironment: environment,
        }),
      ).rejects.toThrow(unavailable);
      expect(environment.get(workspaceId)).toBeNull();
      expect(getAllReservedWorkspaceServicePorts()).toEqual(new Set());
      expect(createTerminalCalls).toEqual([]);
      expect(runtimeStore.listForWorkspace(workspaceId)).toEqual([]);
    },
  );

  it("injects the shared workspace runtime environment into plain scripts", async () => {
    commitPaseoConfig({
      worktree: {
        servicePorts: { range: "21000-21099", blockSize: 100 },
      },
      scripts: {
        compose: {
          command: "docker compose ps",
        },
      },
    });

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const createTerminalCalls: CreateTerminalCall[] = [];
    const terminalRecords: StubTerminalRecord[] = [];
    const ensure = vi.fn().mockResolvedValue({
      portBase: 21000,
      portEnd: 21099,
      portCount: 100,
      composeProjectName: "paseo_workspace",
      env: {
        PASEO_WORKSPACE_ID: "workspace-runtime-env",
        PASEO_PORT_BASE: "21000",
        PASEO_PORT_END: "21099",
        PASEO_PORT_COUNT: "100",
        PASEO_COMPOSE_PROJECT_NAME: "paseo_workspace",
        COMPOSE_PROJECT_NAME: "paseo_workspace",
      },
      reservedPorts: new Set([21000]),
    });

    await spawnWorkspaceScript({
      projectConfigStore: createTestProjectConfigStore(),
      repoRoot: repoDir,
      workspaceId: "workspace-runtime-env",
      branchName: "feature-runtime-env",
      scriptName: "compose",
      runtimeStore,
      terminalManager: createStubTerminalManager(createTerminalCalls, terminalRecords),
      workspaceRuntimeEnvironment: { ensure },
    });

    expect(ensure).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "workspace-runtime-env",
        cwd: repoDir,
        branchName: "feature-runtime-env",
        allocation: { range: "21000-21099", blockSize: 100 },
        excludedPorts: expect.any(Function),
      }),
    );
    const ensureInput = ensure.mock.calls[0]?.[0] as {
      excludedPorts: () => ReadonlySet<number>;
    };
    expect(ensureInput.excludedPorts()).toEqual(new Set());
    expect(createTerminalCalls[0]?.env).toMatchObject({
      PASEO_PORT_BASE: "21000",
      PASEO_PORT_END: "21099",
      PASEO_PORT_COUNT: "100",
      PASEO_COMPOSE_PROJECT_NAME: "paseo_workspace",
      COMPOSE_PROJECT_NAME: "paseo_workspace",
    });
    expect(createTerminalCalls[0]?.workspacePortBlock).toEqual({ portBase: 21000, portCount: 100 });
    expect(createTerminalCalls[0]?.workspaceScriptName).toBe("compose");
  });

  it("keeps legacy service port allocation when no workspace block is configured", async () => {
    commitPaseoConfig({
      worktree: {
        servicePorts: { range: "3000-3001" },
      },
      scripts: {
        compose: {
          command: "docker compose ps",
        },
        api: {
          type: "service",
          command: "npm run api",
          port: 39123,
        },
      },
    });

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const createTerminalCalls: CreateTerminalCall[] = [];
    let ensureCalls = 0;
    const workspaceRuntimeEnvironment = {
      ensure: async () => {
        ensureCalls += 1;
        throw new Error("Legacy scripts must not request a workspace port block");
      },
    };

    await spawnWorkspaceScript({
      projectConfigStore: createTestProjectConfigStore(),
      repoRoot: repoDir,
      workspaceId: "workspace-legacy-service-ports",
      branchName: "feature-legacy-service-ports",
      scriptName: "compose",
      runtimeStore,
      terminalManager: createStubTerminalManager(createTerminalCalls),
      workspaceRuntimeEnvironment,
    });
    await spawnWorkspaceScript({
      projectConfigStore: createTestProjectConfigStore(),
      repoRoot: repoDir,
      workspaceId: "workspace-legacy-service-ports",
      branchName: "feature-legacy-service-ports",
      scriptName: "api",
      runtimeStore,
      terminalManager: createStubTerminalManager(createTerminalCalls),
      workspaceRuntimeEnvironment,
    });

    expect(ensureCalls).toBe(0);
    expect(createTerminalCalls[0]?.env).toBeUndefined();
    expect(createTerminalCalls[1]?.env).toMatchObject({ PASEO_PORT: "39123" });
    expect(createTerminalCalls[1]?.env?.PASEO_PORT_BASE).toBeUndefined();
    expect(createTerminalCalls[1]?.env?.COMPOSE_PROJECT_NAME).toBeUndefined();
  });

  it.each(["service", "script"] as const)(
    "honors the port hook before allocating a workspace block for a %s",
    async (type) => {
      commitPaseoConfig({
        worktree: { servicePorts: { portScript: "allocate-ports", blockSize: 4 } },
        scripts: { dev: { type, command: "npm run dev" } },
      });
      const workspaceId = "workspace-hook-" + type;
      const environment = new WorkspaceRuntimeEnvironmentService();
      const calls: CreateTerminalCall[] = [];
      const seen: string[] = [];
      await expect(
        spawnWorkspaceScript({
          workspaceId,
          repoRoot: repoDir,
          branchName: null,
          scriptName: "dev",
          projectConfigStore: createTestProjectConfigStore(),
          terminalManager: createStubTerminalManager(calls),
          runtimeStore: new WorkspaceScriptRuntimeStore(),
          workspaceRuntimeEnvironment: environment,
          prepareCommand: async ({ env }) => {
            seen.push(env.PASEO_SCRIPTNAME);
            throw new Error("port policy refused");
          },
        }),
      ).rejects.toThrow("port policy refused");
      expect(seen).toEqual(["@workspace"]);
      expect(environment.get(workspaceId)).toBeNull();
      expect(calls).toEqual([]);
    },
  );

  it("keeps service allocation outside active launch blocks", async () => {
    const reservedPort = 45_678;
    const isWindows = process.platform === "win32";
    const portScript = join(repoDir, isWindows ? "portmake.cmd" : "portmake");
    writeFileSync(
      portScript,
      isWindows ? `@echo off\r\necho ${reservedPort}\r\n` : `#!/bin/sh\necho ${reservedPort}\n`,
    );
    chmodSync(portScript, 0o755);
    commitPaseoConfig({
      worktree: {
        servicePorts: { portScript },
      },
      scripts: {
        api: {
          type: "service",
          command: "npm run api",
        },
      },
    });

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const createTerminalCalls: CreateTerminalCall[] = [];
    const workspaceRuntimeEnvironment = {
      ensure: async () => {
        throw new Error("Legacy service scripts must not request a workspace port block");
      },
      getReservedPorts: () => new Set([reservedPort]),
    };

    await expect(
      spawnWorkspaceScript({
        projectConfigStore: createTestProjectConfigStore(),
        repoRoot: repoDir,
        workspaceId: "workspace-service-after-launch",
        branchName: "feature-service-after-launch",
        scriptName: "api",
        runtimeStore,
        terminalManager: createStubTerminalManager(createTerminalCalls),
        workspaceRuntimeEnvironment,
      }),
    ).rejects.toThrow(`returned reserved port ${reservedPort}`);
    expect(createTerminalCalls).toEqual([]);
  });

  it.each([
    { allocation: "dynamic", port: undefined },
    { allocation: "explicit", port: 43_000 },
  ])("excludes superseded $allocation services from port and peer planning", async ({ port }) => {
    commitPaseoConfig({
      worktree: { servicePorts: { range: "43000-43004", blockSize: 4 } },
      scripts: {
        dev: { type: "service", command: "./bin/legacy-dev", port },
        api: { type: "service", command: "./bin/api", port: 43_004 },
      },
    });
    const createTerminalCalls: CreateTerminalCall[] = [];
    const workspaceRuntimeEnvironment = new WorkspaceRuntimeEnvironmentService({
      random: () => 0,
      checkPortAvailable: async () => true,
    });

    const result = await spawnWorkspaceScript({
      projectConfigStore: createTestProjectConfigStore(),
      repoRoot: repoDir,
      workspaceId: repoDir,
      branchName: "feature-superseded-service",
      scriptName: "api",
      suppressedScriptNames: new Set(["dev"]),
      runtimeStore: new WorkspaceScriptRuntimeStore(),
      terminalManager: createStubTerminalManager(createTerminalCalls),
      workspaceRuntimeEnvironment,
    });

    expect(result.port).toBe(43_004);
    expect(createTerminalCalls).toHaveLength(1);
    expect(createTerminalCalls[0]?.env).toMatchObject({
      PASEO_PORT_BASE: "43000",
      PASEO_PORT_END: "43003",
      PASEO_PORT: "43004",
      PASEO_SERVICE_API_PORT: "43004",
    });
    expect(createTerminalCalls[0]?.env).not.toHaveProperty("PASEO_SERVICE_DEV_PORT");
    expect(createTerminalCalls[0]?.env).not.toHaveProperty("PASEO_SERVICE_DEV_URL");
  });

  it("releases an idle suppressed service lease before legacy per-service allocation", async () => {
    const workspaceId = repoDir;
    commitPaseoConfig({
      worktree: { servicePorts: { range: "43000-43000" } },
      scripts: {
        dev: { type: "service", command: "./bin/legacy-dev" },
        api: { type: "service", command: "./bin/api" },
      },
    });
    await ensureWorkspaceServicePortPlan({
      workspaceId,
      services: [{ scriptName: "dev" }],
      allocatePort: async () => 43_000,
    });
    onTestFinished(() => releaseWorkspaceServicePortPlan(workspaceId));
    expect(getAllReservedWorkspaceServicePorts().has(43_000)).toBe(true);

    const createTerminalCalls: CreateTerminalCall[] = [];
    const result = await spawnWorkspaceScript({
      projectConfigStore: createTestProjectConfigStore(),
      repoRoot: repoDir,
      workspaceId,
      branchName: "feature-superseded-service",
      scriptName: "api",
      suppressedScriptNames: new Set(["dev"]),
      runtimeStore: new WorkspaceScriptRuntimeStore(),
      terminalManager: createStubTerminalManager(createTerminalCalls),
    });

    expect(result.port).toBe(43_000);
    expect(createTerminalCalls[0]?.env).toMatchObject({ PASEO_PORT: "43000" });
    expect(createTerminalCalls[0]?.env).not.toHaveProperty("PASEO_SERVICE_DEV_PORT");
    const plan = await ensureWorkspaceServicePortPlan({
      workspaceId,
      services: [],
      allocatePort: async () => {
        throw new Error("Reading the existing plan must not allocate");
      },
    });
    expect(plan).toEqual(new Map([["api", 43_000]]));
  });

  it("releases an idle suppressed service lease before allocating a script block", async () => {
    const workspaceId = "workspace-script-superseded-idle-service";
    commitPaseoConfig({
      worktree: { servicePorts: { range: "43000-43003", blockSize: 4 } },
      scripts: {
        dev: { type: "service", command: "./bin/legacy-dev", port: 43_000 },
        inspect: { command: "docker compose ps" },
      },
    });
    await ensureWorkspaceServicePortPlan({
      workspaceId,
      services: [{ scriptName: "dev", port: 43_000 }],
      allocatePort: async () => 43_000,
    });
    const createTerminalCalls: CreateTerminalCall[] = [];
    const workspaceRuntimeEnvironment = new WorkspaceRuntimeEnvironmentService({
      random: () => 0,
      checkPortAvailable: async () => true,
    });
    try {
      await spawnWorkspaceScript({
        projectConfigStore: createTestProjectConfigStore(),
        repoRoot: repoDir,
        workspaceId,
        branchName: "feature-superseded-service",
        scriptName: "inspect",
        suppressedScriptNames: new Set(["dev"]),
        runtimeStore: new WorkspaceScriptRuntimeStore(),
        terminalManager: createStubTerminalManager(createTerminalCalls),
        workspaceRuntimeEnvironment,
      });
      expect(createTerminalCalls).toHaveLength(1);
      expect(createTerminalCalls[0]?.env).toMatchObject({
        PASEO_PORT_BASE: "43000",
        PASEO_PORT_END: "43003",
      });
      expect(getAllReservedWorkspaceServicePorts().has(43_000)).toBe(false);
    } finally {
      workspaceRuntimeEnvironment.release(workspaceId);
      releaseWorkspaceServicePortPlan(workspaceId);
    }
  });

  it.each([
    {
      owner: "running",
      lifecycle: "running" as const,
      closingTerminals: (_terminal: TerminalSession) => [],
    },
    {
      owner: "closing",
      lifecycle: "stopped" as const,
      closingTerminals: (terminal: TerminalSession) => [terminal],
    },
    {
      owner: "surviving",
      lifecycle: null,
      closingTerminals: (_terminal: TerminalSession) => [],
    },
  ])(
    "preserves a $owner suppressed service lease during script block allocation",
    async ({ owner, lifecycle, closingTerminals }) => {
      const workspaceId = `workspace-script-superseded-${owner}-service`;
      commitPaseoConfig({
        worktree: { servicePorts: { range: "43000-43003", blockSize: 4 } },
        scripts: {
          dev: { type: "service", command: "./bin/legacy-dev", port: 43_000 },
          inspect: { command: "docker compose ps" },
        },
      });
      if (lifecycle)
        await ensureWorkspaceServicePortPlan({
          workspaceId,
          services: [{ scriptName: "dev", port: 43_000 }],
          allocatePort: async () => 43_000,
        });
      const createTerminalCalls: CreateTerminalCall[] = [];
      const terminalManager = createStubTerminalManager(createTerminalCalls);
      const terminal = await terminalManager.createTerminal({
        cwd: repoDir,
        workspaceId,
        name: "dev",
        workspaceScriptName: "dev",
      });
      terminalManager.getClosingTerminals = () => closingTerminals(terminal);
      if (owner === "surviving") {
        terminalManager.listDirectories = () => [repoDir];
        terminalManager.getTerminals = async () => [terminal];
      }
      const runtimeStore = new WorkspaceScriptRuntimeStore();
      if (lifecycle)
        runtimeStore.set({
          workspaceId,
          scriptName: "dev",
          type: "service",
          lifecycle,
          terminalId: terminal.id,
          exitCode: null,
        });
      const workspaceRuntimeEnvironment = new WorkspaceRuntimeEnvironmentService({
        random: () => 0,
        checkPortAvailable: async () => true,
      });
      try {
        await expect(
          spawnWorkspaceScript({
            projectConfigStore: createTestProjectConfigStore(),
            repoRoot: repoDir,
            workspaceId,
            branchName: "feature-superseded-service",
            scriptName: "inspect",
            suppressedScriptNames: new Set(["dev"]),
            runtimeStore,
            terminalManager,
            workspaceRuntimeEnvironment,
          }),
        ).rejects.toThrow("No available workspace port block in configured range 43000-43003");
        expect(createTerminalCalls).toHaveLength(1);
        expect(createTerminalCalls[0]?.name).toBe("dev");
        expect(getAllReservedWorkspaceServicePorts().has(43_000)).toBe(lifecycle !== null);
        expect(workspaceRuntimeEnvironment.get(workspaceId)).toBe(null);
      } finally {
        workspaceRuntimeEnvironment.release(workspaceId);
        releaseWorkspaceServicePortPlan(workspaceId);
      }
    },
  );

  it("rejects an explicit service port reserved by an active launch block", async () => {
    const reservedPort = 45_678;
    commitPaseoConfig({
      scripts: {
        api: {
          type: "service",
          command: "npm run api",
          port: reservedPort,
        },
      },
    });

    const createTerminalCalls: CreateTerminalCall[] = [];
    const workspaceRuntimeEnvironment = {
      ensure: async () => {
        throw new Error("Legacy service scripts must not request a workspace port block");
      },
      getReservedPorts: () => new Set([reservedPort]),
    };

    await expect(
      spawnWorkspaceScript({
        projectConfigStore: createTestProjectConfigStore(),
        repoRoot: repoDir,
        workspaceId: "workspace-explicit-service-after-launch",
        branchName: "feature-explicit-service-after-launch",
        scriptName: "api",
        runtimeStore: new WorkspaceScriptRuntimeStore(),
        terminalManager: createStubTerminalManager(createTerminalCalls),
        workspaceRuntimeEnvironment,
      }),
    ).rejects.toThrow(
      `Service 'api' has a port reserved by a workspace runtime block: ${reservedPort}`,
    );
    expect(createTerminalCalls).toEqual([]);
  });

  it("keeps script port blocks outside planned service leases", async () => {
    const plannedServicePort = 44_000;
    commitPaseoConfig({
      worktree: {
        servicePorts: { range: "44000-44200", blockSize: 100 },
      },
      scripts: {
        compose: {
          command: "docker compose ps",
        },
      },
    });

    const serviceWorkspaceId = "workspace-script-block-planned-service";
    await ensureWorkspaceServicePortPlan({
      workspaceId: serviceWorkspaceId,
      services: [{ scriptName: "api" }],
      allocatePort: async () => plannedServicePort,
    });
    const runtimeEnvironment = new WorkspaceRuntimeEnvironmentService({
      random: () => 0,
      checkPortAvailable: async () => true,
    });
    const workspaceId = "workspace-script-block";
    const createTerminalCalls: CreateTerminalCall[] = [];

    try {
      await spawnWorkspaceScript({
        projectConfigStore: createTestProjectConfigStore(),
        repoRoot: repoDir,
        workspaceId,
        branchName: "feature-script-block",
        scriptName: "compose",
        runtimeStore: new WorkspaceScriptRuntimeStore(),
        terminalManager: createStubTerminalManager(createTerminalCalls),
        workspaceRuntimeEnvironment: runtimeEnvironment,
      });

      expect(createTerminalCalls[0]?.env).toMatchObject({
        PASEO_PORT_BASE: String(plannedServicePort + 1),
        PASEO_PORT_END: String(plannedServicePort + 100),
      });
    } finally {
      runtimeEnvironment.release(workspaceId);
      releaseWorkspaceServicePortPlan(serviceWorkspaceId);
    }
  });

  it("records plain script exit codes from shell command completion without terminal exit", async () => {
    commitPaseoScripts(
      {
        typecheck: {
          command: 'node -e "process.exit(7)"',
        },
      },
      "add one-off script config",
    );

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const createTerminalCalls: CreateTerminalCall[] = [];
    const terminalRecords: StubTerminalRecord[] = [];
    const terminalManager = createStubTerminalManager(createTerminalCalls, terminalRecords);

    const result = await spawnWorkspaceScript({
      repoRoot: repoDir,
      workspaceId: repoDir,
      branchName: "feature-script-exit",
      scriptName: "typecheck",
      runtimeStore,
      projectConfigStore: createTestProjectConfigStore(),
      terminalManager,
    });

    expect(createTerminalCalls).toHaveLength(1);
    terminalRecords[0]?.triggerCommandFinished(7);
    expect(runtimeStore.get({ workspaceId: repoDir, scriptName: "typecheck" })).toMatchObject({
      type: "script",
      lifecycle: "stopped",
      terminalId: result.terminalId,
      exitCode: 7,
    });
    expect(terminalRecords[0]?.sentInputs).toEqual(['node -e "process.exit(7)"\r']);
  });

  it.each([
    { portBlockSize: 4, servicePorts: { range: "42000-42003" } },
    { servicePorts: { range: "42000-42003", blockSize: 4 } },
  ])("recreates a stopped shell when its workspace block is enabled: %j", async (worktree) => {
    commitPaseoConfig({ scripts: { check: { command: "./bin/check" } } });
    const createTerminalCalls: CreateTerminalCall[] = [];
    const terminalRecords: StubTerminalRecord[] = [];
    const terminalManager = createStubTerminalManager(createTerminalCalls, terminalRecords);
    const workspaceRuntimeEnvironment = new WorkspaceRuntimeEnvironmentService({
      random: () => 0,
      checkPortAvailable: async () => true,
    });
    const input = {
      repoRoot: repoDir,
      workspaceId: repoDir,
      branchName: null,
      scriptName: "check",
      runtimeStore: new WorkspaceScriptRuntimeStore(),
      projectConfigStore: createTestProjectConfigStore(),
      terminalManager,
      workspaceRuntimeEnvironment,
    };
    const first = await spawnWorkspaceScript(input);
    terminalRecords[0]!.triggerCommandFinished(0);
    expect(createTerminalCalls[0]?.env).toBeUndefined();
    commitPaseoConfig({ worktree, scripts: { check: { command: "./bin/check" } } });
    const second = await spawnWorkspaceScript(input);
    expect(second.terminalId).not.toBe(first.terminalId);
    expect(createTerminalCalls).toHaveLength(2);
    expect(createTerminalCalls[1]?.env).toMatchObject({
      PASEO_PORT_BASE: "42000",
      PASEO_PORT_END: "42003",
      PASEO_PORT_COUNT: "4",
      COMPOSE_PROJECT_NAME: workspaceRuntimeEnvironment.get(repoDir)!.composeProjectName,
      PASEO_COMPOSE_PROJECT_NAME: workspaceRuntimeEnvironment.get(repoDir)!.composeProjectName,
    });
    expect(createTerminalCalls[1]?.workspacePortBlock).toEqual({ portBase: 42000, portCount: 4 });
    expect(createTerminalCalls[1]?.workspaceScriptName).toBe("check");
    terminalRecords[1]!.triggerCommandFinished(0);
    const third = await spawnWorkspaceScript(input);
    expect(third.terminalId).toBe(second.terminalId);
    expect(createTerminalCalls).toHaveLength(2);
  });

  it("reuses a live terminal when rerunning after plain script completion", async () => {
    commitPaseoScripts(
      {
        typecheck: {
          command: "npm run typecheck",
        },
      },
      "add one-off script config",
    );

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const createTerminalCalls: CreateTerminalCall[] = [];
    const terminalRecords: StubTerminalRecord[] = [];
    const terminalManager = createStubTerminalManager(createTerminalCalls, terminalRecords);

    const firstResult = await spawnWorkspaceScript({
      repoRoot: repoDir,
      workspaceId: repoDir,
      branchName: "feature-script-rerun",
      scriptName: "typecheck",
      runtimeStore,
      projectConfigStore: createTestProjectConfigStore(),
      terminalManager,
    });

    terminalRecords[0]?.triggerCommandFinished(7);
    expect(runtimeStore.get({ workspaceId: repoDir, scriptName: "typecheck" })).toMatchObject({
      type: "script",
      lifecycle: "stopped",
      terminalId: firstResult.terminalId,
      exitCode: 7,
    });

    const secondResult = await spawnWorkspaceScript({
      repoRoot: repoDir,
      workspaceId: repoDir,
      branchName: "feature-script-rerun",
      scriptName: "typecheck",
      runtimeStore,
      projectConfigStore: createTestProjectConfigStore(),
      terminalManager,
    });

    expect(secondResult.terminalId).toBe(firstResult.terminalId);
    expect(createTerminalCalls).toHaveLength(1);
    expect(terminalRecords[0]?.sentInputs).toEqual(["npm run typecheck\r", "npm run typecheck\r"]);
    expect(runtimeStore.get({ workspaceId: repoDir, scriptName: "typecheck" })).toMatchObject({
      type: "script",
      lifecycle: "running",
      terminalId: firstResult.terminalId,
      exitCode: null,
    });
    terminalRecords[0]?.triggerCommandFinished(0);
    expect(runtimeStore.get({ workspaceId: repoDir, scriptName: "typecheck" })).toMatchObject({
      type: "script",
      lifecycle: "stopped",
      terminalId: firstResult.terminalId,
      exitCode: 0,
    });
  });

  it("tracks command completion when reusing a live terminal from a stopped plain script entry", async () => {
    commitPaseoScripts(
      {
        typecheck: {
          command: "npm run typecheck",
        },
      },
      "add one-off script config",
    );

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const createTerminalCalls: CreateTerminalCall[] = [];
    const terminalRecords: StubTerminalRecord[] = [];
    const terminalManager = createStubTerminalManager(createTerminalCalls, terminalRecords);
    const existingTerminal = await terminalManager.createTerminal({
      cwd: repoDir,
      workspaceId: repoDir,
      name: "typecheck",
      title: "typecheck",
      workspaceScriptName: "typecheck",
    });
    runtimeStore.set({
      workspaceId: repoDir,
      scriptName: "typecheck",
      type: "script",
      lifecycle: "stopped",
      terminalId: existingTerminal.id,
      exitCode: 1,
    });

    const result = await spawnWorkspaceScript({
      repoRoot: repoDir,
      workspaceId: repoDir,
      branchName: "feature-script-existing-terminal",
      scriptName: "typecheck",
      runtimeStore,
      projectConfigStore: createTestProjectConfigStore(),
      terminalManager,
    });

    expect(result.terminalId).toBe(existingTerminal.id);
    expect(createTerminalCalls).toHaveLength(1);
    expect(terminalRecords[0]?.sentInputs).toEqual(["npm run typecheck\r"]);

    terminalRecords[0]?.triggerCommandFinished(0);

    expect(runtimeStore.get({ workspaceId: repoDir, scriptName: "typecheck" })).toMatchObject({
      type: "script",
      lifecycle: "stopped",
      terminalId: existingTerminal.id,
      exitCode: 0,
    });
  });

  it("uses terminal exit as a fallback before shell command completion", async () => {
    commitPaseoScripts(
      {
        typecheck: {
          command: "npm run typecheck",
        },
      },
      "add one-off script config",
    );

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const createTerminalCalls: CreateTerminalCall[] = [];
    const terminalRecords: StubTerminalRecord[] = [];
    const terminalManager = createStubTerminalManager(createTerminalCalls, terminalRecords);

    const result = await spawnWorkspaceScript({
      repoRoot: repoDir,
      workspaceId: repoDir,
      branchName: "feature-script-terminal-exit",
      scriptName: "typecheck",
      runtimeStore,
      projectConfigStore: createTestProjectConfigStore(),
      terminalManager,
    });

    terminalRecords[0]?.triggerExit(9);

    expect(runtimeStore.get({ workspaceId: repoDir, scriptName: "typecheck" })).toMatchObject({
      type: "script",
      lifecycle: "stopped",
      terminalId: result.terminalId,
      exitCode: 9,
    });
  });

  it("rejects duplicate plain script starts while running", async () => {
    commitPaseoScripts(
      {
        typecheck: {
          command: 'node -e "setTimeout(() => {}, 30000)"',
        },
      },
      "add long-running one-off script",
    );

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const createTerminalCalls: CreateTerminalCall[] = [];
    const terminalManager = createStubTerminalManager(createTerminalCalls);

    await spawnWorkspaceScript({
      repoRoot: repoDir,
      workspaceId: repoDir,
      branchName: "feature-script-duplicate",
      scriptName: "typecheck",
      runtimeStore,
      projectConfigStore: createTestProjectConfigStore(),
      terminalManager,
    });

    await expect(
      spawnWorkspaceScript({
        repoRoot: repoDir,
        workspaceId: repoDir,
        branchName: "feature-script-duplicate",
        scriptName: "typecheck",
        runtimeStore,
        projectConfigStore: createTestProjectConfigStore(),
        terminalManager,
      }),
    ).rejects.toThrow("Script 'typecheck' is already running");
    expect(createTerminalCalls).toHaveLength(1);
  });

  it("spawns services with allocated ports and injected peer service env vars", async () => {
    commitPaseoScripts(
      {
        api: {
          type: "service",
          command: "npm run api",
        },
        "app-server": {
          type: "service",
          command: "npm run app",
        },
      },
      "add service script config",
    );

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const createTerminalCalls: CreateTerminalCall[] = [];
    const terminalRecords: StubTerminalRecord[] = [];

    const result = await spawnWorkspaceScript({
      repoRoot: repoDir,
      workspaceId: repoDir,
      branchName: "feature-socket-service",
      scriptName: "api",
      runtimeStore,
      projectConfigStore: createTestProjectConfigStore(),
      terminalManager: createStubTerminalManager(createTerminalCalls, terminalRecords),
    });

    expect(result.scriptName).toBe("api");
    expect(result.port).toEqual(expect.any(Number));
    await assertServiceTerminalCallEnv({
      createTerminalCalls,
      terminalRecords,
      repoDir,
    });
    expect(runtimeStore.get({ workspaceId: repoDir, scriptName: "api" })).toMatchObject({
      type: "service",
      lifecycle: "running",
      exitCode: null,
      port: result.port,
    });
  });

  it("starts a service added to paseo.json without restarting the daemon", async () => {
    const backend = {
      type: "service" as const,
      command: "uv run uvicorn app.main:app --reload --port $PASEO_PORT",
    };
    commitPaseoScripts({ "backend-dev": backend });

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const createTerminalCalls: CreateTerminalCall[] = [];
    const terminalRecords: StubTerminalRecord[] = [];
    const options = {
      repoRoot: repoDir,
      workspaceId: repoDir,
      branchName: "feature-added-service",
      runtimeStore,
      projectConfigStore: createTestProjectConfigStore(),
      terminalManager: createStubTerminalManager(createTerminalCalls, terminalRecords),
    };
    const backendResult = await spawnWorkspaceScript({ ...options, scriptName: "backend-dev" });

    writeFileSync(
      join(repoDir, "paseo.json"),
      JSON.stringify({
        scripts: {
          "backend-dev": backend,
          web: { type: "service", command: "pnpm run dev -- --port $PASEO_PORT" },
        },
      }),
    );
    const webResult = await spawnWorkspaceScript({ ...options, scriptName: "web" });

    expect(webResult.port).toEqual(expect.any(Number));
    expect(webResult.port).not.toBe(backendResult.port);
    expect(terminalRecords[1]?.sentInputs).toEqual(["pnpm run dev -- --port $PASEO_PORT\r"]);
    expect(createTerminalCalls[1]?.env?.PASEO_PORT).toBe(String(webResult.port));
    expect(createTerminalCalls[1]?.env?.PASEO_SERVICE_BACKEND_DEV_PORT).toBe(
      String(backendResult.port),
    );
    expect(runtimeStore.listRunningServices()).toHaveLength(2);
    expect(runtimeStore.get({ workspaceId: repoDir, scriptName: "backend-dev" })).toMatchObject({
      lifecycle: "running",
      terminalId: backendResult.terminalId,
      port: backendResult.port,
    });
  });

  it("refreshes a stopped service port on respawn and closes any active tunnel on exit and respawn", async () => {
    writeFileSync(
      join(repoDir, "paseo.json"),
      JSON.stringify({
        scripts: {
          api: {
            type: "service",
            command: "npm run api",
          },
          worker: {
            type: "service",
            command: "npm run worker",
          },
        },
      }),
    );
    execFileSync("git", ["add", "paseo.json"], { cwd: repoDir, stdio: "pipe" });
    execFileSync(
      "git",
      ["-c", "commit.gpgsign=false", "commit", "-m", "add respawn service script config"],
      {
        cwd: repoDir,
        stdio: "pipe",
      },
    );

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const tunnelManager = new TunnelManager();
    const closedExposures: string[] = [];
    tunnelManager.registerProvider({
      id: "cloudflared",
      pluginId: "cloudflared-tunnel",
      label: "Cloudflare Tunnel",
      status: async () => ({ status: "available" }),
      open(exposureId, _target, callbacks) {
        callbacks.onEvent({
          type: "ready",
          url: "https://api.trycloudflare.com",
          stability: "ephemeral",
        });
        return {
          async close() {
            closedExposures.push(exposureId);
            callbacks.onClosed();
          },
        };
      },
    });
    const createTerminalCalls: CreateTerminalCall[] = [];
    const terminalRecords: StubTerminalRecord[] = [];
    const terminalManager = createStubTerminalManager(createTerminalCalls, terminalRecords);

    const firstResult = await spawnWorkspaceScript({
      repoRoot: repoDir,
      workspaceId: repoDir,
      branchName: "feature-respawn-service",
      scriptName: "api",
      runtimeStore,
      projectConfigStore: createTestProjectConfigStore(),
      terminalManager,
      tunnelManager,
    });

    const workerResult = await spawnWorkspaceScript({
      repoRoot: repoDir,
      workspaceId: repoDir,
      branchName: "feature-respawn-service",
      scriptName: "worker",
      runtimeStore,
      projectConfigStore: createTestProjectConfigStore(),
      terminalManager,
      tunnelManager,
    });

    expect(firstResult.port).toEqual(expect.any(Number));
    const firstPort = firstResult.port;
    if (firstPort === null) {
      throw new Error("Expected first service spawn to return a port");
    }
    const workerPort = workerResult.port;
    if (workerPort === null) {
      throw new Error("Expected worker service spawn to return a port");
    }

    const exposureId = buildServiceTunnelExposureId(repoDir, "api");
    await tunnelManager.expose({
      id: exposureId,
      providerId: "cloudflared",
      host: "127.0.0.1",
      port: firstPort,
    });
    expect(tunnelManager.getExposure(exposureId)?.state).toBe("ready");

    const firstTerminal = terminalRecords[0];
    if (!firstTerminal) {
      throw new Error("Expected first terminal record");
    }
    firstTerminal.triggerExit(0);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(runtimeStore.get({ workspaceId: repoDir, scriptName: "api" })).toMatchObject({
      lifecycle: "stopped",
      exitCode: 0,
      port: null,
    });
    expect(closedExposures).toEqual([exposureId]);
    expect(tunnelManager.getExposure(exposureId)).toBeNull();

    // Open a lingering tunnel before respawn to verify respawn also closes it before binding a new port.
    await tunnelManager.expose({
      id: exposureId,
      providerId: "cloudflared",
      host: "127.0.0.1",
      port: firstPort,
    });

    // A released ephemeral port can be allocated again. Occupy the old port so
    // this journey requires a different port when the service is restarted.
    const occupiedPort = createServer();
    onTestFinished(() => promisify(occupiedPort.close.bind(occupiedPort))());
    await new Promise<void>((resolve, reject) => {
      occupiedPort.once("error", reject);
      occupiedPort.listen(firstPort, "127.0.0.1", resolve);
    });

    const secondResult = await spawnWorkspaceScript({
      repoRoot: repoDir,
      workspaceId: repoDir,
      branchName: "feature-respawn-service",
      scriptName: "api",
      runtimeStore,
      projectConfigStore: createTestProjectConfigStore(),
      terminalManager,
      tunnelManager,
    });

    expect(closedExposures).toEqual([exposureId, exposureId]);
    expect(tunnelManager.getExposure(exposureId)).toBeNull();
    expect(secondResult.port).toEqual(expect.any(Number));
    const secondPort = secondResult.port;
    if (secondPort === null) {
      throw new Error("Expected second service spawn to return a port");
    }
    expect(secondPort).not.toBe(firstPort);
    expect(createTerminalCalls[2]?.env?.PASEO_PORT).toBe(String(secondPort));
    expect(createTerminalCalls[2]?.env?.PASEO_URL).toBe(`http://localhost:${secondPort}`);
    expect(createTerminalCalls[2]?.env?.PASEO_SERVICE_WORKER_PORT).toBe(String(workerPort));
    expect(runtimeStore.get({ workspaceId: repoDir, scriptName: "api" })).toMatchObject({
      lifecycle: "running",
      port: secondPort,
    });
  });

  it("fails normalized service env name collisions before terminal creation", async () => {
    writeFileSync(
      join(repoDir, "paseo.json"),
      JSON.stringify({
        scripts: {
          "app-server": {
            type: "service",
            command: "npm run app-server",
          },
          "app.server": {
            type: "service",
            command: "npm run app-dot-server",
          },
        },
      }),
    );
    execFileSync("git", ["add", "paseo.json"], { cwd: repoDir, stdio: "pipe" });
    execFileSync(
      "git",
      ["-c", "commit.gpgsign=false", "commit", "-m", "add colliding service config"],
      {
        cwd: repoDir,
        stdio: "pipe",
      },
    );

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const createTerminalCalls: CreateTerminalCall[] = [];

    await expect(
      spawnWorkspaceScript({
        repoRoot: repoDir,
        workspaceId: repoDir,
        branchName: "feature-collision-service",
        scriptName: "app-server",
        runtimeStore,
        projectConfigStore: createTestProjectConfigStore(),
        terminalManager: createStubTerminalManager(createTerminalCalls),
      }),
    ).rejects.toThrow("Service env name collision for APP_SERVER: app-server, app.server");

    expect(createTerminalCalls).toHaveLength(0);

    writeFileSync(
      join(repoDir, "paseo.json"),
      JSON.stringify({
        scripts: {
          "app-server": {
            type: "service",
            command: "npm run app-server",
          },
          worker: {
            type: "service",
            command: "npm run worker",
          },
        },
      }),
    );

    await spawnWorkspaceScript({
      repoRoot: repoDir,
      workspaceId: repoDir,
      branchName: "feature-collision-service",
      scriptName: "app-server",
      runtimeStore,
      projectConfigStore: createTestProjectConfigStore(),
      terminalManager: createStubTerminalManager(createTerminalCalls),
    });

    const plan = await ensureWorkspaceServicePortPlan({
      workspaceId: repoDir,
      services: [{ scriptName: "app-server" }, { scriptName: "worker" }],
      allocatePort: async () => {
        throw new Error("Collision recovery should reuse the fixed service port plan");
      },
    });

    expect(Array.from(plan.keys())).toEqual(["app-server", "worker"]);
    expect(createTerminalCalls).toHaveLength(1);
    expect(createTerminalCalls[0]?.env).toHaveProperty("PASEO_SERVICE_APP_SERVER_PORT");
    expect(createTerminalCalls[0]?.env).toHaveProperty("PASEO_SERVICE_WORKER_PORT");
  });

  it("binds services to the network when the daemon listens on a non-loopback host", async () => {
    writeFileSync(
      join(repoDir, "paseo.json"),
      JSON.stringify({
        scripts: {
          web: {
            type: "service",
            command: "npm run dev",
          },
        },
      }),
    );
    execFileSync("git", ["add", "paseo.json"], { cwd: repoDir, stdio: "pipe" });
    execFileSync(
      "git",
      ["-c", "commit.gpgsign=false", "commit", "-m", "add remote service script config"],
      {
        cwd: repoDir,
        stdio: "pipe",
      },
    );

    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const createTerminalCalls: CreateTerminalCall[] = [];

    const result = await spawnWorkspaceScript({
      repoRoot: repoDir,
      workspaceId: repoDir,
      branchName: "feature-remote-service",
      scriptName: "web",
      daemonListenHost: "100.64.0.20",
      runtimeStore,
      projectConfigStore: createTestProjectConfigStore(),
      terminalManager: createStubTerminalManager(createTerminalCalls),
    });

    expect(createTerminalCalls).toHaveLength(1);
    expect(createTerminalCalls[0]?.env?.HOST).toBe("0.0.0.0");
    expect(createTerminalCalls[0]?.env?.PASEO_URL).toBe(`http://localhost:${result.port}`);
  });
});

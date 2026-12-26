import { describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import {
  buildWorkspaceScriptPayloads,
  createScriptStatusEmitter,
  readPaseoConfigForProjection,
} from "./script-status-projection.js";
import { WorkspaceScriptPayloadSchema } from "@getpaseo/protocol/messages";
import { buildServiceTunnelExposureId } from "./tunnels/index.js";
import type { ScriptHealthState } from "./script-health-monitor.js";
import { TunnelManager, type RegisteredTunnelProvider } from "./tunnels/index.js";
import { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import { createTestProjectConfigStore } from "../test-utils/project-config-store.js";
import type { PaseoConfig } from "@getpaseo/protocol/paseo-config-schema";
import { createTestLogger } from "../test-utils/test-logger.js";

function createWorkspaceRepo(options?: {
  branchName?: string;
  paseoConfig?: Record<string, unknown>;
}): { tempDir: string; repoDir: string; cleanup: () => void } {
  const tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "script-projection-")));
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

async function loadConfig(repoRoot: string): Promise<PaseoConfig | null> {
  const result = await createTestProjectConfigStore().read(repoRoot);
  return result.ok ? result.config : null;
}

async function buildPayloads(input: {
  workspaceId: string;
  workspaceDirectory: string;
  paseoConfig?: PaseoConfig | null;
  runtimeStore: WorkspaceScriptRuntimeStore;
  tunnelManager?: TunnelManager | null;
  resolveHealth?: (scriptName: string) => ScriptHealthState | null;
}) {
  const paseoConfig =
    input.paseoConfig !== undefined
      ? input.paseoConfig
      : await loadConfig(input.workspaceDirectory);
  return buildWorkspaceScriptPayloads({
    workspaceId: input.workspaceId,
    paseoConfig,
    runtimeStore: input.runtimeStore,
    tunnelManager: input.tunnelManager,
    resolveHealth: input.resolveHealth,
  });
}

function createFakeTunnelProvider(): {
  provider: RegisteredTunnelProvider;
  emit: (event: Parameters<Parameters<RegisteredTunnelProvider["open"]>[2]["onEvent"]>[0]) => void;
  closeCalls: number;
} {
  let activeCallbacks: Parameters<RegisteredTunnelProvider["open"]>[2] | null = null;
  const state = {
    closeCalls: 0,
    emit(event: Parameters<Parameters<RegisteredTunnelProvider["open"]>[2]["onEvent"]>[0]) {
      activeCallbacks?.onEvent(event);
    },
    provider: {
      id: "cloudflared",
      pluginId: "cloudflared-tunnel",
      label: "Cloudflare Tunnel",
      status: async () => ({ status: "available" as const, detail: "quick tunnel" }),
      open(_id, _target, callbacks) {
        activeCallbacks = callbacks;
        return {
          async close() {
            state.closeCalls += 1;
            callbacks.onClosed();
          },
        };
      },
    } satisfies RegisteredTunnelProvider,
  };
  return state;
}

describe("script-status-projection", () => {
  it("defaults omitted workspace script terminal ids to null", () => {
    expect(
      WorkspaceScriptPayloadSchema.parse({
        scriptName: "typecheck",
        type: "script",
        hostname: "typecheck",
        port: null,
        proxyUrl: null,
        lifecycle: "stopped",
        health: null,
        exitCode: 0,
      }).terminalId,
    ).toBeNull();
  });

  it("projects plain scripts and services with no legacy local proxy URL", async () => {
    const workspaceId = "workspace-plain-and-service";
    const workspace = createWorkspaceRepo({
      paseoConfig: {
        scripts: {
          typecheck: { command: "npm run typecheck" },
          web: { type: "service", command: "npm run web", port: 3000 },
        },
      },
    });
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    runtimeStore.set({
      workspaceId,
      scriptName: "typecheck",
      type: "script",
      lifecycle: "stopped",
      terminalId: "term-script",
      exitCode: 0,
    });

    try {
      expect(
        await buildPayloads({
          workspaceId,
          workspaceDirectory: workspace.repoDir,
          runtimeStore,
        }),
      ).toEqual([
        {
          scriptName: "typecheck",
          type: "script",
          hostname: "typecheck",
          port: null,
          localProxyUrl: null,
          publicProxyUrl: null,
          proxyUrl: null,
          tunnel: null,
          lifecycle: "stopped",
          health: null,
          exitCode: 0,
          terminalId: "term-script",
        },
        {
          scriptName: "web",
          type: "service",
          hostname: "web",
          port: 3000,
          localProxyUrl: null,
          publicProxyUrl: null,
          proxyUrl: null,
          tunnel: null,
          lifecycle: "stopped",
          health: null,
          exitCode: null,
          terminalId: null,
        },
      ]);
    } finally {
      workspace.cleanup();
    }
  });

  it("overlays runtime port, health, and active tunnel state onto running services", async () => {
    const workspaceId = "workspace-running-service";
    const workspace = createWorkspaceRepo({
      paseoConfig: {
        scripts: {
          web: { type: "service", command: "npm run web" },
        },
      },
    });
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    runtimeStore.set({
      workspaceId,
      scriptName: "web",
      type: "service",
      lifecycle: "running",
      terminalId: "term-web",
      exitCode: null,
      port: 4321,
    });
    const tunnelManager = new TunnelManager();
    const fake = createFakeTunnelProvider();
    tunnelManager.registerProvider(fake.provider);
    await tunnelManager.expose({
      id: buildServiceTunnelExposureId(workspaceId, "web"),
      providerId: "cloudflared",
      host: "127.0.0.1",
      port: 4321,
      waitForReady: false,
    });

    try {
      const connecting = await buildPayloads({
        workspaceId,
        workspaceDirectory: workspace.repoDir,
        runtimeStore,
        tunnelManager,
        resolveHealth: () => "healthy",
      });
      expect(connecting).toEqual([
        {
          scriptName: "web",
          type: "service",
          hostname: "web",
          port: 4321,
          localProxyUrl: null,
          publicProxyUrl: null,
          proxyUrl: null,
          tunnel: {
            exposureId: "service:workspace-running-service:web",
            providerId: "cloudflared",
            state: "connecting",
            url: null,
            stability: null,
            detail: null,
            error: null,
          },
          lifecycle: "running",
          health: "healthy",
          exitCode: null,
          terminalId: "term-web",
        },
      ]);

      fake.emit({
        type: "ready",
        url: "https://demo.trycloudflare.com",
        stability: "ephemeral",
      });

      const ready = await buildPayloads({
        workspaceId,
        workspaceDirectory: workspace.repoDir,
        runtimeStore,
        tunnelManager,
        resolveHealth: () => "healthy",
      });
      expect(ready).toEqual([
        {
          scriptName: "web",
          type: "service",
          hostname: "web",
          port: 4321,
          localProxyUrl: null,
          publicProxyUrl: "https://demo.trycloudflare.com",
          proxyUrl: "https://demo.trycloudflare.com",
          tunnel: {
            exposureId: "service:workspace-running-service:web",
            providerId: "cloudflared",
            state: "ready",
            url: "https://demo.trycloudflare.com",
            stability: "ephemeral",
            detail: null,
            error: null,
          },
          lifecycle: "running",
          health: "healthy",
          exitCode: null,
          terminalId: "term-web",
        },
      ]);
    } finally {
      await tunnelManager.closeAll();
      workspace.cleanup();
    }
  });

  it("maps internal pending health to null on the wire", async () => {
    const workspaceId = "workspace-pending-health";
    const workspace = createWorkspaceRepo({
      paseoConfig: {
        scripts: {
          web: { type: "service", command: "npm run web" },
        },
      },
    });
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    runtimeStore.set({
      workspaceId,
      scriptName: "web",
      type: "service",
      lifecycle: "running",
      terminalId: "term-web",
      exitCode: null,
      port: 4321,
    });

    try {
      expect(
        await buildPayloads({
          workspaceId,
          workspaceDirectory: workspace.repoDir,
          runtimeStore,
          resolveHealth: () => "pending",
        }),
      ).toEqual([
        {
          scriptName: "web",
          type: "service",
          hostname: "web",
          port: 4321,
          localProxyUrl: null,
          publicProxyUrl: null,
          proxyUrl: null,
          tunnel: null,
          lifecycle: "running",
          health: null,
          exitCode: null,
          terminalId: "term-web",
        },
      ]);
    } finally {
      workspace.cleanup();
    }
  });

  it("includes orphaned running runtime entries even after config removal", async () => {
    const workspaceId = "workspace-orphaned-service";
    const workspace = createWorkspaceRepo();
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    runtimeStore.set({
      workspaceId,
      scriptName: "docs",
      type: "service",
      lifecycle: "running",
      terminalId: "term-docs",
      exitCode: null,
      port: 3002,
    });

    try {
      expect(
        await buildPayloads({
          workspaceId,
          workspaceDirectory: workspace.repoDir,
          runtimeStore,
        }),
      ).toEqual([
        {
          scriptName: "docs",
          type: "service",
          hostname: "docs",
          port: 3002,
          localProxyUrl: null,
          publicProxyUrl: null,
          proxyUrl: null,
          tunnel: null,
          lifecycle: "running",
          health: null,
          exitCode: null,
          terminalId: "term-docs",
        },
      ]);
    } finally {
      workspace.cleanup();
    }
  });

  it("projects orphaned plain scripts as scripts instead of services", async () => {
    const workspaceId = "workspace-orphaned-script";
    const workspace = createWorkspaceRepo();
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    runtimeStore.set({
      workspaceId,
      scriptName: "typecheck",
      type: "script",
      lifecycle: "running",
      terminalId: "term-typecheck",
      exitCode: null,
    });

    try {
      expect(
        await buildPayloads({
          workspaceId,
          workspaceDirectory: workspace.repoDir,
          runtimeStore,
        }),
      ).toEqual([
        {
          scriptName: "typecheck",
          type: "script",
          hostname: "typecheck",
          port: null,
          localProxyUrl: null,
          publicProxyUrl: null,
          proxyUrl: null,
          tunnel: null,
          lifecycle: "running",
          health: null,
          exitCode: null,
          terminalId: "term-typecheck",
        },
      ]);
    } finally {
      workspace.cleanup();
    }
  });

  it("ProjectConfigStore.read fails with configPath and error when paseo.json is malformed", async () => {
    const workspace = createWorkspaceRepo();
    const configPath = path.join(workspace.repoDir, "paseo.json");
    writeFileSync(
      configPath,
      '{\n<<<<<<< HEAD\n  "scripts": {}\n=======\n  "scripts": {}\n>>>>>>> origin/main\n}\n',
    );

    try {
      const result = await createTestProjectConfigStore().read(workspace.repoDir);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.configPath).toBe(configPath);
      expect(result.error).toBeInstanceOf(SyntaxError);
    } finally {
      workspace.cleanup();
    }
  });

  it("keeps every workspace's scripts when a listing's paseo.json checks do not finish in time", async () => {
    const tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "script-projection-many-")));
    const workspaces = Array.from({ length: 300 }, (_, index) => {
      const directory = path.join(tempDir, `workspace-${index}`);
      mkdirSync(directory);
      writeFileSync(
        path.join(directory, "paseo.json"),
        JSON.stringify({ scripts: { api: { type: "service", command: "npm run dev" } } }),
      );
      return directory;
    });
    const logger = createTestLogger();
    const projectConfigStore = createTestProjectConfigStore();
    try {
      await Promise.all(
        workspaces.map((directory) =>
          readPaseoConfigForProjection({
            workspaceDirectory: directory,
            logger,
            projectConfigStore,
          }),
        ),
      );

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const listing = Promise.all(
        workspaces.map((directory) =>
          readPaseoConfigForProjection({
            workspaceDirectory: directory,
            logger,
            projectConfigStore,
          }),
        ),
      );
      vi.advanceTimersByTime(5_000);
      const configs = await listing;

      expect(configs.filter((config) => config?.scripts?.api === undefined)).toEqual([]);
    } finally {
      projectConfigStore.dispose();
      vi.useRealTimers();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps the saved scripts when the first check after an in-app save is late", async () => {
    const workspace = createWorkspaceRepo({
      paseoConfig: { scripts: { api: { type: "service", command: "npm run dev" } } },
    });
    const logger = createTestLogger();
    const projectConfigStore = createTestProjectConfigStore();
    try {
      const current = await projectConfigStore.readForEdit(workspace.repoDir);
      if (!current.ok) throw new Error("expected a readable paseo.json");
      const saved = await projectConfigStore.write({
        repoRoot: workspace.repoDir,
        config: { scripts: { web: { type: "service", command: "npm run web" } } },
        expectedRevision: current.revision,
      });
      expect(saved.ok).toBe(true);

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const listing = readPaseoConfigForProjection({
        workspaceDirectory: workspace.repoDir,
        logger,
        projectConfigStore,
      });
      vi.advanceTimersByTime(5_000);

      expect(Object.keys((await listing)?.scripts ?? {})).toEqual(["web"]);
    } finally {
      projectConfigStore.dispose();
      vi.useRealTimers();
      workspace.cleanup();
    }
  });

  it("shows an external paseo.json edit on the next listing", async () => {
    const workspace = createWorkspaceRepo({
      paseoConfig: { scripts: { api: { type: "service", command: "npm run dev" } } },
    });
    const projectConfigStore = createTestProjectConfigStore();
    try {
      await readPaseoConfigForProjection({
        workspaceDirectory: workspace.repoDir,
        logger: createTestLogger(),
        projectConfigStore,
      });
      writeFileSync(
        path.join(workspace.repoDir, "paseo.json"),
        JSON.stringify({ scripts: { web: { type: "service", command: "npm run web" } } }),
      );

      const config = await readPaseoConfigForProjection({
        workspaceDirectory: workspace.repoDir,
        logger: createTestLogger(),
        projectConfigStore,
      });

      expect(Object.keys(config?.scripts ?? {})).toEqual(["web"]);
    } finally {
      projectConfigStore.dispose();
      workspace.cleanup();
    }
  });

  it("buildWorkspaceScriptPayloads given paseoConfig=null still surfaces orphaned runtime scripts", async () => {
    const workspaceId = "workspace-null-config";
    const workspace = createWorkspaceRepo();
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    runtimeStore.set({
      workspaceId,
      scriptName: "typecheck",
      type: "script",
      lifecycle: "running",
      terminalId: "term-typecheck",
      exitCode: null,
    });

    try {
      expect(
        await buildPayloads({
          workspaceId,
          workspaceDirectory: workspace.repoDir,
          paseoConfig: null,
          runtimeStore,
        }),
      ).toEqual([
        {
          scriptName: "typecheck",
          type: "script",
          hostname: "typecheck",
          port: null,
          localProxyUrl: null,
          publicProxyUrl: null,
          proxyUrl: null,
          tunnel: null,
          lifecycle: "running",
          health: null,
          exitCode: null,
          terminalId: "term-typecheck",
        },
      ]);
    } finally {
      workspace.cleanup();
    }
  });

  it("createScriptStatusEmitter overlays health and tunnel state onto projected workspace scripts", async () => {
    const workspaceId = "workspace-emitter";
    const workspace = createWorkspaceRepo({
      paseoConfig: {
        scripts: {
          api: { type: "service", command: "npm run api" },
          typecheck: { command: "npm run typecheck" },
        },
      },
    });
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    runtimeStore.set({
      workspaceId,
      scriptName: "api",
      type: "service",
      lifecycle: "running",
      terminalId: "term-api",
      exitCode: null,
      port: 3001,
    });
    const tunnelManager = new TunnelManager();
    const fake = createFakeTunnelProvider();
    tunnelManager.registerProvider(fake.provider);
    await tunnelManager.expose({
      id: buildServiceTunnelExposureId(workspaceId, "api"),
      providerId: "cloudflared",
      host: "127.0.0.1",
      port: 3001,
      waitForReady: false,
    });
    fake.emit({
      type: "ready",
      url: "https://api.trycloudflare.com",
      stability: "ephemeral",
    });

    const messages: unknown[] = [];
    const session = {
      emit: (message: unknown) => {
        messages.push(message);
      },
    };
    const emitUpdate = createScriptStatusEmitter({
      sessions: () => [session],
      runtimeStore,
      projectConfigStore: createTestProjectConfigStore(),
      tunnelManager,
      resolveWorkspaceDirectory: async (requestedWorkspaceId) =>
        requestedWorkspaceId === "workspace-emitter" ? workspace.repoDir : null,
      resolveHealth: (_wsId, scriptName) => (scriptName === "api" ? "healthy" : null),
      logger: createTestLogger(),
    });

    try {
      await emitUpdate(workspaceId, [
        {
          scriptName: "api",
          port: 3001,
          health: "healthy",
        },
      ]);
      expect(messages).toContainEqual({
        type: "script_status_update",
        payload: {
          workspaceId,
          scripts: [
            {
              scriptName: "api",
              type: "service",
              hostname: "api",
              port: 3001,
              localProxyUrl: null,
              publicProxyUrl: "https://api.trycloudflare.com",
              proxyUrl: "https://api.trycloudflare.com",
              tunnel: {
                exposureId: "service:workspace-emitter:api",
                providerId: "cloudflared",
                state: "ready",
                url: "https://api.trycloudflare.com",
                stability: "ephemeral",
                detail: null,
                error: null,
              },
              lifecycle: "running",
              health: "healthy",
              exitCode: null,
              terminalId: "term-api",
            },
            {
              scriptName: "typecheck",
              type: "script",
              hostname: "typecheck",
              port: null,
              localProxyUrl: null,
              publicProxyUrl: null,
              proxyUrl: null,
              tunnel: null,
              lifecycle: "stopped",
              health: null,
              exitCode: null,
              terminalId: null,
            },
          ],
        },
      });

      await emitUpdate(workspaceId, [{ scriptName: "api", port: 3001, health: "unhealthy" }]);
      expect(messages.at(-1)).toMatchObject({
        payload: {
          scripts: [
            { scriptName: "api", health: "unhealthy" },
            { scriptName: "typecheck", health: null },
          ],
        },
      });
    } finally {
      await tunnelManager.closeAll();
      workspace.cleanup();
    }
  });

  it("sorts scripts numerically and case-insensitively with stable tie ordering matching localeCompare", () => {
    const workspaceId = "workspace-sort-ties";
    const runtimeStore = new WorkspaceScriptRuntimeStore();

    // Include numeric suffixes, mixed-case base-sensitivity ties, leading-zero numeric ties,
    // configured scripts, services, and orphaned running/stopped runtime entries.
    const paseoConfig: PaseoConfig = {
      scripts: {
        "worker-10": { command: "echo w10" },
        "worker-2": { command: "echo w2" },
        "worker-01": { command: "echo w01" },
        "worker-1": { command: "echo w1" },
        "API-2": { type: "service", command: "echo api2", port: 4002 },
        "api-10": { type: "service", command: "echo api10", port: 4010 },
        Beta: { command: "echo Beta" },
        beta: { command: "echo beta" },
        alpha: { command: "echo alpha" },
        ALPHA: { command: "echo ALPHA" },
        "job-100": { command: "echo j100" },
        "job-20": { command: "echo j20" },
        "job-3": { command: "echo j3" },
      },
    };

    runtimeStore.set({
      workspaceId,
      scriptName: "orphan-10",
      type: "service",
      lifecycle: "running",
      terminalId: "term-o10",
      exitCode: null,
      port: 5010,
    });
    runtimeStore.set({
      workspaceId,
      scriptName: "ORPHAN-2",
      type: "service",
      lifecycle: "running",
      terminalId: "term-o2",
      exitCode: null,
      port: 5002,
    });
    runtimeStore.set({
      workspaceId,
      scriptName: "orphan-stopped",
      type: "service",
      lifecycle: "stopped",
      terminalId: "term-ostopped",
      exitCode: 0,
      port: 5099,
    });

    const actual = buildWorkspaceScriptPayloads({
      workspaceId,
      paseoConfig,
      runtimeStore,
      resolveHealth: (name) => (name === "orphan-10" ? "healthy" : "pending"),
    });

    const expectedNames = [...Object.keys(paseoConfig.scripts ?? {}), "orphan-10", "ORPHAN-2"].sort(
      (left, right) =>
        left.localeCompare(right, undefined, {
          numeric: true,
          sensitivity: "base",
        }),
    );

    expect(actual.map((item) => item.scriptName)).toEqual(expectedNames);
    // Explicitly verify numeric order and stable tie preservation.
    expect(actual.map((item) => item.scriptName)).toEqual([
      "alpha",
      "ALPHA",
      "API-2",
      "api-10",
      "Beta",
      "beta",
      "job-3",
      "job-20",
      "job-100",
      "ORPHAN-2",
      "orphan-10",
      "worker-01",
      "worker-1",
      "worker-2",
      "worker-10",
    ]);
  });

  it("handles empty and single-script workspaces without error", () => {
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    expect(
      buildWorkspaceScriptPayloads({
        workspaceId: "workspace-empty",
        paseoConfig: null,
        runtimeStore,
      }),
    ).toEqual([]);

    const single = buildWorkspaceScriptPayloads({
      workspaceId: "workspace-single",
      paseoConfig: {
        scripts: {
          only: { command: "echo only" },
        },
      },
      runtimeStore,
    });
    expect(single.map((item) => item.scriptName)).toEqual(["only"]);
  });

  it("matches baseline localeCompare projection across 250 mixed configured and orphan scripts", () => {
    const workspaceId = "workspace-baseline-equiv";
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    const scripts: NonNullable<PaseoConfig["scripts"]> = {};
    const prefixes = ["svc", "SVC", "worker", "Worker", "lint", "test", "api", "API"];

    for (let i = 0; i < 200; i += 1) {
      const prefix = prefixes[i % prefixes.length]!;
      const num = (i * 37) % 150;
      const padded = i % 5 === 0 ? String(num).padStart(3, "0") : String(num);
      const name = `${prefix}-${padded}`;
      if (i % 3 === 0) {
        scripts[name] = { type: "service", command: `run ${name}`, port: 3000 + i };
      } else {
        scripts[name] = { command: `run ${name}` };
      }
      if (i % 2 === 0) {
        runtimeStore.set({
          workspaceId,
          scriptName: name,
          type: i % 3 === 0 ? "service" : "script",
          lifecycle: i % 4 === 0 ? "running" : "stopped",
          terminalId: `term-${i}`,
          exitCode: i % 4 === 0 ? null : 0,
          port: i % 3 === 0 ? 4000 + i : undefined,
        });
      }
    }

    for (let i = 0; i < 50; i += 1) {
      runtimeStore.set({
        workspaceId,
        scriptName: `orphan-${(i * 19) % 40}-${i}`,
        type: i % 2 === 0 ? "service" : "script",
        lifecycle: i % 3 === 0 ? "stopped" : "running",
        terminalId: `term-orphan-${i}`,
        exitCode: i % 3 === 0 ? 1 : null,
        port: i % 2 === 0 ? 6000 + i : undefined,
      });
    }

    const actual = buildWorkspaceScriptPayloads({
      workspaceId,
      paseoConfig: { scripts },
      runtimeStore,
      resolveHealth: (name) => (name.length % 2 === 0 ? "healthy" : "pending"),
    });

    const baselineSorted = [...actual].sort((left, right) =>
      left.scriptName.localeCompare(right.scriptName, undefined, {
        numeric: true,
        sensitivity: "base",
      }),
    );

    expect(actual).toEqual(baselineSorted);
    expect(actual.length).toBeGreaterThan(200);
  });
});

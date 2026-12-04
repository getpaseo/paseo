import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";
import { withTimeout } from "../utils/promise-timeout.js";
import { ensureAgentLoaded } from "./agent/agent-loading.js";
import type { PaseoDaemonConfig } from "./bootstrap.js";
import { HostInstructionInbox } from "./host-instructions/inbox.js";
import { BuiltinPluginLoader } from "./plugins/builtin/index.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "./test-utils/paseo-daemon.js";

const originalEnv = {
  PATH: process.env.PATH,
  PATHEXT: process.env.PATHEXT,
};

describe("bootstrap provider availability", () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    process.env.PATH = originalEnv.PATH;
    process.env.PATHEXT = originalEnv.PATHEXT;
    await Promise.all(
      tempRoots
        .splice(0)
        .map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
    );
  });

  test("starts instruction scheduling after plugin providers are ready", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paseo-bootstrap-instructions-"));
    tempRoots.push(root);
    const staticDir = path.join(root, "workspace");
    await mkdir(staticDir);
    const options = { paseoHomeRoot: root, staticDir, cleanup: false };
    const initial = await createTestPaseoDaemon(options);
    const client = createHostClient(`127.0.0.1:${initial.port}`, { clientId: randomUUID() });
    const paseo = createPaseoApi(client);
    const prompt = "Check the restored workspace";
    try {
      await client.connect();
      const workspace = await paseo.workspaces.create({
        source: { kind: "directory", path: staticDir },
      });
      const agent = await workspace.agents.create({ config: { provider: "claude/claude-test" } });
      const inbox = await HostInstructionInbox.open(initial.paseoHome);
      const grant = await inbox.createGrant({
        sourceId: "sender",
        policy: "unattended",
        start: {},
        promptWorkspaces: [workspace.id],
        promptConversations: [],
        excludedConversations: [],
      });
      const id = randomUUID();
      await inbox.submit({
        principal: grant,
        input: {
          id,
          prompt,
          expiresAt: Date.now() + 60_000,
          target: { kind: "conversation", workspaceId: workspace.id, agentId: agent.id },
        },
      });
    } finally {
      paseo.dispose();
      await client.close();
      await initial.close();
    }

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const startingPlugins = Promise.withResolvers<void>();
    const releasePlugins = Promise.withResolvers<void>();
    class GatedPluginLoader extends BuiltinPluginLoader {
      override async load() {
        startingPlugins.resolve();
        await releasePlugins.promise;
      }
    }
    const received = Promise.withResolvers<unknown>();
    const turns: unknown[] = [];
    const startup = createTestPaseoDaemon({
      ...options,
      builtinPlugins: new GatedPluginLoader(undefined, []),
      agentClients: createTestAgentClients({
        onStartTurn: (input) => {
          turns.push(input);
          received.resolve(input);
        },
      }),
    });
    try {
      await withTimeout(
        Promise.race([startingPlugins.promise, startup]),
        5000,
        "Expected the daemon to begin plugin startup",
      );
      await vi.advanceTimersByTimeAsync(6000);
      expect(turns).toHaveLength(0);

      releasePlugins.resolve();
      await startup;
      await vi.advanceTimersByTimeAsync(3000);
      expect(await withTimeout(received.promise, 5000, "Expected instruction execution")).toEqual(
        expect.stringContaining(prompt),
      );
      expect(turns).toHaveLength(1);
    } finally {
      releasePlugins.resolve();
      const daemon = await startup.catch(() => null);
      await daemon?.close();
      vi.useRealTimers();
    }
  });

  test("loads a persisted Codex record without spawning a missing Codex binary", async () => {
    const { createPaseoDaemon } = await import("./bootstrap.js");
    const root = await mkdtemp(path.join(os.tmpdir(), "paseo-bootstrap-provider-"));
    tempRoots.push(root);
    const gitPath = execFileSync(process.platform === "win32" ? "where" : "which", ["git"], {
      encoding: "utf8",
    })
      .split(/\r?\n/)[0]
      .trim();
    process.env.PATH = path.dirname(gitPath);
    expect(execFileSync("git", ["--version"], { encoding: "utf8" })).toMatch(/git version/i);
    const paseoHome = path.join(root, ".paseo");
    const staticDir = path.join(root, "static");
    const agentStoragePath = path.join(paseoHome, "agents");
    const now = new Date("2026-04-16T00:00:00.000Z").toISOString();
    const agentId = "11111111-1111-4111-8111-111111111111";
    await mkdir(agentStoragePath, { recursive: true });
    await mkdir(staticDir, { recursive: true });
    await writeFile(
      path.join(agentStoragePath, `${agentId}.json`),
      JSON.stringify({
        id: agentId,
        provider: "codex",
        cwd: root,
        createdAt: now,
        updatedAt: now,
        lastStatus: "idle",
        lastModeId: "auto",
        config: {
          modeId: "auto",
          model: "gpt-5.4",
        },
        persistence: {
          provider: "codex",
          sessionId: "codex-session-1",
          metadata: {
            provider: "codex",
            cwd: root,
          },
        },
      }),
    );

    const config: PaseoDaemonConfig = {
      listen: "127.0.0.1:0",
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: false,
      staticDir,
      mcpDebug: false,
      agentClients: {},
      agentStoragePath,
      relayEnabled: false,
      appBaseUrl: "https://app.paseo.sh",
      openai: undefined,
      speech: undefined,
    };
    const processFailures: Error[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      processFailures.push(reason instanceof Error ? reason : new Error(String(reason)));
    };
    const onUncaughtException = (error: Error) => {
      processFailures.push(error);
    };
    process.on("unhandledRejection", onUnhandledRejection);
    process.on("uncaughtException", onUncaughtException);

    const daemon = await createPaseoDaemon(config, pino({ level: "silent" }), {
      builtinPlugins: new BuiltinPluginLoader(undefined, []),
      lazyTerminalWorker: true,
    });
    try {
      await expect(daemon.agentStorage.listAll()).resolves.toHaveLength(1);
      await expect(daemon.agentManager.listProviderAvailability()).resolves.toContainEqual({
        provider: "codex",
        available: false,
        error: null,
      });
      await expect(
        ensureAgentLoaded(agentId, {
          agentManager: daemon.agentManager,
          agentStorage: daemon.agentStorage,
          logger: pino({ level: "silent" }),
        }),
      ).rejects.toThrow("Provider 'codex' is not available");
      await new Promise((resolve) => setImmediate(resolve));
      expect(processFailures).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
      process.off("uncaughtException", onUncaughtException);
      await daemon.stop().catch(() => undefined);
      await daemon.agentManager.flush().catch(() => undefined);
    }
  });
});

import { describe, test, expect, vi } from "vitest";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../config.js";
import { findExecutable } from "../../executable-resolution/executable-resolution.js";
import { BuiltinPluginLoader } from "../plugins/builtin/index.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { execFileSync } from "node:child_process";
import { BUILTIN_PROVIDER_IDS } from "@getpaseo/protocol/provider-manifest";
import { createDaemonTestContext } from "../test-utils/index.js";
import { createTestAgentClient, createTestAgentClients } from "../test-utils/fake-agent-client.js";

function isBinaryInstalled(binary: string): boolean {
  try {
    const out = execFileSync("which", [binary], { encoding: "utf8" }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

const hasCodex = isBinaryInstalled("codex");
const hasOpenCode = isBinaryInstalled("opencode");

describe("daemon E2E", () => {
  describe("listProviderModels", () => {
    test.runIf(hasCodex)(
      "returns model list for Codex provider",
      async () => {
        const ctx = await createDaemonTestContext();
        try {
          // List models for Codex provider - no agent needed
          const result = await ctx.client.listProviderModels("codex");

          // Verify response structure
          expect(result.provider).toBe("codex");
          expect(result.error).toBeNull();
          expect(result.fetchedAt).toBeTruthy();

          // Should return at least one model
          expect(result.models).toBeTruthy();
          expect(result.models.length).toBeGreaterThan(0);

          // Verify model structure
          const model = result.models[0];
          expect(model.provider).toBe("codex");
          expect(model.id).toBeTruthy();
          expect(model.label).toBeTruthy();
        } finally {
          await ctx.cleanup();
        }
      },
      60000, // 1 minute timeout
    );

    test("returns model list for Claude provider", async () => {
      const ctx = await createDaemonTestContext();
      try {
        // List models for Claude provider - no agent needed
        const result = await ctx.client.listProviderModels("claude");

        // Verify response structure
        expect(result.provider).toBe("claude");
        expect(result.error).toBeNull();
        expect(result.fetchedAt).toBeTruthy();

        // Should return at least one model
        expect(result.models).toBeTruthy();
        expect(result.models.length).toBeGreaterThan(0);

        // Verify model structure
        const model = result.models[0];
        expect(model.provider).toBe("claude");
        expect(model.id).toBeTruthy();
        expect(model.label).toBeTruthy();
      } finally {
        await ctx.cleanup();
      }
    }, 180000);

    test.runIf(hasOpenCode)(
      "returns model list for OpenCode provider",
      async () => {
        const ctx = await createDaemonTestContext();
        try {
          const result = await ctx.client.listProviderModels("opencode");

          expect(result.provider).toBe("opencode");
          expect(result.error).toBeNull();
          expect(result.fetchedAt).toBeTruthy();

          expect(result.models).toBeTruthy();
          expect(result.models.length).toBeGreaterThan(0);

          const model = result.models[0];
          expect(model.provider).toBe("opencode");
          expect(model.id).toBeTruthy();
          expect(model.label).toBeTruthy();
        } finally {
          await ctx.cleanup();
        }
      },
      60000,
    );
  });
});

test("Antigravity creates an agent and answers a prompt with real agy", async ({ skip }) => {
  const command = await findExecutable(process.env.AGY_COMMAND ?? "agy");
  if (command === null) {
    skip("agy is not resolvable");
    return;
  }
  const cwd = await mkdtemp(path.join(os.tmpdir(), "paseo-antigravity-e2e-"));
  const daemon = await createTestPaseoDaemon({
    agentClients: {},
    mcpEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(undefined, ["antigravity-provider"]),
    providerOverrides: { antigravity: { command: [command], paseoTools: { enabled: false } } },
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.10.0",
  });
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    // Snapshot reads start discovery again; await one refresh before checking readiness.
    await client.refreshProvidersSnapshot({ cwd, providers: ["antigravity"] });
    const snapshot = await client.getProvidersSnapshot({ cwd });
    expect(snapshot.entries.find((entry) => entry.provider === "antigravity")?.status).toBe(
      "ready",
    );
    const agent = await client.createAgent({
      provider: "antigravity",
      cwd,
      title: "Antigravity E2E",
    });
    expect(agent.currentModeId).toBe("full-access");
    expect(agent.availableModes?.map((mode) => mode.id)).toEqual(["full-access"]);
    const openedTimeline = await client.fetchAgentTimeline(agent.id, { limit: 100 });
    expect(openedTimeline.entries.map((entry) => entry.item)).toEqual([
      {
        type: "notification",
        level: "warning",
        message:
          "Antigravity is running with full access\nAntigravity's CLI cannot ask for permission when another app drives it, so Paseo starts it with --dangerously-skip-permissions. Every tool call, including shell commands, runs without asking.",
      },
    ]);
    await client.sendMessage(agent.id, "Reply with exactly ANTIGRAVITY_E2E_OK. No tools.");
    const result = await client.waitForFinish(agent.id, 90000);
    expect(result.status).toBe("idle");
    const timeline = await client.fetchAgentTimeline(agent.id, { limit: 100 });
    expect(
      timeline.entries.some(
        (entry) =>
          entry.item.type === "assistant_message" && entry.item.text.includes("ANTIGRAVITY_E2E_OK"),
      ),
    ).toBe(true);
  } finally {
    await client.close();
    await daemon.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 120000);

test.each(["one page", "two pages"])(
  "Antigravity lists the latest importable sessions from %s in storage order",
  async (pages) => {
    const command = [
      process.execPath,
      path.resolve(import.meta.dirname, "antigravity-session-list-fixture.cjs"),
    ];
    if (pages === "two pages") command.push("--paginated");
    const daemon = await createTestPaseoDaemon({
      agentClients: {},
      mcpEnabled: false,
      builtinPlugins: new BuiltinPluginLoader(undefined, ["antigravity-provider"]),
      providerOverrides: { antigravity: { command, paseoTools: { enabled: false } } },
    });
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      appVersion: "0.17.3",
    });
    const providers = ["antigravity"];
    try {
      await client.connect();
      await client.refreshProvidersSnapshot({ cwd: daemon.paseoHome, providers });

      const search = await client.fetchRecentProviderSessions({
        providers,
        limit: 5,
        query: "November",
      });
      expect(search.entries.map((session) => session.title)).toEqual(["Latest November session"]);
      const wide = await client.fetchRecentProviderSessions({ providers, limit: 100 });
      expect(wide.entries[0]?.title).toBe("Latest November session");
      const recent = await client.fetchRecentProviderSessions({ providers });
      expect(recent.entries).toHaveLength(20);
      expect(recent.entries[0]?.title).toBe("Latest November session");
    } finally {
      await client.close();
      await daemon.close();
    }
  },
  30_000,
);

test("Antigravity returns a late full page before Import Session times out", async () => {
  const controlDir = await mkdtemp(path.join(os.tmpdir(), "paseo-antigravity-listing-"));
  const command = [
    process.execPath,
    path.resolve(import.meta.dirname, "antigravity-session-list-fixture.cjs"),
    "--stall-after-first-page",
    controlDir,
  ];
  const daemon = await createTestPaseoDaemon({
    agentClients: {},
    mcpEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(undefined, ["antigravity-provider"]),
    providerOverrides: { antigravity: { command, paseoTools: { enabled: false } } },
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.17.3",
  });
  const providers = ["antigravity"];
  try {
    await client.connect();
    await client.refreshProvidersSnapshot({ cwd: daemon.paseoHome, providers });
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const result = client.fetchRecentProviderSessions({ providers });
    let returned = false;
    const markReturned = () => {
      returned = true;
    };
    void result.then(markReturned, markReturned);
    const firstPage = path.join(controlDir, "first-page");
    await waitForFixture(() => existsSync(firstPage), "first page requested");
    const pid = Number(await readFile(firstPage, "utf8"));
    await vi.advanceTimersByTimeAsync(59_000);
    await writeFile(path.join(controlDir, "release-first-page"), "");

    // Let real I/O deliver the page before advancing to the client deadline.
    // The provider signals a second request but never answers it.
    const secondPage = path.join(controlDir, "second-page");
    await waitForFixture(() => returned || existsSync(secondPage), "result or second page request");
    await vi.advanceTimersByTimeAsync(1_000);

    const recent = await result;
    expect(recent.entries.map((session) => session.title)).toEqual(
      Array.from({ length: 20 }, (_, index) => `September session ${index}`),
    );
    await waitForFixture(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
        throw error;
      }
    }, "listing process exited");
  } finally {
    if (vi.isFakeTimers()) {
      await vi.advanceTimersByTimeAsync(2_000);
      vi.useRealTimers();
    }
    await client.close();
    await daemon.close();
    await rm(controlDir, { recursive: true, force: true });
  }
});

async function waitForFixture(condition: () => boolean, description: string): Promise<void> {
  // Use real timers for subprocess I/O while the RPC clock is paused.
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    await delay(10);
  }
}

test("answers a directory the client never asked about with a hash it already holds", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-known-hashes-"));
  const agentClients = createTestAgentClients();
  const daemon = await createTestPaseoDaemon({
    mcpEnabled: false,
    agentClients,
    // Keep host-installed provider CLIs out of a snapshot test that only checks hash reuse.
    providerOverrides: Object.fromEntries(
      BUILTIN_PROVIDER_IDS.map((id) => [id, { enabled: id in agentClients }]),
    ),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const settled = (cwd: string) =>
    vi.waitFor(
      async () => {
        const snapshot = await client.getProvidersSnapshot({ cwd });
        expect(snapshot.entries.map((entry) => entry.status)).not.toContain("loading");
        return snapshot;
      },
      { timeout: 30_000 },
    );
  try {
    await client.connect();
    const repo = await settled(path.join(root, "repo"));
    expect(repo.entries.some((entry) => entry.status === "ready")).toBe(true);
    const worktree = path.join(root, "worktree");
    // The daemon discovers the worktree on its own; this client has no hash recorded for it.
    expect((await settled(worktree)).snapshotHash).toBe(repo.snapshotHash);

    const reply = await client.getProvidersSnapshot({
      cwd: worktree,
      knownHashes: ["another-held-hash", repo.snapshotHash!],
    });
    expect(reply).toMatchObject({
      notModified: true,
      snapshotHash: repo.snapshotHash,
      entries: [],
    });
  } finally {
    await client.close();
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

test("bundled fx requires a config entry and lists models instead of its providers", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-fx-optin-"));
  const record = path.join(root, "launches.txt");
  await writeFile(record, "");
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot: root,
    cleanup: false,
    mcpEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(undefined, ["fx-provider"]),
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.15.3",
  });
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    expect(client.getLastServerInfoMessage()?.features?.fxProvider).toBe(true);
    const before = await client.getProvidersSnapshot();
    expect(before.entries.some((entry) => entry.provider === "fx")).toBe(false);
    expect(await readFile(record, "utf8")).toBe("");

    await client.patchDaemonConfig({
      providers: {
        fx: {
          enabled: true,
          command: [process.execPath, path.resolve(import.meta.dirname, "fx-fixture.cjs")],
          env: { FX_TEST_RECORD: record },
        },
      },
    });
    const { models } = await client.listProviderModels("fx", { cwd: root });
    expect(models.map((model) => model.id)).toEqual(["fixture-small", "fixture-large"]);
  } finally {
    await client.close();
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

test("bundled Hoplite requires a config entry and removal survives restart", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-hoplite-optin-"));
  const record = path.join(root, "launches.txt");
  await writeFile(record, "");
  const options = {
    paseoHomeRoot: root,
    cleanup: false,
    mcpEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(undefined, [
      "hoplite-provider",
      "antigravity-provider",
    ]),
  };
  let daemon = await createTestPaseoDaemon(options);
  const connect = async () => {
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      appVersion: "0.11.2",
    });
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    return client;
  };
  let client = await connect();
  try {
    const before = await client.getProvidersSnapshot();
    expect(before.entries.some((entry) => entry.provider === "hoplite")).toBe(false);
    expect(before.entries.some((entry) => entry.provider === "antigravity")).toBe(true);
    expect(await readFile(record, "utf8")).toBe("");

    await client.patchDaemonConfig({
      providers: {
        hoplite: {
          enabled: true,
          command: [process.execPath, path.resolve(import.meta.dirname, "hoplite-fixture.cjs")],
          env: { HOPLITE_TEST_RECORD: record, HOPLITE_TEST_CWD: root },
        },
      },
    });
    const globalModels = await client.listProviderModels("hoplite");
    expect(globalModels.error).toBeNull();
    expect(globalModels.models).toEqual([]);
    await expect
      .poll(
        async () =>
          (await client.getProvidersSnapshot()).entries.find(
            (entry) => entry.provider === "hoplite",
          )?.status,
      )
      .toBe("ready");
    const workspaceModels = await client.listProviderModels("hoplite", { cwd: root });
    expect(workspaceModels.error).toBeNull();
    expect(workspaceModels.models.map((model) => model.id)).toEqual(["fixture-model"]);
    await client.refreshProvidersSnapshot({ providers: ["hoplite"] });
    expect((await client.listProviderModels("hoplite")).models).toEqual([]);
    expect(
      (await client.listProviderModels("hoplite", { cwd: root })).models.map((model) => model.id),
    ).toEqual(["fixture-model"]);
    const agent = await client.createAgent({
      provider: "hoplite",
      cwd: root,
      model: "fixture-model",
    });
    await client.sendMessage(agent.id, "Exercise the contributor transformer");
    await client.waitForFinish(agent.id, 10000);
    const timeline = await client.fetchAgentTimeline(agent.id, { limit: 100 });
    expect(timeline.entries.map((entry) => entry.item)).toContainEqual(
      expect.objectContaining({
        type: "tool_call",
        name: "Hoplite workspace",
        status: "completed",
      }),
    );
    await client.archiveAgent(agent.id);
    expect(await readFile(record, "utf8")).toContain("launch");

    await client.patchDaemonConfig({ providers: { hoplite: { enabled: false } } });
    expect(
      (await client.getProvidersSnapshot()).entries.find((entry) => entry.provider === "hoplite")
        ?.enabled,
    ).toBe(false);
    await client.close();
    await daemon.close();
    daemon = await createTestPaseoDaemon({
      ...options,
      workDir: daemon.workDir,
      providerOverrides: loadConfig(daemon.paseoHome, { env: {} }).providerOverrides,
    });
    client = await connect();
    expect(
      (await client.getProvidersSnapshot()).entries.find((entry) => entry.provider === "hoplite")
        ?.enabled,
    ).toBe(false);
    await client.patchDaemonConfig({ removeProviders: ["hoplite"] });
    expect(
      (await client.getProvidersSnapshot()).entries.some((entry) => entry.provider === "hoplite"),
    ).toBe(false);
    expect((await client.getDaemonConfig()).config.providers?.hoplite).toBeUndefined();
    const persisted = JSON.parse(
      await readFile(path.join(daemon.paseoHome, "config.json"), "utf8"),
    );
    expect(persisted.agents?.providers?.hoplite).toBeUndefined();
    const launchesAfterRemoval = await readFile(record, "utf8");
    await client.close();
    await daemon.close();
    daemon = await createTestPaseoDaemon({
      ...options,
      workDir: daemon.workDir,
      providerOverrides: loadConfig(daemon.paseoHome, { env: {} }).providerOverrides,
    });
    client = await connect();
    const restarted = await client.getProvidersSnapshot();
    expect(restarted.entries.some((entry) => entry.provider === "hoplite")).toBe(false);
    expect(restarted.entries.map((entry) => entry.provider)).toEqual(
      before.entries.map((entry) => entry.provider),
    );
    expect(await readFile(record, "utf8")).toBe(launchesAfterRemoval);
    await client.patchDaemonConfig({ providers: { hoplite: { enabled: false } } });
    expect(
      (await client.getProvidersSnapshot()).entries.find((entry) => entry.provider === "hoplite")
        ?.enabled,
    ).toBe(false);
  } finally {
    await client.close();
    await daemon.close();
    await rm(root, { recursive: true, force: true });
    await rm(daemon.workDir, { recursive: true, force: true });
  }
}, 60000);

test("provider installation reaches the client: version unchanged, Install link when missing", async () => {
  const version = "  codex-cli 0.200.0-alpha+local (build 7)\n";
  const codex = Object.assign(createTestAgentClient("codex"), {
    installation: {
      installUrl: "https://example.com/codex/install",
      async inspect() {
        return { status: "installed" as const, version };
      },
    },
  });
  const daemon = await createTestPaseoDaemon({
    agentClients: { codex },
    mcpEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(undefined, ["muse-provider"]),
    providerOverrides: { muse: { command: ["paseo-e2e-missing-muse"] } },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    expect(client.getLastServerInfoMessage()?.features?.providerInstallation).toBe(true);
    await expect(client.inspectProviderInstallation("codex")).resolves.toMatchObject({
      provider: "codex",
      error: null,
      installation: {
        installUrl: "https://example.com/codex/install",
        inspection: { status: "installed", version },
      },
    });
    await expect(client.inspectProviderInstallation("muse")).resolves.toMatchObject({
      provider: "muse",
      error: null,
      installation: {
        installUrl: "https://paseo.sh/docs/muse-code",
        inspection: { status: "not_installed" },
      },
    });
  } finally {
    await client.close();
    await daemon.close();
  }
}, 60000);

test("provider update checks reach the client: versions unchanged, failures inconclusive", async () => {
  const versions = ["  0.300.0-beta+x\n", "nightly (unstable)"];
  const message = "  Restart Codex to finish\n";
  let codexChecks = 0;
  const codex = Object.assign(createTestAgentClient("codex"), {
    installation: {
      async checkForUpdates() {
        codexChecks += 1;
        return { status: "available" as const, versions, message };
      },
    },
  });
  const claude = Object.assign(createTestAgentClient("claude"), {
    installation: {
      async checkForUpdates(): Promise<never> {
        throw new Error("release channel unreachable");
      },
    },
  });
  const daemon = await createTestPaseoDaemon({
    agentClients: { codex, claude },
    mcpEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(undefined, ["muse-provider"]),
    providerOverrides: { muse: { command: ["paseo-e2e-missing-muse"] } },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    await expect(client.checkProviderUpdates("codex")).resolves.toMatchObject({
      provider: "codex",
      error: null,
      updateCheck: { status: "available", versions, message },
    });
    await client.checkProviderUpdates("codex");
    expect(codexChecks).toBe(1);
    await client.checkProviderUpdates("codex", { refresh: true });
    expect(codexChecks).toBe(2);

    await expect(client.checkProviderUpdates("claude")).resolves.toMatchObject({
      error: null,
      updateCheck: { status: "error", message: "release channel unreachable" },
    });
    await expect(client.checkProviderUpdates("muse")).resolves.toMatchObject({
      error: null,
      updateCheck: { status: "unknown", message: "Not installed" },
    });
  } finally {
    await client.close();
    await daemon.close();
  }
}, 60000);

test("a provider update outlives the client that started it and a new client reads it", async () => {
  let version = "1.0.0";
  let updates = 0;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const codex = Object.assign(createTestAgentClient("codex"), {
    installation: {
      async inspect() {
        return { status: "installed" as const, version };
      },
      async update({ report }: { report: (event: { type: "stdout"; text: string }) => void }) {
        updates += 1;
        report({ type: "stdout", text: " step 1\r\n" });
        await finished;
        report({ type: "stdout", text: " step 2\n" });
        version = "2.0.0";
        return { status: "succeeded" as const, message: " Restart agents \n" };
      },
    },
  });
  const daemon = await createTestPaseoDaemon({
    agentClients: { codex },
    mcpEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(undefined, []),
  });
  const first = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const second = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await first.connect();
    await expect(first.inspectProviderInstallation("codex")).resolves.toMatchObject({
      installation: { canUpdate: true, inspection: { version: "1.0.0" } },
    });
    const firstObservation = first.observeProviderUpdates("codex");
    const firstOutput: string[] = [];
    firstObservation.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type === "provider.installation.update.progress")
          firstOutput.push(...message.payload.output.map((entry) => entry.text));
      },
    });
    await expect(firstObservation.ready).resolves.toMatchObject({ update: null });
    const started = await first.updateProvider("codex");
    expect(started).toMatchObject({ error: null, update: { operation: { status: "running" } } });
    await expect.poll(() => firstOutput).toEqual([" step 1\r\n"]);
    await first.close();

    await second.connect();
    const joined = await second.updateProvider("codex");
    expect(joined.update?.operation.id).toBe(started.update?.operation.id);
    expect(updates).toBe(1);

    const observation = second.observeProviderUpdates("codex");
    let latest: { status: string; message?: string } | null = null;
    const output: string[] = [];
    observation.subscribe({
      snapshot: (snapshot) => {
        latest = snapshot.update?.operation ?? null;
        output.splice(0, output.length, ...(snapshot.update?.output ?? []).map((e) => e.text));
      },
      update: (message) => {
        if (message.type !== "provider.installation.update.progress") return;
        latest = message.payload.operation;
        output.push(...message.payload.output.map((entry) => entry.text));
      },
    });
    await expect(observation.ready).resolves.toMatchObject({
      update: {
        operation: { status: "running" },
        output: [{ type: "stdout", text: " step 1\r\n" }],
      },
    });
    finish();
    await expect
      .poll(() => latest)
      .toMatchObject({ status: "succeeded", message: " Restart agents \n" });
    expect(output).toEqual([" step 1\r\n", " step 2\n"]);
    await expect(second.inspectProviderInstallation("codex")).resolves.toMatchObject({
      installation: { inspection: { version: "2.0.0" } },
    });
    await observation.release();
  } finally {
    finish();
    await first.close().catch(() => undefined);
    await second.close();
    await daemon.close();
  }
}, 60000);

test("bundled goose lists configured providers and switches models across providers", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-goose-models-"));
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot: root,
    cleanup: false,
    mcpEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(undefined, ["goose-provider"]),
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.16.0",
  });
  const openRouterModel = "openrouter/anthropic/claude-sonnet-4.5";
  const openAiModel = "openai/gpt-4o";
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    expect(client.getLastServerInfoMessage()?.features?.gooseProvider).toBe(true);
    expect(
      (await client.getProvidersSnapshot()).entries.some((entry) => entry.provider === "goose"),
    ).toBe(false);

    await client.patchDaemonConfig({
      providers: {
        goose: {
          enabled: true,
          command: [process.execPath, path.resolve(import.meta.dirname, "goose-fixture.cjs")],
        },
      },
    });
    const catalog = await client.listProviderModels("goose", { cwd: root });
    expect(catalog.error).toBeNull();
    expect(catalog.models.map((model) => [model.id, model.isDefault === true])).toEqual([
      [openRouterModel, true],
      [openAiModel, false],
    ]);

    const agent = await client.createAgent({ provider: "goose", cwd: root, model: openAiModel });
    await client.sendMessage(agent.id, "Which provider and model are you running?");
    expect((await client.waitForFinish(agent.id, 10_000)).status).toBe("idle");
    await client.setAgentModel(agent.id, openRouterModel);
    await client.sendMessage(agent.id, "Which provider and model are you running now?");
    expect((await client.waitForFinish(agent.id, 10_000)).status).toBe("idle");
    expect((await client.fetchAgent(agent.id))?.agent.model).toBe(openRouterModel);
    const timeline = await client.fetchAgentTimeline(agent.id, { limit: 100 });
    expect(
      timeline.entries.flatMap(({ item }) =>
        item.type === "assistant_message" ? [item.text] : [],
      ),
    ).toEqual([openAiModel, openRouterModel]);
  } finally {
    await client.close();
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

// Saves a chat with a thinking level the fixture rejects after load, then restarts the daemon.
async function withRestartedThinkingChat(
  { loadModel, savedMode }: { loadModel: string; savedMode?: string },
  run: (client: DaemonClient, agentId: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-acp-thinking-resume-"));
  const options = {
    paseoHomeRoot: root,
    workDir: path.join(root, "static"),
    cleanup: false,
    mcpEnabled: false,
    pluginsEnabled: false,
    providerOverrides: {
      "thinking-fixture": {
        extends: "acp" as const,
        label: "Thinking fixture",
        env: {
          ACP_TEST_LOAD_MODEL: loadModel,
          ACP_TEST_SAVED_MODE: savedMode ?? "",
        },
        command: [
          process.execPath,
          path.join(import.meta.dirname, "acp-thinking-resume-fixture.cjs"),
        ],
      },
    },
  };
  try {
    const first = await createDaemonTestContext(options);
    let agentId: string;
    try {
      const agent = await first.client.createAgent({
        provider: "thinking-fixture",
        cwd: root,
        model: "second-model",
        modeId: savedMode,
        thinkingOptionId: "max",
      });
      agentId = agent.id;
      expect(agent.thinkingOptionId).toBe("max");
      await first.client.sendMessage(agentId, "Save this conversation");
      expect((await first.client.waitForFinish(agentId, 10_000)).status).toBe("idle");
    } finally {
      await first.cleanup();
    }

    const restarted = await createDaemonTestContext(options);
    try {
      await run(restarted.client, agentId);
    } finally {
      await restarted.cleanup();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test.each([
  { scenario: "the saved model loaded", loadModel: "second-model", savedMode: undefined },
  { scenario: "the saved model restored", loadModel: "startup-model", savedMode: undefined },
  { scenario: "the saved mode restored", loadModel: "second-model", savedMode: "plan" },
])(
  "reopens an ACP chat with a rejected saved thinking level with $scenario",
  async ({ loadModel, savedMode }) => {
    await withRestartedThinkingChat({ loadModel, savedMode }, async (client, agentId) => {
      await client.refreshAgent(agentId);
      const timeline = await client.fetchAgentTimeline(agentId, { limit: 40 });
      expect(timeline.entries.map(({ item }) => item)).toContainEqual(
        expect.objectContaining({
          type: "assistant_message",
          text: "Response from the saved session",
        }),
      );
      expect((await client.fetchAgent(agentId))?.agent.runtimeInfo?.thinkingOptionId).toBe("high");

      // Interactive writes still surface a provider rejection.
      await expect(client.setAgentThinkingOption(agentId, "max")).rejects.toThrow("Invalid params");
      await client.setAgentThinkingOption(agentId, "low");
      expect((await client.fetchAgent(agentId))?.agent).toMatchObject({
        thinkingOptionId: "low",
        runtimeInfo: { thinkingOptionId: "low" },
      });
    });
  },
  60_000,
);

test("publishes the thinking level returned by a live ACP mode switch", async () => {
  await withRestartedThinkingChat(
    { loadModel: "second-model", savedMode: "plan" },
    async (client, agentId) => {
      await client.setAgentThinkingOption(agentId, "low");

      await client.setAgentMode(agentId, "agent");
      await client.setAgentMode(agentId, "plan");
      expect((await client.fetchAgent(agentId))?.agent).toMatchObject({
        thinkingOptionId: "high",
        runtimeInfo: { modeId: "plan", thinkingOptionId: "high" },
      });

      await client.setAgentThinkingOption(agentId, "low");
      await client.setAgentModel(agentId, "startup-model");
      await client.setAgentModel(agentId, "second-model");
      expect((await client.fetchAgent(agentId))?.agent).toMatchObject({
        thinkingOptionId: "low",
        runtimeInfo: { model: "second-model", thinkingOptionId: "low" },
      });
    },
  );
}, 60_000);

test("set_daemon_config_request rejects invalid provider patches and strips unknown wire fields without failing siblings", async () => {
  const ctx = await createDaemonTestContext();
  try {
    const beforeConfig = await ctx.client.getDaemonConfig();

    await expect(
      ctx.client.patchDaemonConfig({
        providers: { Bad_Id: { enabled: false } },
      }),
    ).rejects.toThrow();

    await expect(
      ctx.client.patchDaemonConfig({
        providers: { "my-claude": { extends: "claude" } },
      }),
    ).rejects.toThrow();

    await expect(
      ctx.client.patchDaemonConfig({
        providers: { "missing-cmd-acp": { extends: "acp", label: "Missing Cmd" } },
      }),
    ).rejects.toThrow();

    const afterRejectedConfig = await ctx.client.getDaemonConfig();
    expect(afterRejectedConfig.config.providers).toEqual(beforeConfig.config.providers);
    const persistedPath = path.join(ctx.daemon.paseoHome, "config.json");
    // The daemon may never have written config.json before this point.
    const persisted = JSON.parse(
      await readFile(persistedPath, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "{}";
        throw error;
      }),
    );
    expect(persisted.agents?.providers).toBeUndefined();

    const patched = await ctx.client.patchDaemonConfig({
      providers: {
        claude: { enabled: false, unknownFutureField: 123 } as Record<string, unknown>,
      },
    });
    expect(patched.config.providers.claude).toEqual({ enabled: false });
    expect(
      (patched.config.providers.claude as Record<string, unknown> | undefined)?.unknownFutureField,
    ).toBeUndefined();
    const persistedAfterValidPatch = JSON.parse(await readFile(persistedPath, "utf8"));
    expect(persistedAfterValidPatch.agents?.providers?.claude).toEqual({ enabled: false });
  } finally {
    await ctx.cleanup();
  }
}, 30_000);

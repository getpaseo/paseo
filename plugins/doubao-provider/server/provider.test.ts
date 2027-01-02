import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ProviderEvent, ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDoubaoProvider } from "./provider.js";

function isCatalogEvent(
  event: ProviderEvent,
): event is Extract<ProviderEvent, { type: "catalog" }> {
  return event.type === "catalog";
}

function isSessionReady(event: ProviderEvent): boolean {
  return event.type === "session.ready";
}

const directories: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

interface FakeDoubaoOptions {
  versionOutput?: string;
  failVersion?: boolean;
  authStatusOutput?: string;
  failAuthStatus?: boolean;
}

function createFakeDoubaoScript(options: FakeDoubaoOptions = {}): string {
  const versionOutput = options.versionOutput ?? "doubao 2.42.1";
  const authStatusOutput =
    options.authStatusOutput ?? "登录成功，账号已通过验证\n用户 ID：123456\n设备 ID：789012";

  return `
    const args = process.argv.slice(2);
    if (process.env.PASEO_DOUBAO_HOST_ONLY) process.exit(2);
    if (args.includes("--version")) {
      if (${JSON.stringify(Boolean(options.failVersion))}) process.exit(1);
      process.stdout.write(${JSON.stringify(versionOutput)} + "\\n");
      process.exit(0);
    }
    if (args[0] === "auth" && args[1] === "status") {
      if (${JSON.stringify(Boolean(options.failAuthStatus))}) {
        process.stderr.write("not logged in\\n");
        process.exit(1);
      }
      process.stdout.write(${JSON.stringify(authStatusOutput)} + "\\n");
      process.exit(0);
    }

    const { createInterface } = require("node:readline");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");

    const EFFORTS_BY_MODEL = {
      "person-deepseek-v4-1-flash-261017": [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra high" },
        { value: "max", name: "Maximum" },
      ],
      "seed-lite-7b": [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    };

    let currentModel = "person-deepseek-v4-1-flash-261017";
    let currentEffort = "high";

    function buildConfigOptions() {
      const efforts = EFFORTS_BY_MODEL[currentModel] || EFFORTS_BY_MODEL["seed-lite-7b"];
      const validEffort = efforts.some((e) => e.value === currentEffort) ? currentEffort : efforts[0].value;
      currentEffort = validEffort;
      return [
        {
          type: "select",
          id: "model",
          name: "Model",
          category: "model",
          currentValue: currentModel,
          options: [
            { value: "person-deepseek-v4-1-flash-261017", name: "DeepSeek V4.1 Flash" },
            { value: "seed-lite-7b", name: "Doubao 2.1 Lite" },
          ],
        },
        {
          type: "select",
          id: "effort",
          name: "Reasoning effort",
          category: "thought_level",
          currentValue: validEffort,
          options: efforts,
        },
      ];
    }

    createInterface({ input: process.stdin }).on("line", (line) => {
      const message = JSON.parse(line);
      if (message.method === "initialize") {
        send({
          id: message.id,
          result: {
            protocolVersion: message.params.protocolVersion,
            agentInfo: { name: "doubao", version: "2.42.1" },
            agentCapabilities: { loadSession: true },
          },
        });
      } else if (message.method === "session/new") {
        send({
          id: message.id,
          result: {
            sessionId: "doubao-session-1",
            modes: {
              currentModeId: "default",
              availableModes: [
                { id: "default", name: "Always ask" },
                { id: "auto", name: "Ask when risky" },
                { id: "bypass_permissions", name: "Allow all" },
                { id: "plan", name: "Plan" },
              ],
            },
            models: {
              currentModelId: currentModel,
              availableModels: [
                { modelId: "person-deepseek-v4-1-flash-261017", name: "DeepSeek V4.1 Flash" },
                { modelId: "seed-lite-7b", name: "Doubao 2.1 Lite" },
              ],
            },
            configOptions: buildConfigOptions(),
          },
        });
      } else if (message.method === "session/set_config_option") {
        if (message.params.configId === "model") {
          currentModel = message.params.value;
        send({
          method: "session/update",
          params: {
            sessionId: "doubao-session-1",
            update: {
              sessionUpdate: "available_commands_update",
              availableCommands: [
                { name: "init", description: "Create or update AGENTS.md." },
                { name: "review", description: "Review a merge request." },
                { name: "compact", description: "Compact the current conversation." },
                { name: "word", description: "Create and edit Word documents." },
              ],
            },
          },
        });
        }
        send({
          id: message.id,
          result: { configOptions: buildConfigOptions() },
        });
      }
    });
  `;
}

async function createFakeLaunch(options: FakeDoubaoOptions = {}): Promise<{
  directory: string;
  launch: ProviderLaunch;
}> {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-doubao-test-"));
  directories.push(directory);
  const scriptPath = path.join(directory, "fake-doubao.cjs");
  await writeFile(scriptPath, createFakeDoubaoScript(options), "utf8");
  return {
    directory,
    launch: {
      command: process.execPath,
      args: [scriptPath, "acp", "serve"],
      env: {},
    },
  };
}

describe("doubao-provider", () => {
  it("registers default-on doubao provider with doubao acp serve and on_demand catalog", () => {
    const provider = createDoubaoProvider();
    expect(provider.id).toBe("doubao-acp");
    expect(provider.label).toBe("Doubao CLI (ACP)");
    expect(provider.command).toEqual(["doubao", "acp", "serve"]);
    expect(provider.catalogRefresh).toBe("on_demand");
    expect(provider.requiresConfiguration).toBeUndefined();
    expect(provider.launchWrap).toBe(true);
  });

  it("discovers per-model thinking options, mode metadata, and built-in vs skill commands", async () => {
    const { directory, launch } = await createFakeLaunch();
    const provider = createDoubaoProvider({ initialCommandsTimeoutMs: 2_000 });
    const connection = await provider.connect({
      launch,
      versions: [1],
      capabilities: ["prompt.message", "prompt.command", "session.configure", "permission"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    let catalogEvent: Extract<ProviderEvent, { type: "catalog" }> | undefined;
    try {
      await connection.send({ type: "catalog", requestId: "catalog-1", cwd: directory });
      await expect
        .poll(
          () => {
            catalogEvent = events.find(isCatalogEvent);
            return catalogEvent;
          },
          { timeout: 5_000 },
        )
        .toBeDefined();
      await connection.send({
        type: "session.open",
        requestId: "open-1",
        sessionId: "paseo-doubao-1",
        config: {
          cwd: directory,
          model: "seed-lite-7b",
          env: {},
          mcpServers: {},
          settings: {},
          persist: false,
        },
        history: "skip",
      });
      await expect.poll(() => events.some(isSessionReady), { timeout: 5_000 }).toBe(true);
    } finally {
      await connection.close();
    }

    const catalog = catalogEvent!.catalog;

    const deepseek = catalog.models.find((m) => m.id === "person-deepseek-v4-1-flash-261017");
    const lite = catalog.models.find((m) => m.id === "seed-lite-7b");
    expect(deepseek?.thinkingOptions?.map((o) => o.id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(lite?.thinkingOptions?.map((o) => o.id)).toEqual(["low", "medium", "high"]);

    expect(catalog.modes).toEqual([
      {
        id: "default",
        label: "Always ask",
        permissionTier: "safe",
        colorTier: "safe",
        icon: "Shield",
      },
      {
        id: "auto",
        label: "Ask when risky",
        permissionTier: "moderate",
        colorTier: "moderate",
        icon: "ShieldCheck",
      },
      {
        id: "bypass_permissions",
        label: "Allow all",
        permissionTier: "dangerous",
        colorTier: "dangerous",
        isUnattended: true,
        icon: "ShieldOff",
      },
      {
        id: "plan",
        label: "Plan",
        permissionTier: "safe",
        colorTier: "safe",
        icon: "ShieldEllipsis",
      },
    ]);

    const commandsEvent = events.find(
      (event): event is Extract<ProviderEvent, { type: "session.commands" }> =>
        event.type === "session.commands" && event.sessionId === "paseo-doubao-1",
    );
    expect(commandsEvent?.commands).toEqual([
      { name: "init", description: "Create or update AGENTS.md.", kind: "command" },
      { name: "review", description: "Review a merge request.", kind: "command" },
      { name: "compact", description: "Compact the current conversation.", kind: "command" },
      { name: "word", description: "Create and edit Word documents.", kind: "skill" },
    ]);
  });

  it("inspects Doubao CLI installation version", async () => {
    const provider = createDoubaoProvider();
    vi.stubEnv("PASEO_DOUBAO_HOST_ONLY", "1");
    const signal = new AbortController().signal;
    expect(await provider.installation!.inspect!({ signal })).toEqual({
      status: "not_installed",
    });

    const { launch } = await createFakeLaunch({ versionOutput: "doubao 2.42.1" });
    expect(
      await provider.installation!.inspect!({
        launch: { ...launch, resolved: true },
        signal,
      }),
    ).toEqual({
      status: "installed",
      version: "2.42.1",
    });

    const failed = await createFakeLaunch({ failVersion: true });
    expect(
      await provider.installation!.inspect!({
        launch: { ...failed.launch, resolved: true },
        signal,
      }),
    ).toEqual({ status: "installed" });
  });

  it("checks sign-in status via `doubao auth status`", async () => {
    const provider = createDoubaoProvider();

    const missing = await provider.status!({});
    expect(missing.available).toBe(false);
    expect(missing.diagnostic).toContain("@bytedance/doubao-cli");

    vi.stubEnv("PASEO_DOUBAO_HOST_ONLY", "1");
    const signedIn = await createFakeLaunch();
    expect(await provider.status!({ launch: signedIn.launch })).toEqual({
      available: true,
      diagnostic: "Signed in",
    });

    const signedOutExit = await createFakeLaunch({ failAuthStatus: true });
    const outRes = await provider.status!({ launch: signedOutExit.launch });
    expect(outRes.available).toBe(false);
    expect(outRes.diagnostic).toContain("doubao login");

    const signedOutText = await createFakeLaunch({ authStatusOutput: "当前未登录" });
    const textRes = await provider.status!({ launch: signedOutText.launch });
    expect(textRes.available).toBe(false);
    expect(textRes.diagnostic).toContain("doubao login");
  });

  it("distinguishes unknown status output and launch failures from signed-out users", async () => {
    const provider = createDoubaoProvider();
    const { launch, directory } = await createFakeLaunch({
      authStatusOutput: "Unknown command. See --help",
    });
    expect(await provider.status!({ launch })).toMatchObject({
      available: false,
      diagnostic: expect.stringContaining("Unrecognized"),
    });
    expect(
      await provider.status!({
        launch: { ...launch, command: path.join(directory, "missing-cli") },
      }),
    ).toMatchObject({
      available: false,
      diagnostic: expect.stringContaining("Could not run"),
    });
  });
});

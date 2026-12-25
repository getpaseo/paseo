import type { SessionMessageInfo } from "@opencode/client";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { z } from "zod";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import type { PaseoToolCatalog } from "../../tools/types.js";
import { PaseoToolInputError } from "../../tools/types.js";
import { AgentManager } from "../../agent-manager.js";
import { TestAgentStorage as AgentStorage } from "../../../test-utils/agent-storage.js";
import { ProviderSnapshotManager } from "../../provider-snapshot-manager.js";
import { createTestAgentClients } from "../../../test-utils/fake-agent-client.js";
import { createTestAgentMessages } from "../../../test-utils/agent-messages.js";
import { createPaseoAgentToolManifest, createPaseoToolCatalog } from "../../tools/paseo-tools.js";
import { createTestProjectConfigStore } from "../../../../test-utils/project-config-store.js";
import { serializePaseoToolInputParameters } from "../../tools/paseo-tool-serialization.js";
import {
  OpenCodeBridge,
  decorateOpenCodeV2Env,
  loadOpenCodeBridgePluginArtifact,
  materializeOpenCodeV2Plugin,
} from "./bridge.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function createCatalog(): PaseoToolCatalog {
  const tool = {
    name: "echo_context",
    title: "Echo context",
    description: "Returns the supplied value.",
    inputSchema: { value: z.string() },
    async handler(input: unknown) {
      const parsed = z
        .object({ value: z.string().min(2, "value must be at least 2 characters") })
        .strict()
        .safeParse(input);
      if (!parsed.success) throw new PaseoToolInputError(parsed.error.message, parsed.error.issues);
      return { content: [{ type: "text", text: parsed.data.value }] };
    },
  };
  const tools = new Map([[tool.name, tool]]);
  return {
    tools,
    getTool(name) {
      return tools.get(name);
    },
    async executeTool(name, input, context) {
      const definition = tools.get(name);
      if (!definition) throw new Error(`Unknown tool: ${name}`);
      return await definition.handler(input, context ?? {});
    },
  };
}

function readPluginOptions(env: Record<string, string>): {
  baseUrl: string;
  token: string;
  callerAgentId?: string;
  pluginUrl: string;
} {
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT) as {
    plugin: Array<[string, { baseUrl: string; token: string; callerAgentId?: string }]>;
  };
  const [pluginUrl, options] = config.plugin[0];
  return { ...options, pluginUrl };
}

describe("OpenCodeBridge", () => {
  test("discovers only the requested session's catalog and retains global discovery", async () => {
    const paseoHome = await mkdtemp(path.join(tmpdir(), "paseo-opencode-discovery-"));
    temporaryDirectories.push(paseoHome);
    const bridge = new OpenCodeBridge({ paseoHome, logger: createTestLogger() });
    const catalog = createCatalog();
    bridge.setManifestCatalogFactory(() => catalog);
    await bridge.start();
    const unbind = bridge.bindSession({ sessionId: "bound", env: {}, tools: catalog });
    bridge.bindSession({ sessionId: "disabled", env: {} });
    try {
      const { baseUrl, token } = bridge.sharedV2Connection();
      async function discover(query: string) {
        const response = await fetch(`${baseUrl}/_internal/opencode/tools${query}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        return { status: response.status, body: await response.json() };
      }
      const expected = {
        status: 200,
        body: {
          tools: [
            {
              name: "echo_context",
              title: "Echo context",
              description: "Returns the supplied value.",
              inputSchema: serializePaseoToolInputParameters(catalog.getTool("echo_context")!),
            },
          ],
          mcpTools: [],
        },
      };
      expect(await discover("")).toEqual(expected);
      expect(await discover("?sessionID=bound")).toEqual(expected);
      expect(await discover("?sessionID=disabled")).toEqual({
        status: 200,
        body: { tools: [], mcpTools: [] },
      });
      const missing = {
        status: 404,
        body: { error: "OpenCode session is not bound to a Paseo agent" },
      };
      expect(await discover("?sessionID=unknown")).toEqual(missing);
      expect(await discover("?sessionID=")).toEqual(missing);
      unbind();
      expect(await discover("?sessionID=bound")).toEqual(missing);
    } finally {
      await bridge.close();
    }
  });

  test("registers and executes session-only tools without exposing them to other sessions", async () => {
    const paseoHome = await mkdtemp(path.join(tmpdir(), "paseo-opencode-session-tools-"));
    temporaryDirectories.push(paseoHome);
    const bridge = new OpenCodeBridge({ paseoHome, logger: createTestLogger() });
    const builtin = createCatalog();
    const pluginTool = {
      name: "plugin_action",
      description: "Run a session-specific plugin action.",
      inputSchema: { value: z.string() },
    };
    const tools = new Map([...builtin.tools, [pluginTool.name, pluginTool] as const]);
    const calls: unknown[] = [];
    const author: PaseoToolCatalog = {
      tools,
      getTool: (name) => tools.get(name),
      executeTool: async (name, input, context) => {
        if (name !== pluginTool.name) return builtin.executeTool(name, input, context);
        calls.push(input);
        return { content: [{ type: "text", text: "Plugin action complete" }] };
      },
    };
    bridge.setManifestCatalogFactory(() => builtin);
    await bridge.start();
    bridge.bindSession({ sessionId: "author/one", env: {}, tools: author });
    bridge.bindSession({ sessionId: "other", env: {}, tools: builtin });
    bridge.bindSession({ sessionId: "disabled", env: {} });
    try {
      const registered = new Map<string, V2TestTool>();
      const hooks: Array<(input: V2TestContext) => Promise<void>> = [];
      const dispose = await setupBoundV2Plugin(
        bridge,
        {
          tool: {
            transform: async (transform) => {
              transform({
                add: (tool) => {
                  registered.set(tool.name, tool);
                },
              });
              return { dispose: async () => undefined };
            },
          },
          session: {
            context: async () => [],
            get: async ({ sessionID }) => ({
              parentID: sessionID === "child" ? "author/one" : undefined,
            }),
            hook: async (_name, hook) => {
              hooks.push(hook);
              return { dispose: async () => undefined };
            },
          },
        },
        ["author/one", "other", "disabled"],
      );
      try {
        expect([...registered.keys()]).toEqual([
          "paseo_structured_output",
          "paseo_echo_context",
          `paseo_${pluginTool.name}`,
        ]);
        const submit = registered.get(`paseo_${pluginTool.name}`)!;
        expect(submit.input).toEqual(serializePaseoToolInputParameters(pluginTool));
        const visibleTools = [
          ["author/one", ["paseo_echo_context", `paseo_${pluginTool.name}`, "native"]],
          ["child", ["paseo_echo_context", `paseo_${pluginTool.name}`, "native"]],
          ["other", ["paseo_echo_context", "native"]],
          ["disabled", ["native"]],
          ["unrelated", ["native"]],
        ] as const;
        for (const [sessionID, expected] of visibleTools) {
          const input = {
            sessionID,
            tools: Object.fromEntries([...registered.keys(), "native"].map((name) => [name, {}])),
          };
          for (const hook of hooks) await hook(input);
          expect(Object.keys(input.tools)).toEqual(expected);
        }
        await expect(
          submit.execute({ value: "revision" }, { sessionID: "author/one" }),
        ).resolves.toMatchObject({ content: [{ type: "text", text: "Plugin action complete" }] });
        await expect(
          submit.execute({ value: "child revision" }, { sessionID: "child" }),
        ).resolves.toMatchObject({ content: [{ type: "text", text: "Plugin action complete" }] });
        await expect(submit.execute({}, { sessionID: "other" })).rejects.toThrow(
          "Paseo tool not found",
        );
        await expect(submit.execute({}, { sessionID: "disabled" })).rejects.toThrow(
          "Paseo tools are disabled",
        );
        await expect(submit.execute({}, { sessionID: "unrelated" })).rejects.toThrow("not bound");
        expect(calls).toEqual([{ value: "revision" }, { value: "child revision" }]);
        await expect(
          registered
            .get("paseo_echo_context")!
            .execute({ value: "builtin" }, { sessionID: "other" }),
        ).resolves.toMatchObject({ content: [{ type: "text", text: "builtin" }] });
      } finally {
        await dispose();
      }
    } finally {
      await bridge.close();
    }
  });

  test("v1 plugin exposes caller-scoped plugin tools without leaking them to other sessions", async () => {
    const paseoHome = await mkdtemp(path.join(tmpdir(), "paseo-opencode-v1-plugin-tools-"));
    temporaryDirectories.push(paseoHome);
    const bridge = new OpenCodeBridge({ paseoHome, logger: createTestLogger() });
    const builtin = createCatalog();
    const pluginTool = {
      name: "plugin_action",
      title: "Plugin action",
      description: "Run a caller-scoped plugin action.",
      inputSchema: { topic: z.string() },
      group: "plugin" as const,
      scope: "agent" as const,
      permission: "workspace.write" as const,
      async handler(input: unknown) {
        return {
          content: [
            {
              type: "text",
              text: `Plugin topic: ${z.object({ topic: z.string() }).parse(input).topic}`,
            },
          ],
        };
      },
    };
    const tools = new Map([...builtin.tools, [pluginTool.name, pluginTool] as const]);
    const author: PaseoToolCatalog = {
      tools,
      getTool: (name) => tools.get(name),
      executeTool: async (name, input, context) => {
        const tool = tools.get(name);
        if (!tool) throw new Error(`Unknown tool: ${name}`);
        return await tool.handler(input, context ?? {});
      },
    };
    bridge.setManifestCatalogFactory((callerAgentId) =>
      callerAgentId === "agent-author" ? author : builtin,
    );
    await bridge.start();
    const releaseAuthor = bridge.bindSession({
      sessionId: "author-session",
      env: {},
      tools: author,
    });
    const releaseOther = bridge.bindSession({
      sessionId: "other-session",
      env: {},
      tools: builtin,
    });
    const releaseDisabled = bridge.bindSession({ sessionId: "disabled-session", env: {} });
    try {
      const scopedOptions = readPluginOptions(
        bridge.decorateServerEnv({}, { callerAgentId: "agent-author" }),
      );
      expect(scopedOptions.callerAgentId).toBe("agent-author");
      const pluginModule = await import(scopedOptions.pluginUrl);
      const scopedHooks = await pluginModule.default({}, scopedOptions);
      expect(Object.keys(scopedHooks.tool)).toEqual(["paseo_echo_context", "paseo_plugin_action"]);
      const asked: unknown[] = [];
      await expect(
        scopedHooks.tool.paseo_plugin_action.execute(
          { topic: "opening chat" },
          {
            sessionID: "author-session",
            ask: async (request: unknown) => void asked.push(request),
          },
        ),
      ).resolves.toMatchObject({
        output: "Plugin topic: opening chat",
        metadata: { paseoTool: pluginTool.name },
      });
      expect(asked).toEqual([
        {
          permission: "paseo_plugin_action",
          patterns: ["*"],
          always: ["*"],
          metadata: {},
        },
      ]);
      await expect(
        scopedHooks.tool.paseo_plugin_action.execute(
          { topic: "other" },
          { sessionID: "other-session", ask: async () => undefined },
        ),
      ).rejects.toThrow("Paseo tool not found: plugin_action");
      await expect(
        scopedHooks.tool.paseo_plugin_action.execute(
          { topic: "disabled" },
          { sessionID: "disabled-session", ask: async () => undefined },
        ),
      ).rejects.toThrow("Paseo tools are disabled for this session");

      const sharedOptions = readPluginOptions(bridge.decorateServerEnv({}));
      expect(sharedOptions.callerAgentId).toBeUndefined();
      const sharedHooks = await pluginModule.default({}, sharedOptions);
      expect(Object.keys(sharedHooks.tool)).toEqual(["paseo_echo_context"]);
      await expect(
        sharedHooks.tool.paseo_echo_context.execute(
          { value: "shared" },
          { sessionID: "other-session", ask: async () => undefined },
        ),
      ).resolves.toMatchObject({ output: "shared" });

      const headers = { Authorization: `Bearer ${scopedOptions.token}` };
      async function manifestFor(query: string) {
        const response = await fetch(`${scopedOptions.baseUrl}/_internal/opencode/tools${query}`, {
          headers,
        });
        return { status: response.status, body: await response.json() };
      }
      const scopedManifest = await manifestFor("?callerAgentId=agent-author");
      expect(scopedManifest.status).toBe(200);
      expect(
        z
          .object({ tools: z.array(z.object({ name: z.string() })) })
          .parse(scopedManifest.body)
          .tools.map((tool) => tool.name),
      ).toEqual(["echo_context", "plugin_action"]);
      const otherManifest = await manifestFor("?callerAgentId=agent-other");
      expect(otherManifest.status).toBe(200);
      expect(
        z
          .object({ tools: z.array(z.object({ name: z.string() })) })
          .parse(otherManifest.body)
          .tools.map((tool) => tool.name),
      ).toEqual(["echo_context"]);
      expect(await manifestFor("?callerAgentId=")).toEqual({
        status: 400,
        body: { error: "OpenCode tool manifest requires a non-empty callerAgentId" },
      });
      expect(await manifestFor("?sessionID=author-session&callerAgentId=agent-author")).toEqual({
        status: 400,
        body: { error: "OpenCode tool manifest accepts one of sessionID or callerAgentId" },
      });
    } finally {
      releaseAuthor();
      releaseOther();
      releaseDisabled();
      await bridge.close();
    }
  });

  test("advertises agent-scoped schemas that execute through both bridge plugins", async () => {
    const paseoHome = await mkdtemp(path.join(tmpdir(), "paseo-opencode-manifest-"));
    temporaryDirectories.push(paseoHome);
    const logger = createTestLogger();
    const clients = createTestAgentClients();
    const agentStorage = new AgentStorage(path.join(paseoHome, "agents"), logger);
    const agentManager = new AgentManager({ clients, registry: agentStorage, logger });
    const providerSnapshotManager = new ProviderSnapshotManager({ logger, extraClients: clients });
    const agentMessages = createTestAgentMessages({ agentManager, agentStorage, logger });
    const dependencies = {
      agentManager,
      agentStorage,
      providerSnapshotManager,
      projectConfigStore: createTestProjectConfigStore(),
      logger,
      agentMessages: () => agentMessages,
    };
    const bridge = new OpenCodeBridge({ paseoHome, logger });
    await bridge.start();
    bridge.setManifestCatalogFactory(() => createPaseoAgentToolManifest(dependencies));
    try {
      const parent = await agentManager.createAgent(
        { provider: "codex", cwd: paseoHome },
        undefined,
        { workspaceId: "manifest-workspace" },
      );
      const catalog = createPaseoToolCatalog({ ...dependencies, callerAgentId: parent.id });
      bridge.bindSession({ sessionId: "bound", env: {}, tools: catalog });
      const plugin = readPluginOptions(bridge.decorateServerEnv({}));
      const response = await fetch(`${plugin.baseUrl}/_internal/opencode/tools`, {
        headers: { Authorization: `Bearer ${plugin.token}` },
      });
      expect(response.status).toBe(200);
      const manifest = z
        .object({
          tools: z.array(
            z.object({
              name: z.string(),
              description: z.string(),
              inputSchema: z.record(z.string(), z.unknown()),
            }),
          ),
        })
        .parse(await response.json());
      const definitions = new Map(manifest.tools.map((tool) => [tool.name, tool]));
      const createDefinition = definitions.get("create_agent")!;
      const sendDefinition = definitions.get("send_agent_prompt")!;
      const topLevelCatalog = createPaseoToolCatalog(dependencies);
      expect(
        serializePaseoToolInputParameters(topLevelCatalog.getTool("create_agent")!),
      ).toMatchObject({
        properties: { subscribe: { default: false } },
      });
      expect(
        serializePaseoToolInputParameters(topLevelCatalog.getTool("send_agent_prompt")!).properties,
      ).not.toHaveProperty("notifyOnFinish");
      const ajv = new Ajv2020({ useDefaults: true, strict: false });
      const createInput = {
        title: "Bridge child",
        provider: "codex/gpt-5.4",
        initialPrompt: "Hello",
        subscribe: false,
      };
      expect(ajv.compile(createDefinition.inputSchema)(createInput)).toBe(true);

      const tools = new Map<string, V2TestTool>();
      const dispose = await setupBoundV2Plugin(
        bridge,
        {
          tool: {
            transform: async (transform) => {
              transform({
                add: (tool) => {
                  tools.set(tool.name, tool);
                },
              });
              return { dispose: async () => undefined };
            },
          },
          session: {
            context: async () => [],
            get: async () => ({ parentID: "bound" }),
            hook: async () => ({ dispose: async () => undefined }),
          },
        },
        ["bound"],
      );
      try {
        const created = await tools
          .get("paseo_create_agent")!
          .execute(createInput, { sessionID: "bound" });
        const children = agentManager.listAgents().filter((agent) => agent.id !== parent.id);
        expect(children).toHaveLength(1);
        const child = children[0]!;
        expect(created).toMatchObject({
          content: [{ type: "text", text: expect.stringContaining(child.id) }],
        });
        expect(child.workspaceId).toBe("manifest-workspace");
        expect([...definitions.keys()]).toEqual([...catalog.tools.keys()]);
        for (const definition of manifest.tools) {
          const accepted = catalog.getTool(definition.name)!;
          expect(definition.inputSchema).toEqual(serializePaseoToolInputParameters(accepted));
          expect(definition.description).toBe(accepted.description);
          expect(tools.get(`paseo_${definition.name}`)!.input).toEqual(definition.inputSchema);
        }
        expect(createDefinition.inputSchema).toMatchObject({
          properties: { detached: { default: false } },
        });
        expect(createDefinition.inputSchema.properties).toHaveProperty("subscribe");
        expect(createDefinition.inputSchema.properties).toHaveProperty("background");
        expect(sendDefinition.inputSchema.properties).not.toHaveProperty("notifyOnFinish");
        await catalog.executeTool("create_agent", {
          ...createInput,
          title: "Background child",
          background: true,
        });
        expect(
          agentManager.listAgents().find((agent) => agent.config.title === "Background child"),
        ).toMatchObject({ background: true });

        const v1Module = await import(plugin.pluginUrl);
        const hooks = await v1Module.default({}, plugin);
        expect(Object.keys(hooks.tool.paseo_create_agent.args)).toEqual(
          Object.keys(
            z.record(z.string(), z.unknown()).parse(createDefinition.inputSchema.properties),
          ),
        );
        await expect
          .poll(() => agentManager.getAgent(child.id)?.lifecycle, { timeout: 10_000 })
          .toBe("idle");
        const sendInput = { agentId: child.id, prompt: "Hello again" };
        expect(ajv.compile(sendDefinition.inputSchema)(sendInput)).toBe(true);
        await expect(
          hooks.tool.paseo_send_agent_prompt.execute(sendInput, {
            sessionID: "bound",
            ask: async () => undefined,
          }),
        ).resolves.toMatchObject({
          output: expect.stringContaining('"disposition":"turn_started"'),
        });
        await agentMessages.waitForDispatch(child.id, new AbortController().signal);
      } finally {
        await dispose();
      }
    } finally {
      await agentMessages.close();
      await bridge.close();
      await Promise.all(
        agentManager.listAgents().map((agent) => agentManager.closeAgent(agent.id)),
      );
      await agentManager.flushForShutdown();
      await providerSnapshotManager.shutdown();
    }
  });

  test("loads packaged bundle bytes without invoking source compilation", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-opencode-artifact-"));
    temporaryDirectories.push(root);
    const moduleUrl = pathToFileURL(path.join(root, "bridge.js")).href;
    const bundle = Buffer.from("export default async () => ({})");
    await writeFile(path.join(root, "bridge-plugin.bundle.mjs"), bundle);
    const compileSource = vi.fn(async () => {
      throw new Error("packaged runtime must not compile");
    });

    await expect(loadOpenCodeBridgePluginArtifact(moduleUrl, compileSource)).resolves.toEqual(
      bundle,
    );
    expect(compileSource).not.toHaveBeenCalled();

    await rm(path.join(root, "bridge-plugin.bundle.mjs"));
    await expect(loadOpenCodeBridgePluginArtifact(moduleUrl, compileSource)).rejects.toThrow(
      "artifact is missing",
    );
    expect(compileSource).not.toHaveBeenCalled();
  });

  test("allows source modules to compile the development artifact", async () => {
    const artifact = new Uint8Array([1, 2, 3]);
    const compileSource = vi.fn(async () => artifact);
    const moduleUrl = new URL("./bridge.ts", import.meta.url).href;

    await expect(loadOpenCodeBridgePluginArtifact(moduleUrl, compileSource)).resolves.toBe(
      artifact,
    );
    expect(compileSource).toHaveBeenCalledWith(
      fileURLToPath(new URL("./bridge-plugin.mjs", moduleUrl)),
    );
  });

  test("builds the unbound tool manifest when OpenCode first requests it", async () => {
    const paseoHome = await mkdtemp(path.join(tmpdir(), "paseo-opencode-bridge-"));
    temporaryDirectories.push(paseoHome);
    const builds: string[] = [];
    const bridge = new OpenCodeBridge({ paseoHome, logger: createTestLogger() });
    await bridge.start();
    try {
      bridge.setManifestCatalogFactory(() => {
        builds.push("first");
        return createCatalog();
      });
      bridge.setManifestCatalogFactory(() => {
        builds.push("second");
        return createCatalog();
      });
      expect(builds).toEqual([]);

      const plugin = readPluginOptions(bridge.decorateServerEnv({}));
      const headers = { Authorization: `Bearer ${plugin.token}` };
      const readToolNames = async () => {
        const response = await fetch(`${plugin.baseUrl}/_internal/opencode/tools`, { headers });
        const manifest = (await response.json()) as { tools: Array<{ name: string }> };
        return manifest.tools.map((tool) => tool.name);
      };
      expect(await readToolNames()).toEqual(["echo_context"]);
      expect(await readToolNames()).toEqual(["echo_context"]);
      expect(builds).toEqual(["second"]);

      bridge.setManifestCatalogFactory(null);
      expect(await readToolNames()).toEqual([]);
    } finally {
      await bridge.close();
    }
  });

  test("serves authenticated session context and caller-scoped tools", async () => {
    const paseoHome = await mkdtemp(path.join(tmpdir(), "paseo-opencode-bridge-"));
    temporaryDirectories.push(paseoHome);
    const catalog = createCatalog();
    const executedInputs: unknown[] = [];
    const executeTool = catalog.executeTool;
    catalog.executeTool = async (name, input, context) => {
      executedInputs.push(input);
      return await executeTool(name, input, context);
    };
    const bridge = new OpenCodeBridge({ paseoHome, logger: createTestLogger() });
    await bridge.start();
    bridge.setManifestCatalogFactory(() => catalog);
    const release = bridge.bindSession({
      sessionId: "ses_one",
      env: {
        PASEO_AGENT_ID: "agent-one",
        PASEO_AGENT_CWD: "/workspace/one",
        CUSTOM_VALUE: "one",
      },
      tools: catalog,
    });

    try {
      const plugin = readPluginOptions(bridge.decorateServerEnv({}));
      expect(plugin.pluginUrl).toMatch(/^file:/);

      const unauthorized = await fetch(
        `${plugin.baseUrl}/_internal/opencode/sessions/ses_one/context`,
      );
      expect(unauthorized.status).toBe(401);

      const headers = { Authorization: `Bearer ${plugin.token}` };
      const context = await fetch(`${plugin.baseUrl}/_internal/opencode/sessions/ses_one/context`, {
        headers,
      });
      expect(await context.json()).toEqual({
        env: {
          PASEO_AGENT_ID: "agent-one",
          PASEO_AGENT_CWD: "/workspace/one",
          CUSTOM_VALUE: "one",
        },
      });

      const manifest = await fetch(`${plugin.baseUrl}/_internal/opencode/tools`, { headers });
      expect(await manifest.json()).toEqual({
        tools: [
          {
            name: "echo_context",
            title: "Echo context",
            description: "Returns the supplied value.",
            inputSchema: {
              type: "object",
              properties: { value: { type: "string" } },
              required: ["value"],
              $schema: "https://json-schema.org/draft/2020-12/schema",
            },
          },
        ],
        mcpTools: [],
      });

      const execution = await fetch(
        `${plugin.baseUrl}/_internal/opencode/sessions/ses_one/tools/echo_context`,
        {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ value: "correct agent" }),
        },
      );
      expect(await execution.json()).toEqual({
        content: [{ type: "text", text: "correct agent" }],
      });

      const pluginModule = await import(plugin.pluginUrl);
      const hooks = await pluginModule.default(
        { client: { session: { get: async () => ({ data: {} }) } } },
        {
          baseUrl: plugin.baseUrl,
          token: plugin.token,
        },
      );
      const asked: unknown[] = [];
      await expect(
        hooks.tool.paseo_echo_context.execute(
          { value: "through bundled plugin" },
          { sessionID: "ses_one", ask: async (request: unknown) => void asked.push(request) },
        ),
      ).resolves.toMatchObject({ output: "through bundled plugin" });
      expect(asked).toEqual([
        { permission: "paseo_echo_context", patterns: ["*"], always: ["*"], metadata: {} },
      ]);
      asked.length = 0;
      await expect(
        hooks.tool.paseo_echo_context.execute(
          { value: "x" },
          { sessionID: "ses_one", ask: async () => undefined },
        ),
      ).rejects.toThrow("value: value must be at least 2 characters");

      executedInputs.length = 0;
      await expect(
        hooks.tool.paseo_echo_context.execute(
          { value: "rejected" },
          {
            sessionID: "ses_one",
            ask: async () => {
              throw new Error("The user rejected permission to use this specific tool call.");
            },
          },
        ),
      ).rejects.toThrow("rejected permission");
      expect(executedInputs).toEqual([]);

      release();
      const pluginError = vi.spyOn(console, "error").mockImplementation(() => undefined);
      await expect(
        hooks["shell.env"]({ cwd: "/workspace/one", sessionID: "ses_one" }, { env: {} }),
      ).rejects.toThrow("not bound");
      expect(pluginError).toHaveBeenCalledWith(
        "[paseo-opencode-plugin] shell.env failed",
        expect.objectContaining({ sessionID: "ses_one", error: expect.stringContaining("bound") }),
      );
      pluginError.mockRestore();
      const released = await fetch(
        `${plugin.baseUrl}/_internal/opencode/sessions/ses_one/context`,
        { headers },
      );
      expect(released.status).toBe(404);
    } finally {
      release();
      await bridge.close();
    }
  });

  test("v2 plugin filters caller tools and inherits child session bindings", async () => {
    const paseoHome = await mkdtemp(path.join(tmpdir(), "paseo-opencode-v2-scope-"));
    temporaryDirectories.push(paseoHome);
    const catalog = createCatalog();
    const bridge = new OpenCodeBridge({ paseoHome, logger: createTestLogger() });
    bridge.setManifestCatalogFactory(() => catalog);
    await bridge.start();
    const release = bridge.bindSession({ sessionId: "parent", env: {}, tools: catalog });
    const releaseDisabled = bridge.bindSession({ sessionId: "disabled", env: {} });
    try {
      const pluginUrl = await bridge.materializeV2Plugin();
      const env = decorateOpenCodeV2Env({}, pluginUrl);
      expect(decorateOpenCodeV2Env(env, pluginUrl)).toEqual(env);
      const tools = new Map<string, V2TestTool>();
      let filter!: (input: V2TestContext) => Promise<void>;
      const dispose = await setupBoundV2Plugin(
        bridge,
        {
          tool: {
            transform: async (transform) => {
              transform({
                add: (tool) => {
                  tools.set(tool.name, tool);
                },
              });
              return { dispose: async () => undefined };
            },
          },
          session: {
            context: async () => [],
            get: async ({ sessionID }) => ({ parentID: sessionID === "child" ? "parent" : "" }),
            hook: async (_name, callback) => {
              filter = callback;
              return { dispose: async () => undefined };
            },
          },
        },
        ["parent", "disabled"],
      );
      const allowed: V2TestContext = {
        sessionID: "child",
        tools: { paseo_echo_context: {}, native: {} },
      };
      await filter(allowed);
      expect(Object.keys(allowed.tools)).toEqual(["paseo_echo_context", "native"]);
      const disabled: V2TestContext = {
        sessionID: "disabled",
        tools: { paseo_echo_context: {}, native: {} },
      };
      await filter(disabled);
      expect(Object.keys(disabled.tools)).toEqual(["native"]);
      const unrelated: V2TestContext = {
        sessionID: "unrelated",
        tools: { paseo_echo_context: {}, native: {} },
      };
      await filter(unrelated);
      expect(Object.keys(unrelated.tools)).toEqual(["native"]);
      await expect(
        tools.get("paseo_echo_context")!.execute({ value: "child result" }, { sessionID: "child" }),
      ).resolves.toMatchObject({ content: [{ type: "text", text: "child result" }] });
      await expect(
        tools.get("paseo_echo_context")!.execute({ value: "blocked" }, { sessionID: "disabled" }),
      ).rejects.toMatchObject({
        message: "Paseo tools are disabled for this session",
        status: 403,
      });
      await dispose();
    } finally {
      release();
      releaseDisabled();
      await bridge.close();
    }
  });

  test("v2 plugin preserves create_agent validation errors from the daemon", async () => {
    const paseoHome = await mkdtemp(path.join(tmpdir(), "paseo-opencode-v2-errors-"));
    temporaryDirectories.push(paseoHome);
    const logger = createTestLogger();
    const providerSnapshotManager = new ProviderSnapshotManager({ logger });
    const catalog = createPaseoToolCatalog({
      agentManager: new AgentManager({ logger }),
      agentStorage: new AgentStorage(paseoHome, logger),
      providerSnapshotManager,
      projectConfigStore: createTestProjectConfigStore(),
      logger,
    });
    const bridge = new OpenCodeBridge({ paseoHome, logger });
    bridge.setManifestCatalogFactory(() => catalog);
    await bridge.start();
    const release = bridge.bindSession({ sessionId: "caller", env: {}, tools: catalog });
    try {
      const options = bridge.sharedV2Connection();
      const tools = new Map<string, V2TestTool>();
      const dispose = await setupBoundV2Plugin(
        bridge,
        {
          tool: {
            transform: async (transform: (editor: { add(tool: V2TestTool): void }) => void) => {
              transform({ add: (tool) => tools.set(tool.name, tool) });
              return { dispose: async () => undefined };
            },
          },
          session: {
            context: async () => [],
            get: async () => ({ parentID: "" }),
            hook: async () => ({ dispose: async () => undefined }),
          },
        },
        ["caller"],
      );
      try {
        const input = { provider: "codex", title: "Invalid provider", initialPrompt: "Hello" };
        const response = await fetch(
          `${options.baseUrl}/_internal/opencode/sessions/caller/tools/create_agent`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${options.token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(input),
          },
        );
        expect(response.status).toBe(400);
        const payload = await response.json();
        expect(payload).toMatchObject({ error: "Invalid tool input", issues: expect.any(Array) });
        await expect(
          tools.get("paseo_create_agent")!.execute(input, { sessionID: "caller" }),
        ).rejects.toMatchObject({
          status: 400,
          message: expect.stringContaining(
            "Invalid tool input: provider: provider must use the <provider>/<model> format",
          ),
        });
      } finally {
        await dispose();
      }
    } finally {
      release();
      await bridge.close();
      await providerSnapshotManager.shutdown();
    }
  });

  test("OpenCode plugins return the screenshot and its text", async () => {
    const paseoHome = await mkdtemp(path.join(tmpdir(), "paseo-opencode-v2-image-"));
    temporaryDirectories.push(paseoHome);
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const screenshot = {
      name: "browser_screenshot",
      title: "Browser screenshot",
      description: "Captures the page.",
      inputSchema: {},
      async handler() {
        return {
          content: [
            { type: "text", text: "Captured browser screenshot." },
            { type: "image", data: png, mimeType: "image/png" },
          ],
        };
      },
    };
    const tools = new Map([[screenshot.name, screenshot]]);
    const catalog: PaseoToolCatalog = {
      tools,
      getTool: (name) => tools.get(name),
      executeTool: async (name, input, context) =>
        await tools.get(name)!.handler(input, context ?? {}),
    };
    const bridge = new OpenCodeBridge({ paseoHome, logger: createTestLogger() });
    bridge.setManifestCatalogFactory(() => catalog);
    await bridge.start();
    const release = bridge.bindSession({ sessionId: "session", env: {}, tools: catalog });
    try {
      const plugin = readPluginOptions(bridge.decorateServerEnv({}));
      const hooks = await (await import(plugin.pluginUrl)).default({}, plugin);
      await expect(
        hooks.tool.paseo_browser_screenshot.execute(
          {},
          { sessionID: "session", ask: async () => {} },
        ),
      ).resolves.toMatchObject({
        output: "Captured browser screenshot.",
        attachments: [{ type: "file", mime: "image/png", url: `data:image/png;base64,${png}` }],
      });

      const pluginTools = new Map<string, V2TestTool>();
      const dispose = await setupBoundV2Plugin(
        bridge,
        {
          tool: {
            transform: async (transform) => {
              transform({ add: (tool) => pluginTools.set(tool.name, tool) });
              return { dispose: async () => undefined };
            },
          },
          session: {
            context: async () => [],
            get: async () => ({ parentID: undefined }),
            hook: async () => ({ dispose: async () => undefined }),
          },
        },
        ["session"],
      );
      const result = await pluginTools
        .get("paseo_browser_screenshot")!
        .execute({}, { sessionID: "session" });
      expect(result).toMatchObject({
        content: [
          { type: "text", text: "Captured browser screenshot." },
          { type: "file", mime: "image/png", uri: `data:image/png;base64,${png}` },
        ],
      });
      await dispose();
    } finally {
      release();
      await bridge.close();
    }
  });

  test("v2 structured output validates values and clears its tool on ordinary turns", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-opencode-v2-structured-"));
    temporaryDirectories.push(root);
    const pluginUrl = await materializeOpenCodeV2Plugin(root);
    const module: {
      default: { setup(context: V2TestPluginContext): Promise<() => Promise<void>> };
    } = await import(pathToFileURL(path.join(fileURLToPath(pluginUrl), "server.js")).href);
    const schema = {
      type: "object",
      properties: { answer: { type: "integer" } },
      required: ["answer"],
      additionalProperties: false,
    };
    const history: SessionMessageInfo[] = [
      {
        id: "user",
        type: "user",
        text: "answer",
        time: { created: 1 },
        metadata: { paseoOutputSchema: schema },
      },
    ];
    const tools = new Map<string, V2TestTool>();
    let hook!: (input: V2TestContext) => Promise<void>;
    const dispose = await module.default.setup({
      options: { mode: "structured-only" },
      location: { directory: root },
      tool: {
        transform: async (transform) => {
          transform({
            add: (tool) => {
              tools.set(tool.name, tool);
            },
          });
          return { dispose: async () => undefined };
        },
      },
      session: {
        context: async () => history,
        get: async () => ({ parentID: "parent" }),
        hook: async (_name, callback) => {
          hook ??= callback;
          return { dispose: async () => undefined };
        },
      },
    });
    try {
      const context: V2TestContext = {
        sessionID: "session",
        tools: { paseo_structured_output: {} },
        system: [],
      };
      await hook(context);
      expect(context.tools.paseo_structured_output.input).toMatchObject({
        properties: { value: schema },
      });
      const tool = tools.get("paseo_structured_output")!;
      await expect(
        tool.execute({ value: { answer: "wrong" } }, { sessionID: "session" }),
      ).rejects.toThrow("Invalid structured output");
      await expect(
        tool.execute({ value: { answer: 42 } }, { sessionID: "session" }),
      ).resolves.toMatchObject({ metadata: { paseoStructuredOutput: { answer: 42 } } });
      history.push({ id: "next", type: "user", text: "ordinary", time: { created: 2 } });
      await hook(context);
      expect(context.tools).toEqual({});
      await expect(
        tool.execute({ value: { answer: 42 } }, { sessionID: "session" }),
      ).rejects.toThrow("no structured-output request");
    } finally {
      await dispose();
    }
  });

  test("packages the v2 bridge as a directory with a server entry point", async () => {
    const paseoHome = await mkdtemp(path.join(tmpdir(), "paseo-opencode-v2-package-"));
    temporaryDirectories.push(paseoHome);
    const bridge = new OpenCodeBridge({ paseoHome, logger: createTestLogger() });
    await bridge.start();
    try {
      expect(
        (await readdir(path.join(paseoHome, "runtime", "opencode"))).filter((name) =>
          name.startsWith("paseo-v2-"),
        ),
      ).toEqual([]);
      const pluginUrl = await bridge.materializeV2Plugin();
      const env = decorateOpenCodeV2Env(
        {
          OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins: ["user-plugin"] }),
        },
        pluginUrl,
      );
      const config = z
        .object({ plugins: z.tuple([z.literal("user-plugin"), z.object({ package: z.string() })]) })
        .parse(JSON.parse(env.OPENCODE_CONFIG_CONTENT));
      const directory = fileURLToPath(config.plugins[1].package);
      expect((await stat(directory)).isDirectory()).toBe(true);
      const entry = await readFile(path.join(directory, "server.js"), "utf8");
      expect(entry).toContain('id: "paseo"');
      expect(await readFile(path.join(directory, "state.mjs"), "utf8")).toBe(
        await readFile(new URL("./v2/state.mjs", import.meta.url), "utf8"),
      );
      const manifest = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
      expect(manifest).toMatchObject({ type: "module", exports: { "./server": "./server.js" } });
    } finally {
      await bridge.close();
    }
  });

  test("runs a session's MCP tools with their structured results and stops them on disconnect", async () => {
    const paseoHome = await mkdtemp(path.join(tmpdir(), "paseo-opencode-bridge-mcp-"));
    temporaryDirectories.push(paseoHome);
    const bridge = new OpenCodeBridge({ paseoHome, logger: createTestLogger() });
    await bridge.start();
    const started = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<unknown>();
    const release = bridge.bindSession({
      sessionId: "ses_mcp",
      env: {},
      mcp: {
        tools: [
          { name: "hub_lookup", description: "Look up", inputSchema: { type: "object" } },
          { name: "hub_wait", description: "Wait", inputSchema: { type: "object" } },
        ],
        instructions: "Use the lookup.",
        async execute(name, _input, signal) {
          if (name === "hub_lookup")
            return { content: [], structuredContent: { answer: "the lookup value" } };
          started.resolve();
          signal?.addEventListener("abort", () => stopped.resolve(signal.reason));
          return await new Promise(() => {});
        },
      },
    });
    try {
      const { baseUrl, token } = bridge.sharedV2Connection();
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
      const route = (tool: string) =>
        `${baseUrl}/_internal/opencode/sessions/ses_mcp/mcp-tools/${tool}`;
      const context = await fetch(`${baseUrl}/_internal/opencode/sessions/ses_mcp/context?tools`, {
        headers,
      });
      expect(await context.json()).toMatchObject({ mcpInstructions: "Use the lookup." });

      const lookup = await fetch(route("hub_lookup"), { method: "POST", headers, body: "{}" });
      expect(await lookup.json()).toEqual({
        content: [{ type: "text", text: expect.stringContaining("the lookup value") }],
        structuredContent: { answer: "the lookup value" },
      });

      // OpenCode aborts the request when the user stops the turn.
      const abort = new AbortController();
      const waiting = fetch(route("hub_wait"), {
        method: "POST",
        headers,
        body: "{}",
        signal: abort.signal,
      }).catch(() => undefined);
      await started.promise;
      abort.abort();
      await waiting;
      await expect(stopped.promise).resolves.toEqual(
        new Error("OpenCode tool request was aborted"),
      );
    } finally {
      release();
      await bridge.close();
    }
  });

  test("returns actionable 4xx responses for invalid bridge requests", async () => {
    const paseoHome = await mkdtemp(path.join(tmpdir(), "paseo-opencode-bridge-errors-"));
    temporaryDirectories.push(paseoHome);
    const bridge = new OpenCodeBridge({ paseoHome, logger: createTestLogger() });
    await bridge.start();
    const catalog = createCatalog();
    bridge.bindSession({ sessionId: "ses_errors", env: {}, tools: catalog });
    const expectedErrorCatalog: PaseoToolCatalog = {
      tools: new Map([
        [
          "expected_error",
          {
            name: "expected_error",
            description: "Throws an expected tool error.",
            inputSchema: {},
            async handler() {
              throw new PaseoToolInputError("Agent not found: missing-agent");
            },
          },
        ],
        [
          "internal_error",
          {
            name: "internal_error",
            description: "Throws an internal error.",
            inputSchema: {},
            async handler() {
              throw new Error("Provider unavailable");
            },
          },
        ],
      ]),
      getTool(name) {
        return this.tools.get(name);
      },
      async executeTool(name, input, context) {
        const tool = this.tools.get(name);
        if (!tool) throw new Error(`Unknown tool: ${name}`);
        return tool.handler(input, context ?? {});
      },
    };
    bridge.bindSession({ sessionId: "ses_expected_error", env: {}, tools: expectedErrorCatalog });

    try {
      const plugin = readPluginOptions(bridge.decorateServerEnv({}));
      const headers = {
        Authorization: `Bearer ${plugin.token}`,
        "Content-Type": "application/json",
      };
      const invalidInput = await fetch(
        `${plugin.baseUrl}/_internal/opencode/sessions/ses_errors/tools/echo_context`,
        { method: "POST", headers, body: JSON.stringify({ value: "ok", extra: true }) },
      );
      expect(invalidInput.status).toBe(400);
      expect(await invalidInput.json()).toEqual({
        error: "Invalid tool input",
        issues: [
          {
            code: "unrecognized_keys",
            keys: ["extra"],
            path: [],
            message: 'Unrecognized key: "extra"',
          },
        ],
      });

      const unknownTool = await fetch(
        `${plugin.baseUrl}/_internal/opencode/sessions/ses_errors/tools/missing`,
        { method: "POST", headers, body: "{}" },
      );
      expect(unknownTool.status).toBe(404);
      expect(await unknownTool.json()).toEqual({ error: "Paseo tool not found: missing" });

      const malformedBody = await fetch(
        `${plugin.baseUrl}/_internal/opencode/sessions/ses_errors/tools/echo_context`,
        { method: "POST", headers, body: "{" },
      );
      expect(malformedBody.status).toBe(400);
      expect(await malformedBody.json()).toEqual({ error: "Malformed JSON request body" });

      const expectedError = await fetch(
        `${plugin.baseUrl}/_internal/opencode/sessions/ses_expected_error/tools/expected_error`,
        { method: "POST", headers, body: "{}" },
      );
      expect(expectedError.status).toBe(400);
      expect(await expectedError.json()).toEqual({ error: "Agent not found: missing-agent" });

      const internalError = await fetch(
        `${plugin.baseUrl}/_internal/opencode/sessions/ses_expected_error/tools/internal_error`,
        { method: "POST", headers, body: "{}" },
      );
      expect(internalError.status).toBe(500);
      expect(await internalError.json()).toEqual({ error: "Provider unavailable" });
    } finally {
      await bridge.close();
    }
  });

  test("preserves user OpenCode config while installing one content-addressed plugin", async () => {
    const paseoHome = await mkdtemp(path.join(tmpdir(), "paseo-opencode-bridge-config-"));
    temporaryDirectories.push(paseoHome);
    const bridge = new OpenCodeBridge({ paseoHome, logger: createTestLogger() });
    await bridge.start();

    try {
      const first = bridge.decorateServerEnv({
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          model: "provider/model",
          plugin: ["user-plugin"],
        }),
      });
      const second = bridge.decorateServerEnv(first);
      const config = JSON.parse(second.OPENCODE_CONFIG_CONTENT) as {
        model: string;
        plugin: Array<string | [string, unknown]>;
      };

      expect(config.model).toBe("provider/model");
      expect(config.plugin[0]).toBe("user-plugin");
      expect(config.plugin).toHaveLength(2);
      expect(config.plugin[1]?.[0]).toMatch(/paseo-[a-f0-9]{64}\.mjs$/);
    } finally {
      await bridge.close();
    }
  });
});

interface V2TestTool {
  name: string;
  input?: unknown;
  execute(input: unknown, call: { sessionID: string }): Promise<unknown>;
}
interface V2TestContext {
  sessionID: string;
  tools: Record<string, { input?: unknown }>;
  system?: Array<{ type: "text"; text: string }>;
}
interface V2TestPluginContext {
  options: Record<string, string>;
  location?: { directory: string };
  tool: {
    transform(
      callback: (editor: { add(tool: V2TestTool): void }) => void,
    ): Promise<{ dispose(): Promise<void> }>;
  };
  session: {
    context(input: { sessionID: string }): Promise<SessionMessageInfo[]>;
    get(input: { sessionID: string }): Promise<{ parentID: string | undefined }>;
    hook(
      name: string,
      callback: (input: V2TestContext) => Promise<void>,
    ): Promise<{ dispose(): Promise<void> }>;
  };
}

async function setupBoundV2Plugin(
  bridge: OpenCodeBridge,
  context: Pick<V2TestPluginContext, "tool" | "session">,
  sessionIds: string[],
): Promise<() => Promise<void>> {
  const directory = fileURLToPath(await bridge.materializeV2Plugin());
  const module = await import(pathToFileURL(path.join(directory, "server.js")).href);
  let bind!: (input: { sessionID: string; baseUrl: string; token: string }) => Promise<unknown>;
  const dispose: () => Promise<void> = await module.default.setup({
    ...context,
    options: {},
    location: { directory },
    rpc: {
      register: async (_definition: unknown, handlers: { bind: typeof bind }) => {
        bind = handlers.bind;
        return { dispose: async () => undefined };
      },
    },
  });
  for (const sessionID of sessionIds) await bind({ sessionID, ...bridge.sharedV2Connection() });
  return dispose;
}

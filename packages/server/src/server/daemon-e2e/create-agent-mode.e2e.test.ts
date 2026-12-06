import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test } from "vitest";
import { BuiltinPluginLoader } from "../plugins/builtin/index.js";
import { createDaemonTestContext } from "../test-utils/index.js";

test("an attended MCP caller can discover and supply a cross-provider child mode", async () => {
  const artifacts = path.join(process.cwd(), ".artifacts");
  await mkdir(artifacts, { recursive: true });
  const root = await mkdtemp(path.join(artifacts, "create-agent-mode-"));
  const ctx = await createDaemonTestContext({ paseoHomeRoot: root, mcpEnabled: true });
  const mcp = new Client({ name: "mode-contract-test", version: "1" });
  try {
    const parent = await ctx.client.createAgent({
      provider: "claude",
      cwd: root,
      modeId: "auto",
      title: "Attended parent",
    });
    await mcp.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${ctx.daemon.port}/mcp/agents?callerAgentId=${parent.id}`),
      ),
    );
    const { tools } = await mcp.listTools();
    const create = tools.find((tool) => tool.name === "create_agent");
    expect.soft(create?.description).toContain("settings.modeId");

    const args = {
      provider: "codex/gpt-5.4-mini",
      title: "Cross-provider child",
      initialPrompt: "Reply with OK",
    };
    const refused = await mcp.callTool({ name: "create_agent", arguments: args });
    expect(refused.isError).toBe(true);
    expect.soft(refused.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining("Pass an explicit mode in settings.modeId"),
      }),
    ]);
    expect((await ctx.client.fetchAgents({ subscribe: {} })).entries).toHaveLength(1);

    const inspected = await mcp.callTool({
      name: "inspect_provider",
      arguments: { provider: "codex" },
    });
    expect(inspected.isError).not.toBe(true);
    expect(inspected.structuredContent).toMatchObject({
      modes: expect.arrayContaining([expect.objectContaining({ id: "auto" })]),
    });
    const created = await mcp.callTool({
      name: "create_agent",
      arguments: { ...args, settings: { modeId: "auto" } },
    });
    expect(created.isError).not.toBe(true);
    expect(created.structuredContent).toMatchObject({ type: "codex", currentModeId: "auto" });
    const childId = (created.structuredContent as { agentId: string }).agentId;
    expect((await ctx.client.fetchAgent(childId))?.agent.currentModeId).toBe("auto");
    expect((await ctx.client.waitForFinish(childId, 5000)).status).toBe("idle");
  } finally {
    await mcp.close();
    await ctx.cleanup();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

// Advertises the modes `agy acp` does, none of which carries Paseo metadata over ACP.
const FAKE_AGY = `
const { createInterface } = require("node:readline");
if (process.argv.includes("--version")) {
  console.log("1.5.25");
  process.exit(0);
}
let mode = "default";
const select = (id, currentValue, values) => ({
  id, name: id, category: id, type: "select", currentValue,
  options: values.map((value) => ({ value, name: value })),
});
const configOptions = () => [
  select("model", "gemini", ["gemini"]),
  select("mode", mode, ["default", "accept-edits", "auto", "plan"]),
];
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
  else if (method === "session/new") {
    mode = "default";
    send({ id, result: { sessionId: "native", configOptions: configOptions() } });
    send({ method: "session/update", params: { sessionId: "native", update: {
      sessionUpdate: "available_commands_update", availableCommands: [] } } });
  } else if (method === "session/set_config_option") {
    if (params.configId === "mode") mode = params.value;
    send({ id, result: { configOptions: configOptions() } });
  } else if (id !== undefined) send({ id, result: { stopReason: "end_turn" } });
});
`;

test("constrained callers create Antigravity agents only within their mode ceiling", async () => {
  const artifacts = path.join(process.cwd(), ".artifacts");
  await mkdir(artifacts, { recursive: true });
  const root = await mkdtemp(path.join(artifacts, "antigravity-mode-ceiling-"));
  const agy = path.join(root, "agy.cjs");
  await writeFile(agy, FAKE_AGY);
  const ctx = await createDaemonTestContext({
    paseoHomeRoot: root,
    mcpEnabled: true,
    builtinPlugins: new BuiltinPluginLoader(undefined, ["antigravity-provider"]),
    providerOverrides: { antigravity: { command: [process.execPath, agy, "acp"] } },
  });
  const clients: Client[] = [];

  async function createAntigravityChildAs(callerModeId: string) {
    const caller = await ctx.client.createAgent({
      provider: "claude",
      cwd: root,
      modeId: "default",
      title: `Caller in ${callerModeId}`,
    });
    // The fake client rejects Claude's mode ids at creation but accepts them as a mode change.
    await ctx.client.setAgentMode(caller.id, callerModeId);
    const mcp = new Client({ name: "mode-ceiling-test", version: "1" });
    clients.push(mcp);
    await mcp.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${ctx.daemon.port}/mcp/agents?callerAgentId=${caller.id}`),
      ),
    );
    return async (modeId: string) => {
      const result = await mcp.callTool({
        name: "create_agent",
        arguments: {
          provider: "antigravity/gemini",
          title: `Child in ${modeId}`,
          initialPrompt: "Reply with OK",
          settings: { modeId },
        },
      });
      return result.isError ? result.content : result.structuredContent;
    };
  }

  const refusal = (modeId: string) => [
    expect.objectContaining({
      type: "text",
      text: expect.stringContaining(`cannot set more permissive mode '${modeId}' (antigravity)`),
    }),
  ];
  const created = (modeId: string) =>
    expect.objectContaining({ type: "antigravity", currentModeId: modeId });

  try {
    // Nothing has loaded the Antigravity catalog for this directory when the first caller asks.
    // agy's plan mode can still edit and run commands once approved, so it ranks with default.
    const readOnly = await createAntigravityChildAs("plan");
    expect(await readOnly("plan")).toEqual(refusal("plan"));

    const alwaysAsk = await createAntigravityChildAs("default");
    const planChild = await alwaysAsk("plan");
    expect(planChild).toEqual(created("plan"));
    const { agentId } = planChild as { agentId: string };
    expect((await ctx.client.fetchAgent(agentId))?.agent.availableModes).toEqual(
      ["default", "accept-edits", "auto", "plan", "full-access"].map((id, index) =>
        expect.objectContaining({
          id,
          colorTier: ["safe", "moderate", "dangerous", "safe", "dangerous"][index],
        }),
      ),
    );
    expect(await alwaysAsk("default")).toEqual(created("default"));
    expect(await alwaysAsk("accept-edits")).toEqual(refusal("accept-edits"));
    expect(await alwaysAsk("auto")).toEqual(refusal("auto"));

    const autoAccept = await createAntigravityChildAs("acceptEdits");
    expect(await autoAccept("accept-edits")).toEqual(created("accept-edits"));
    expect(await autoAccept("auto")).toEqual(refusal("auto"));
    expect(await autoAccept("full-access")).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining("cannot set unattended mode"),
      }),
    ]);
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    await ctx.cleanup();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

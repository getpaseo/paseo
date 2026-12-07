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
  if (method === "initialize")
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (method === "session/new") {
    mode = "default";
    send({ id, result: { sessionId: "native", configOptions: configOptions() } });
    send({ method: "session/update", params: { sessionId: "native", update: {
      sessionUpdate: "available_commands_update", availableCommands: [] } } });
  } else if (method === "session/load") {
    send({ id, result: { configOptions: configOptions() } });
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
    return async (modeId: string, extraArgs: Record<string, unknown> = {}) => {
      const result = await mcp.callTool({
        name: "create_agent",
        arguments: {
          provider: "antigravity/gemini",
          title: `Child in ${modeId}`,
          initialPrompt: "Reply with OK",
          settings: { modeId },
          ...extraArgs,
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
    // A legacy relative child directory resolves against the caller's cwd before cold discovery.
    const childSubdir = path.join(root, "relative-child-dir");
    await mkdir(childSubdir, { recursive: true });
    const alwaysAsk = await createAntigravityChildAs("default");
    expect(
      await alwaysAsk("default", {
        relationship: { kind: "subagent" },
        workspace: { kind: "current", cwd: "relative-child-dir" },
      }),
    ).toEqual(
      expect.objectContaining({ type: "antigravity", currentModeId: "default", cwd: childSubdir }),
    );

    // agy's plan mode can still edit and run commands once approved, so it ranks with default.
    const readOnly = await createAntigravityChildAs("plan");
    expect(await readOnly("plan")).toEqual(refusal("plan"));

    const planChild = await alwaysAsk("plan");
    expect(planChild).toEqual(created("plan"));
    const { agentId } = planChild as { agentId: string };
    const availableModes = (await ctx.client.fetchAgent(agentId))?.agent.availableModes;
    expect(availableModes).toEqual([
      expect.objectContaining({ id: "default", permissionTier: "safe", icon: "Shield" }),
      expect.objectContaining({
        id: "accept-edits",
        permissionTier: "moderate",
        icon: "ShieldPlus",
      }),
      expect.objectContaining({
        id: "auto",
        permissionTier: "dangerous",
        isUnattended: false,
        icon: "ShieldAlert",
      }),
      expect.objectContaining({ id: "plan", permissionTier: "safe", icon: "ShieldEllipsis" }),
      expect.objectContaining({
        id: "full-access",
        permissionTier: "dangerous",
        colorTier: "dangerous",
        isUnattended: true,
        icon: "ShieldOff",
      }),
    ]);
    expect(availableModes?.find((mode) => mode.id === "auto")?.colorTier).toBeUndefined();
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

test("constrained callers can change the mode of a stored Antigravity descendant after daemon restart", async () => {
  const artifacts = path.join(process.cwd(), ".artifacts");
  await mkdir(artifacts, { recursive: true });
  const root = await mkdtemp(path.join(artifacts, "antigravity-restart-mode-ceiling-"));
  const agy = path.join(root, "agy.cjs");
  await writeFile(agy, FAKE_AGY);
  const startDaemon = () =>
    createDaemonTestContext({
      paseoHomeRoot: root,
      cleanup: false,
      mcpEnabled: true,
      builtinPlugins: new BuiltinPluginLoader(undefined, ["antigravity-provider"]),
      providerOverrides: { antigravity: { command: [process.execPath, agy, "acp"] } },
    });

  let ctx1: Awaited<ReturnType<typeof startDaemon>> | undefined;
  let ctx2: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const clients: Client[] = [];

  try {
    ctx1 = await startDaemon();
    const caller = await ctx1.client.createAgent({
      provider: "claude",
      cwd: root,
      modeId: "default",
      title: "Constrained parent",
    });
    await ctx1.client.setAgentMode(caller.id, "acceptEdits");
    const mcp1 = new Client({ name: "restart-create", version: "1" });
    clients.push(mcp1);
    await mcp1.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${ctx1.daemon.port}/mcp/agents?callerAgentId=${caller.id}`),
      ),
    );
    const created = await mcp1.callTool({
      name: "create_agent",
      arguments: {
        provider: "antigravity/gemini",
        title: "Persisted Antigravity child",
        initialPrompt: "Reply with OK",
        settings: { modeId: "default" },
      },
    });
    expect(created.isError).not.toBe(true);
    const childId = (created.structuredContent as { agentId: string }).agentId;
    expect((await ctx1.client.waitForFinish(childId, 5000)).status).toBe("idle");
    await mcp1.close();
    await ctx1.cleanup();
    ctx1 = undefined;

    // Restart daemon against the same home: child exists only in storage and catalog is cold in memory.
    ctx2 = await startDaemon();
    const mcp2 = new Client({ name: "restart-mode-change", version: "1" });
    clients.push(mcp2);
    await mcp2.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${ctx2.daemon.port}/mcp/agents?callerAgentId=${caller.id}`),
      ),
    );

    const resumedWithMode = await mcp2.callTool({
      name: "send_agent_prompt",
      arguments: { agentId: childId, prompt: "Reply with OK", sessionMode: "accept-edits" },
    });
    expect(resumedWithMode.isError, JSON.stringify(resumedWithMode)).not.toBe(true);
    expect((await ctx2.client.waitForFinish(childId, 5000)).status).toBe("idle");
    expect((await ctx2.client.fetchAgent(childId))?.agent.currentModeId).toBe("accept-edits");

    const escalated = await mcp2.callTool({
      name: "set_agent_mode",
      arguments: { agentId: childId, modeId: "auto" },
    });
    expect(escalated.isError).toBe(true);
    expect(escalated.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining("cannot set more permissive mode 'auto' (antigravity)"),
      }),
    ]);

    const unattended = await mcp2.callTool({
      name: "send_agent_prompt",
      arguments: { agentId: childId, prompt: "Go", sessionMode: "full-access" },
    });
    expect(unattended.isError).toBe(true);
    expect(unattended.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining("cannot set unattended mode"),
      }),
    ]);

    const downgraded = await mcp2.callTool({
      name: "set_agent_mode",
      arguments: { agentId: childId, modeId: "plan" },
    });
    expect(downgraded.isError, JSON.stringify(downgraded)).not.toBe(true);
    expect(downgraded.structuredContent).toMatchObject({
      success: true,
      newMode: "plan",
    });
    expect((await ctx2.client.fetchAgent(childId))?.agent.currentModeId).toBe("plan");
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    await ctx1?.cleanup();
    await ctx2?.cleanup();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

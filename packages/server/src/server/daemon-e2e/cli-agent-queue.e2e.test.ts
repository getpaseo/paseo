import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, onTestFinished, test, vi } from "vitest";
import { parseAgentMessages } from "../agent/agent-messages/index.js";
import type { AgentPromptInput } from "../agent/agent-sdk-types.js";
import { createHostResolver, type HostOperations } from "../agent/host-operations/index.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { ownerRequest } from "../test-utils/owner-request.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const run = promisify(execFile);
const CLI_ENTRY = fileURLToPath(new URL("../../../../cli/src/index.ts", import.meta.url));

function promptTexts(prompt: AgentPromptInput): string[] {
  const text =
    typeof prompt === "string"
      ? prompt
      : prompt.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
  return parseAgentMessages(text)?.map((message) => message.text) ?? [text];
}

async function setupQueue() {
  const started: string[] = [];
  const steered: string[] = [];
  let releaseTurn: (() => void) | undefined;
  const daemon = await createTestPaseoDaemon({
    agentClients: createTestAgentClients({
      onStartTurn(prompt) {
        started.push(...promptTexts(prompt));
      },
      async beforeTurnComplete(prompt) {
        if (promptTexts(prompt)[0] === "Hold the current turn") {
          await new Promise<void>((resolve) => {
            releaseTurn = resolve;
          });
        }
      },
      onInterrupt() {
        releaseTurn?.();
      },
      async steerActiveTurn(prompt) {
        steered.push(...promptTexts(prompt));
        return { status: "accepted" };
      },
    }),
    pluginsEnabled: false,
  });
  const host = `127.0.0.1:${daemon.port}`;
  const client = new DaemonClient({ url: `ws://${host}/ws`, appVersion: "0.18.2" });
  const mcp = new Client({ name: "queue-cli-test", version: "1.0.0" });
  onTestFinished(async () => {
    releaseTurn?.();
    await mcp.close();
    await client.close();
    await daemon.close();
  });
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(`http://${host}/_internal/mcp/agents`), {
      requestInit: ownerRequest(daemon.ownerEndpoint!),
    }),
  );

  const { id } = await client.createAgent({
    provider: "claude",
    cwd: daemon.paseoHome,
    title: "Queue recipient",
    modeId: "bypassPermissions",
  });
  const start = async () => {
    releaseTurn = undefined;
    await client.sendMessage(id, "Hold the current turn");
    await expect.poll(() => typeof releaseTurn, { timeout: 5_000 }).toBe("function");
  };
  const enqueue = (messageId: string, text: string) =>
    client.sendMessage(id, text, { activeTurnBehavior: "queue", messageId });
  const cli = async (...args: string[]) => {
    const { stdout } = await run(
      process.execPath,
      ["--conditions=source", "--import", "tsx", CLI_ENTRY, "--host", host, ...args],
      { env: { ...process.env, PASEO_HOME: daemon.paseoHome }, timeout: 25_000 },
    );
    return stdout.trim();
  };
  return { id, host, client, mcp, started, steered, start, enqueue, cli };
}

function item(messageId: string, firstLine: string, position: number, state: "queued" | "held") {
  return { messageId, position, state, firstLine, source: { kind: "user" } };
}

test("CLI lists and cancels queue items, reports a stop hold, and resumes normal delivery", async () => {
  const { id, host, client, started, start, enqueue, cli } = await setupQueue();
  await start();
  await enqueue("first", "First line\nThe rest of the prompt");
  await enqueue("drop", "Remove me");

  expect(JSON.parse(await cli("agent", "queue", "ls", id, "--json"))).toEqual([
    item("first", "First line", 1, "queued"),
    item("drop", "Remove me", 2, "queued"),
  ]);
  expect(await cli("agent", "queue", "resume", id)).toBe("Queue is not held.");
  expect(await cli("agent", "queue", "cancel", id, "drop")).toBe("Message canceled.");
  await enqueue("second", "Second line\nAnother omitted line");
  await expect(
    cli("agent", "queue", "send-now", id, "second", "--behavior", "queue"),
  ).rejects.toMatchObject({
    stderr: expect.stringContaining("Allowed choices are steer, interrupt"),
  });

  const stop = await cli("stop", id);
  expect(stop).toContain(`2 held messages for ${id}.\n  First line\n  Second line\n`);
  expect(stop).toContain(`paseo agent queue resume ${id} --host ${host}`);
  expect(stop).not.toContain("omitted line");
  expect(started).toEqual(["Hold the current turn"]);

  const held = [item("first", "First line", 1, "held"), item("second", "Second line", 2, "held")];
  const inspect = JSON.parse(await cli("inspect", id, "--json"));
  expect(inspect.Queue).toEqual({ held: true, items: held });
  expect(JSON.parse(await cli("agent", "queue", "ls", id, "--json"))).toEqual(held);

  expect(await cli("agent", "queue", "resume", id)).toBe("Queue resumed.");
  await expect
    .poll(() => started, { timeout: 10_000 })
    .toEqual([
      "Hold the current turn",
      "First line\nThe rest of the prompt",
      "Second line\nAnother omitted line",
    ]);
  await expect
    .poll(() => client.listAgentQueue(id), { timeout: 10_000 })
    .toEqual({ held: false, items: [] });

  await start();
  const emptyStop = await cli("agent", "stop", id);
  expect(emptyStop.split("\n").map((line) => line.trim())).toEqual(["INTERRUPTED", "1"]);
}, 120_000);

test("CLI inspect returns saved details for an archived agent on a queue-capable host", async () => {
  const { id, client, cli } = await setupQueue();
  expect(client.getLastServerInfoMessage()?.features?.agentMessageQueue).toBe(true);
  const { archivedAt } = await client.archiveAgent(id);

  const inspect = JSON.parse(await cli("inspect", id, "--json"));
  expect(inspect).toMatchObject({
    Id: id,
    Name: "Queue recipient",
    Archived: true,
    ArchivedAt: archivedAt,
  });
  expect(inspect).not.toHaveProperty("Queue");
}, 35_000);

async function connectedStatus(client: DaemonClient, agentId: string) {
  const resolver = createHostResolver({
    serverId: "local",
    caller: () => null,
    callerPolicy: { assertMutableLabels() {} },
    local: {} as HostOperations,
    hosts: () => ({
      directory: async () => ({ self: { serverId: "local", label: "Local" }, hosts: [] }),
      use: (_serverId, action) => action(client),
    }),
  });

  return resolver.use("connected", (host) => host.getStatus({ agentId }, {} as never));
}

test("connected-host status returns saved details for an archived agent on a queue-capable host", async () => {
  const { id, client } = await setupQueue();
  expect(client.getLastServerInfoMessage()?.features?.agentMessageQueue).toBe(true);
  const { archivedAt } = await client.archiveAgent(id);
  const status = await connectedStatus(client, id);
  expect(status.structuredContent).toMatchObject({
    snapshot: { id, title: "Queue recipient", archivedAt },
  });
  expect(status.structuredContent).not.toHaveProperty("queue");
  expect(status.structuredContent).not.toHaveProperty("queueWarning");
}, 35_000);

test("connected-host status preserves the active snapshot if reading the queue fails", async () => {
  const { id, client } = await setupQueue();
  vi.spyOn(client, "listAgentQueue").mockRejectedValueOnce(
    new Error("Queue temporarily unavailable"),
  );

  const status = await connectedStatus(client, id);
  expect(status.structuredContent).toMatchObject({
    snapshot: { id, title: "Queue recipient" },
    queueWarning: "Could not read the agent's message queue.",
  });
  expect(status.structuredContent).not.toHaveProperty("queue");
});

test("local MCP status omits the queue for an archived agent", async () => {
  const { id, client, mcp } = await setupQueue();
  const { archivedAt } = await client.archiveAgent(id);

  const status = await mcp.callTool({ name: "get_agent_status", arguments: { agentId: id } });
  expect(status.structuredContent).toMatchObject({ snapshot: { id, archivedAt } });
  expect(status.structuredContent).not.toHaveProperty("queue");
});

test("CLI send-now defaults to steering the running turn", async () => {
  const { id, client, started, steered, start, enqueue, cli } = await setupQueue();
  await start();
  await enqueue("first", "First steered prompt");
  await enqueue("second", "Second steered prompt");
  expect(await cli("agent", "queue", "send-now", id, "second")).toBe(
    "Message released for immediate delivery.",
  );
  await expect
    .poll(() => steered, { timeout: 10_000 })
    .toEqual(["First steered prompt", "Second steered prompt"]);
  expect(started).toEqual(["Hold the current turn"]);
  await expect
    .poll(() => client.listAgentQueue(id), { timeout: 10_000 })
    .toEqual({ held: false, items: [] });
}, 35_000);

test("CLI send-now interrupts a fake turn and releases the selected FIFO prefix", async () => {
  const { id, client, started, start, enqueue, cli } = await setupQueue();
  await start();
  await enqueue("first", "First queued prompt");
  await enqueue("second", "Second queued prompt");
  expect(await cli("agent", "queue", "send-now", id, "second", "--behavior", "interrupt")).toBe(
    "Message released for immediate delivery.",
  );
  await expect
    .poll(() => started, { timeout: 10_000 })
    .toEqual(["Hold the current turn", "First queued prompt", "Second queued prompt"]);
  await expect
    .poll(() => client.listAgentQueue(id), { timeout: 10_000 })
    .toEqual({ held: false, items: [] });
}, 35_000);

test("MCP status shows the held queue and cancel explains how to release it", async () => {
  const { id, client, mcp, started, start, enqueue } = await setupQueue();
  await start();
  await enqueue("mcp-first", "MCP first line\nOther lines stay out of the reminder");
  // The delivery service may briefly mark a pending message dispatching while it checks
  // whether the provider can run it out of band.
  await expect
    .poll(
      async () => {
        const status = await mcp.callTool({ name: "get_agent_status", arguments: { agentId: id } });
        return status.structuredContent;
      },
      { timeout: 5_000 },
    )
    .toMatchObject({
      queue: { held: false, items: [item("mcp-first", "MCP first line", 1, "queued")] },
    });

  const canceled = await mcp.callTool({ name: "cancel_agent", arguments: { agentId: id } });
  const reminder = `1 held message for ${id}.\n- MCP first line\nCall resume_agent_queue with agentId "${id}" to resume delivery.`;
  expect(canceled.structuredContent).toEqual({ success: true, reminder });
  expect(canceled.content).toContainEqual({ type: "text", text: reminder });
  const held = await mcp.callTool({ name: "get_agent_status", arguments: { agentId: id } });
  expect(held.structuredContent).toMatchObject({
    queue: { held: true, items: [item("mcp-first", "MCP first line", 1, "held")] },
  });
  expect(started).toEqual(["Hold the current turn"]);

  const resumed = await mcp.callTool({ name: "resume_agent_queue", arguments: { agentId: id } });
  expect(resumed.structuredContent).toEqual({ resumed: true, message: "Queue resumed." });
  await expect
    .poll(() => started, { timeout: 10_000 })
    .toEqual(["Hold the current turn", "MCP first line\nOther lines stay out of the reminder"]);
  await expect
    .poll(() => client.listAgentQueue(id), { timeout: 10_000 })
    .toEqual({ held: false, items: [] });
  const noOp = await mcp.callTool({ name: "resume_agent_queue", arguments: { agentId: id } });
  expect(noOp.structuredContent).toEqual({ resumed: false, message: "Queue is not held." });

  await start();
  const empty = await mcp.callTool({ name: "cancel_agent", arguments: { agentId: id } });
  expect(empty.structuredContent).toEqual({ success: true });
  expect(empty.content).toEqual([{ type: "text", text: JSON.stringify({ success: true }) }]);
}, 35_000);

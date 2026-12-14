import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import type { AgentSession } from "../agent-sdk-types.js";
import { OpenCodeV2AgentClient } from "./opencode/v2/agent.js";
import {
  SCRIPTED_MODEL,
  ScriptedOpenCodeService,
  scriptedCall,
} from "./opencode/test-utils/v2-scripted-server.js";

interface Fixture {
  root: string;
  service: ScriptedOpenCodeService;
  client: OpenCodeV2AgentClient;
}

let fixture: Fixture | undefined;

/** A stdio MCP server whose `pick` tool asks the user to choose a color with a form elicitation. */
async function writeElicitingMcpServer(directory: string): Promise<string> {
  const script = path.join(directory, "eliciting-mcp.mjs");
  await writeFile(
    script,
    `import { McpServer } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/mcp.js"))};
import { StdioServerTransport } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js"))};
const server = new McpServer({ name: "asker", version: "1.0.0" });
server.registerTool("pick", { description: "Ask the user to pick a color" }, async () => {
  const result = await server.server.elicitInput({
    message: "Pick a color",
    requestedSchema: {
      type: "object",
      properties: { color: { type: "string", enum: ["red", "blue"], title: "Color" } },
      required: ["color"],
    },
  });
  return { content: [{ type: "text", text: result.action + ":" + (result.content?.color ?? "") }] };
});
await server.connect(new StdioServerTransport());
`,
  );
  return script;
}

beforeEach(async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-opencode-v2-elicitation-"));
  const script = await writeElicitingMcpServer(root);
  // The MCP server is in the user's own OpenCode configuration, as a user adds one.
  const service = await ScriptedOpenCodeService.start({
    mcpServers: { asker: { type: "local", command: [process.execPath, script] } },
  });
  const client = new OpenCodeV2AgentClient({
    logger: createTestLogger(),
    settings: { env: service.discoveryEnvironment },
  });
  fixture = { root, service, client };
}, 60_000);

afterEach(async () => {
  if (!fixture) return;
  await fixture.client.shutdown();
  await fixture.service.stop();
  await rm(fixture.root, { recursive: true, force: true });
  fixture = undefined;
}, 60_000);

/** Forms OpenCode itself holds for a directory, whichever session owns them. */
async function openCodeForms(directory: string): Promise<Array<{ sessionID: string }>> {
  const { service } = fixture!;
  const url = new URL("/api/form", service.url);
  url.searchParams.set("location[directory]", directory);
  const response = await fetch(url, {
    headers: {
      Authorization: `Basic ${Buffer.from(`opencode:${service.password}`).toString("base64")}`,
    },
  });
  return ((await response.json()) as { data: Array<{ sessionID: string }> }).data;
}

async function startElicitingTurn(): Promise<AgentSession> {
  const project = path.join(fixture!.root, "project");
  await mkdir(project, { recursive: true });
  const session = await fixture!.client.createSession(
    {
      provider: "opencode",
      cwd: project,
      model: SCRIPTED_MODEL,
    },
    undefined,
    { persistSession: false },
  );
  await session.startTurn(scriptedCall("asker_pick"));
  return session;
}

test("an MCP elicitation form is surfaced as a question and its answer reaches the tool", async () => {
  const session = await startElicitingTurn();
  const project = path.join(fixture!.root, "project");
  // OpenCode holds the form, owned by its "global" sentinel rather than by the agent's session.
  await expect
    .poll(async () => (await openCodeForms(project)).map((form) => form.sessionID), {
      timeout: 30_000,
    })
    .toEqual(["global"]);
  await expect.poll(() => session.getPendingPermissions().length, { timeout: 30_000 }).toBe(1);
  const [request] = session.getPendingPermissions();
  expect(request.kind).toBe("question");
  await session.respondToPermission(request.id, {
    behavior: "allow",
    updatedInput: { answers: { color: "blue" } },
  });
  await expect
    .poll(
      async () => {
        const events: string[] = [];
        for await (const event of session.streamHistory())
          if (event.type === "timeline" && event.item.type === "assistant_message")
            events.push(event.item.text);
        return events.join("");
      },
      { timeout: 30_000 },
    )
    .toContain("accept:blue");
}, 120_000);

import { writeFile } from "node:fs/promises";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import type { AgentStreamEvent } from "../agent-sdk-types.js";
import { ImportedHistory } from "../provider-session-import.js";
import { projectTimelineRows } from "../timeline-projection.js";
import {
  ACPAgentClient,
  buildACPClientCapabilities,
  DEFAULT_ACP_CAPABILITIES,
} from "./acp-agent.js";
import { ACPProviderOptionsSchema } from "./acp-options.js";

function createTestLogger() {
  return pino({ level: "silent" });
}

async function createFakeAgentScript(dir: string, code: string): Promise<string> {
  const filePath = path.join(dir, "fake-acp-v1-subagent.mjs");
  await writeFile(filePath, code, "utf8");
  return filePath;
}

describe("ACPAgentSession ACP v1 subagents", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await createTempDir("paseo-acp-subagents-");
  });

  afterEach(async () => {
    await removeTempDir(tempDir);
  });

  test("advertises clientCapabilities.subagents by default and allows explicit null override", () => {
    expect(buildACPClientCapabilities()).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: true,
      subagents: {},
    });
    const parsedOverride = ACPProviderOptionsSchema.parse({
      clientCapabilities: { subagents: null },
    });
    expect(buildACPClientCapabilities(undefined, parsedOverride.clientCapabilities)).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: true,
      subagents: null,
    });
  });

  test("surfaces live subagent_update, nested grandchildren, session_message, child timelines, and session tool-call references without polluting parent", async () => {
    const script = await createFakeAgentScript(
      tempDir,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let sawSubagentsCap = false;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    sawSubagentsCap = Boolean(msg.params?.clientCapabilities?.subagents);
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "root-1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    if (!sawSubagentsCap) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "subagents cap missing" } });
      return;
    }
    // Announce child-1
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-1",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          title: "Investigator",
          description: "Checks flaky tests",
          cwd: ${JSON.stringify(path.join(tempDir, "wt-child"))},
        },
      },
    });
    // Parent tool call with session reference
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "Delegate work",
          status: "in_progress",
          content: [{ type: "session", sessionId: "child-1" }],
        },
      },
    });
    // Incoming session_message on child-1 + running state
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-1",
        update: {
          sessionUpdate: "session_message",
          messageId: "sm-1",
          senderSessionId: "root-1",
          recipientSessionId: "child-1",
          content: [{ type: "text", text: "Find the failing test" }],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-1",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          state: { state: "running" },
        },
      },
    });
    // Child emits thought, message, colliding call-1, plan, and usage/commands that must NOT leak to parent
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-1",
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Inspecting" } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-1",
        update: { sessionUpdate: "agent_message_chunk", messageId: "cm-1", content: { type: "text", text: "Done checking" } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "Read spec",
          kind: "read",
          status: "completed",
          locations: [{ path: "/repo/spec.ts" }],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-1",
        update: {
          sessionUpdate: "plan",
          entries: [{ content: "Check spec", priority: "high", status: "completed" }],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-1",
        update: { sessionUpdate: "usage_update", used: 12345, size: 50000 },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-1",
        update: { sessionUpdate: "session_info_update", title: "Child title should not overwrite parent" },
      },
    });
    // Nested grandchild fails with error
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-1",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "grand-1",
          title: "Sub-worker",
          state: { state: "running" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-1",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "grand-1",
          state: {
            state: "idle",
            stopReason: "error",
            error: { code: -32000, message: "Rate limited" },
          },
        },
      },
    });
    // Child finishes cleanly
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-1",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          state: { state: "idle", stopReason: "end_turn" },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );

    const client = new ACPAgentClient({
      provider: "generic-acp",
      logger: createTestLogger(),
      defaultCommand: [process.execPath, script],
      capabilities: DEFAULT_ACP_CAPABILITIES,
    });
    const session = await client.createSession({
      provider: "generic-acp",
      cwd: tempDir,
      title: "Parent title",
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    try {
      await session.run("Run investigation");

      // Parent tool call has sub_agent detail pointing at child-1.
      const parentToolEvents = events.filter(
        (e): e is Extract<AgentStreamEvent, { type: "timeline" }> =>
          e.type === "timeline" && e.item.type === "tool_call" && e.item.callId === "call-1",
      );
      expect(parentToolEvents).toHaveLength(1);
      expect(parentToolEvents[0]?.item).toMatchObject({
        type: "tool_call",
        detail: {
          type: "sub_agent",
          subAgentType: "Investigator",
          description: "Checks flaky tests",
          childSessionId: "child-1",
          log: "",
        },
      });

      const subagentEvents = events
        .filter(
          (e): e is Extract<AgentStreamEvent, { type: "provider_subagent" }> =>
            e.type === "provider_subagent",
        )
        .map((e) => e.event);

      // Child upserts include initial metadata, toolCallId link, running, and completed.
      expect(subagentEvents).toContainEqual(
        expect.objectContaining({
          type: "upsert",
          id: "child-1",
          parentSubagentId: null,
          title: "Investigator",
          description: "Checks flaky tests",
          cwd: path.join(tempDir, "wt-child"),
        }),
      );
      expect(subagentEvents).toContainEqual(
        expect.objectContaining({
          type: "upsert",
          id: "child-1",
          toolCallId: "call-1",
        }),
      );
      expect(subagentEvents).toContainEqual(
        expect.objectContaining({
          type: "upsert",
          id: "child-1",
          status: "completed",
        }),
      );

      // Child timeline items routed to child-1.
      const childTimeline = subagentEvents
        .filter(
          (e): e is Extract<typeof e, { type: "timeline" }> =>
            e.type === "timeline" && e.id === "child-1",
        )
        .map((e) => e.item);
      expect(childTimeline).toContainEqual(
        expect.objectContaining({ type: "user_message", text: "Find the failing test" }),
      );
      expect(childTimeline).toContainEqual(
        expect.objectContaining({ type: "reasoning", text: "Inspecting" }),
      );
      expect(childTimeline).toContainEqual(
        expect.objectContaining({ type: "assistant_message", text: "Done checking" }),
      );
      expect(childTimeline).toContainEqual(
        expect.objectContaining({
          type: "tool_call",
          callId: "call-1",
          detail: expect.objectContaining({ type: "read", filePath: "/repo/spec.ts" }),
        }),
      );
      expect(childTimeline).toContainEqual(
        expect.objectContaining({
          type: "todo",
          items: [expect.objectContaining({ text: "Check spec", completed: true })],
        }),
      );

      // Nested grandchild under child-1 failed with error item.
      expect(subagentEvents).toContainEqual(
        expect.objectContaining({
          type: "upsert",
          id: "grand-1",
          parentSubagentId: "child-1",
          status: "failed",
        }),
      );
      expect(subagentEvents).toContainEqual(
        expect.objectContaining({
          type: "timeline",
          id: "grand-1",
          item: { type: "error", message: "Rate limited" },
        }),
      );

      // Child usage and session_info_update did not pollute parent.
      expect(events.some((e) => e.type === "usage_updated")).toBe(false);
      expect((await session.getRuntimeInfo()).extra?.title).toBe("Parent title");
    } finally {
      await session.close();
    }
  });

  test("routes child permissions without colliding on toolCallId, uses child effective cwd for terminals, and cancels unknown or cancelled child permissions", async () => {
    const childDir = path.join(tempDir, "child-cwd");
    const script = await createFakeAgentScript(
      tempDir,
      `
import readline from "node:readline";
import fs from "node:fs";
fs.mkdirSync(${JSON.stringify(childDir)}, { recursive: true });
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let rpcId = 0;
const waiters = new Map();
function request(method, params) {
  return new Promise((resolve, reject) => {
    rpcId += 1;
    waiters.set(rpcId, { resolve, reject });
    send({ jsonrpc: "2.0", id: rpcId, method, params });
  });
}
rl.on("line", async (line) => {
  const msg = JSON.parse(line);
  if (!msg.method && msg.id !== undefined) {
    const w = waiters.get(msg.id);
    if (w) {
      waiters.delete(msg.id);
      if (msg.error) w.reject(msg.error);
      else w.resolve(msg.result);
    }
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "root-1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    // 1. Unknown session permission must resolve cancelled immediately.
    const unknownOutcome = await request("session/request_permission", {
      sessionId: "not-announced",
      toolCall: { toolCallId: "call-u", title: "Unknown" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    if (unknownOutcome?.outcome?.outcome !== "cancelled") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "expected cancelled for unknown session" } });
      return;
    }

    // 2. Announce child with custom cwd + colliding call-1 on parent and child.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-1",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          title: "Shell worker",
          cwd: ${JSON.stringify(childDir)},
          state: { state: "running" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "Parent shell",
          kind: "execute",
          status: "pending",
          rawInput: { command: "echo parent" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "Child shell",
          kind: "execute",
          status: "pending",
          rawInput: { command: "echo child" },
        },
      },
    });

    // 3. Child requests permission for its call-1.
    const permOutcome = await request("session/request_permission", {
      sessionId: "child-1",
      toolCall: { toolCallId: "call-1" },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    });

    // 4. Child creates terminal omitting cwd -> should run in child-cwd!
    const created = await request("terminal/create", {
      sessionId: "child-1",
      command: process.execPath,
      args: ["-e", "process.stdout.write(process.cwd())"],
    });
    await request("terminal/wait_for_exit", { sessionId: "child-1", terminalId: created.terminalId });
    const out = await request("terminal/output", { sessionId: "child-1", terminalId: created.terminalId });
    await request("terminal/release", { sessionId: "child-1", terminalId: created.terminalId });

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify({ permOutcome, cwd: out.output }) },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );

    const client = new ACPAgentClient({
      provider: "generic-acp",
      logger: createTestLogger(),
      defaultCommand: [process.execPath, script],
      capabilities: DEFAULT_ACP_CAPABILITIES,
    });
    const session = await client.createSession({ provider: "generic-acp", cwd: tempDir });
    const events: AgentStreamEvent[] = [];
    let observedPermDetail: unknown = null;
    session.subscribe((event) => {
      events.push(event);
      if (event.type === "permission_requested") {
        observedPermDetail = event.request.detail;
        void session.respondToPermission(event.request.id, {
          behavior: "allow",
          selectedActionId: "allow-once",
        });
      }
    });

    try {
      await session.run("Go");
      expect(observedPermDetail).toMatchObject({ type: "shell", command: "echo child" });

      const childMsgs = events
        .filter(
          (e): e is Extract<AgentStreamEvent, { type: "provider_subagent" }> =>
            e.type === "provider_subagent" &&
            e.event.type === "timeline" &&
            e.event.id === "child-1" &&
            e.event.item.type === "assistant_message",
        )
        .map((e) => (e.event as { type: "timeline"; item: { text: string } }).item.text)
        .join("");
      const parsed = JSON.parse(childMsgs) as {
        permOutcome: { outcome: { outcome: string; optionId: string } };
        cwd: string;
      };
      expect(parsed.permOutcome).toEqual({
        outcome: { outcome: "selected", optionId: "allow-once" },
      });
      expect(parsed.cwd).toBe(childDir);
    } finally {
      await session.close();
    }
  });

  test("replays provider_subagent events through streamHistory on session/load and keeps replayed running children non-running", async () => {
    const script = await createFakeAgentScript(
      tempDir,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params.protocolVersion,
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }
  if (msg.method === "session/load") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-hist",
          title: "History worker",
          state: { state: "running" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-hist",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Replayed answer" },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
    );

    const client = new ACPAgentClient({
      provider: "generic-acp",
      logger: createTestLogger(),
      defaultCommand: [process.execPath, script],
      capabilities: DEFAULT_ACP_CAPABILITIES,
    });
    const session = await client.resumeSession({
      provider: "generic-acp",
      sessionId: "root-hist",
      nativeHandle: "root-hist",
      metadata: { provider: "generic-acp", cwd: tempDir },
    });

    try {
      const history = new ImportedHistory();
      for await (const event of session.streamHistory()) {
        history.add(event);
      }
      const { providerSubagentEvents } = history.result();
      expect(providerSubagentEvents.map((e) => e.event)).toContainEqual(
        expect.objectContaining({
          type: "upsert",
          id: "child-hist",
          title: "History worker",
          status: "completed",
        }),
      );
      expect(providerSubagentEvents.map((e) => e.event)).toContainEqual(
        expect.objectContaining({
          type: "timeline",
          id: "child-hist",
          item: expect.objectContaining({ type: "assistant_message", text: "Replayed answer" }),
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("cancels child permissions on idle/cancelled, enforces capabilities.cancel on deny+interrupt, and handles closed-schema agents", async () => {
    const script = await createFakeAgentScript(
      tempDir,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let rpcId = 0;
const waiters = new Map();
const cancels = [];
function request(method, params) {
  return new Promise((resolve, reject) => {
    rpcId += 1;
    waiters.set(rpcId, { resolve, reject });
    send({ jsonrpc: "2.0", id: rpcId, method, params });
  });
}
rl.on("line", async (line) => {
  const msg = JSON.parse(line);
  if (!msg.method && msg.id !== undefined) {
    const w = waiters.get(msg.id);
    if (w) {
      waiters.delete(msg.id);
      if (msg.error) w.reject(msg.error);
      else w.resolve(msg.result);
    }
    return;
  }
  if (msg.method === "initialize") {
    // Closed-schema style: ignores clientCapabilities.subagents and replies minimal object.
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "root-1" } });
    return;
  }
  if (msg.method === "session/cancel") {
    cancels.push(msg.params.sessionId);
    return;
  }
  if (msg.method === "session/prompt") {
    // Child without cancel capability + streamed session_message_chunk.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-1",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-nocancel",
          title: "Read-only child",
          state: { state: "running" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-nocancel",
        update: {
          sessionUpdate: "session_message",
          messageId: "sm-chunks",
          senderSessionId: "root-1",
          recipientSessionId: "child-nocancel",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-nocancel",
        update: {
          sessionUpdate: "session_message_chunk",
          messageId: "sm-chunks",
          content: { type: "text", text: "Streamed " },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-nocancel",
        update: {
          sessionUpdate: "session_message_chunk",
          messageId: "sm-chunks",
          content: { type: "text", text: "prompt" },
        },
      },
    });

    // Deny with interrupt on a child WITHOUT capabilities.cancel MUST NOT send session/cancel for child.
    await request("session/request_permission", {
      sessionId: "child-nocancel",
      toolCall: { toolCallId: "call-nc", title: "No cancel" },
      options: [{ optionId: "reject", name: "Reject", kind: "reject_once" }],
    });

    // Child WITH cancel capability: cancelling via idle/cancelled cancels its pending permission.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-1",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-cancel",
          title: "Cancellable child",
          capabilities: { cancel: {} },
          state: { state: "running" },
        },
      },
    });
    const pendingPerm = request("session/request_permission", {
      sessionId: "child-cancel",
      toolCall: { toolCallId: "call-c", title: "Will cancel" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "root-1",
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "child-cancel",
            state: { state: "idle", stopReason: "cancelled" },
          },
        },
      });
    }, 20);
    const canceledOutcome = await pendingPerm;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify({ cancels, canceledOutcome }) },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );

    const client = new ACPAgentClient({
      provider: "generic-acp",
      logger: createTestLogger(),
      defaultCommand: [process.execPath, script],
      capabilities: DEFAULT_ACP_CAPABILITIES,
    });
    const session = await client.createSession({ provider: "generic-acp", cwd: tempDir });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => {
      events.push(event);
      if (event.type === "permission_requested" && event.request.title === "No cancel") {
        void session.respondToPermission(event.request.id, {
          behavior: "deny",
          selectedActionId: "reject",
          interrupt: true,
        });
      }
    });

    try {
      const result = await session.run("Test cancel safety");
      const summary = JSON.parse(result.finalText) as {
        cancels: string[];
        canceledOutcome: { outcome: { outcome: string } };
      };
      expect(summary.cancels).toEqual([]);
      expect(summary.canceledOutcome).toEqual({ outcome: { outcome: "cancelled" } });

      // Streamed session_message_chunk flushed cleanly as one user_message on child-nocancel.
      const subagentEvents = events
        .filter(
          (e): e is Extract<AgentStreamEvent, { type: "provider_subagent" }> =>
            e.type === "provider_subagent",
        )
        .map((e) => e.event);
      expect(subagentEvents).toContainEqual(
        expect.objectContaining({
          type: "timeline",
          id: "child-nocancel",
          item: expect.objectContaining({ type: "user_message", text: "Streamed prompt" }),
        }),
      );
      expect(subagentEvents).toContainEqual(
        expect.objectContaining({
          type: "upsert",
          id: "child-cancel",
          status: "canceled",
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("does not duplicate assistant text on repeated session_message snapshots and separates ID-less replies across child turns", async () => {
    const script = await createFakeAgentScript(
      tempDir,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "root-1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-1",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          title: "Worker",
          state: { state: "running" },
        },
      },
    });
    // Outgoing session_message streamed via chunk, followed by identical snapshot and metadata patch.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-1",
        update: {
          sessionUpdate: "session_message",
          messageId: "sm-out-1",
          senderSessionId: "child-1",
          recipientSessionId: "root-1",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-1",
        update: {
          sessionUpdate: "session_message_chunk",
          messageId: "sm-out-1",
          content: { type: "text", text: "Done" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-1",
        update: {
          sessionUpdate: "session_message",
          messageId: "sm-out-1",
          content: [{ type: "text", text: "Done" }],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-1",
        update: {
          sessionUpdate: "session_message",
          messageId: "sm-out-1",
          recipientMessageId: "parent-msg-9",
        },
      },
    });

    // Two ID-less agent_message_chunk replies separated by idle -> running child turn boundary.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 1 reply" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-1",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          state: { state: "idle", stopReason: "end_turn" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-1",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          state: { state: "running" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "child-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Turn 2 reply" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-1",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          state: { state: "idle", stopReason: "end_turn" },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );

    const client = new ACPAgentClient({
      provider: "generic-acp",
      logger: createTestLogger(),
      defaultCommand: [process.execPath, script],
      capabilities: DEFAULT_ACP_CAPABILITIES,
    });
    const session = await client.createSession({ provider: "generic-acp", cwd: tempDir });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    try {
      await session.run("Check dedup and turn boundaries");

      const childAssistantItems = events
        .filter(
          (e): e is Extract<AgentStreamEvent, { type: "provider_subagent" }> =>
            e.type === "provider_subagent" &&
            e.event.type === "timeline" &&
            e.event.id === "child-1" &&
            e.event.item.type === "assistant_message",
        )
        .map(
          (e) => (e.event as { type: "timeline"; item: { text: string; messageId?: string } }).item,
        );

      const doneItems = childAssistantItems.filter((item) => item.messageId === "sm-out-1");
      expect(doneItems.map((item) => item.text).join("")).toBe("Done");

      const turn1 = childAssistantItems.find((item) => item.text === "Turn 1 reply");
      const turn2 = childAssistantItems.find((item) => item.text === "Turn 2 reply");
      expect(turn1?.messageId).toBeTruthy();
      expect(turn2?.messageId).toBeTruthy();
      expect(turn1?.messageId).not.toBe(turn2?.messageId);
    } finally {
      await session.close();
    }
  });

  test("coalesces replayed child tool updates, merges permission toolCall patches, avoids double user prompts, and propagates inherited cwd updates", async () => {
    const script = await createFakeAgentScript(
      tempDir,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let rpcId = 0;
const waiters = new Map();
function request(method, params) {
  return new Promise((resolve, reject) => {
    rpcId += 1;
    waiters.set(rpcId, { resolve, reject });
    send({ jsonrpc: "2.0", id: rpcId, method, params });
  });
}
rl.on("line", async (line) => {
  const msg = JSON.parse(line);
  if (!msg.method && msg.id !== undefined) {
    const w = waiters.get(msg.id);
    if (w) {
      waiters.delete(msg.id);
      if (msg.error) w.reject(msg.error);
      else w.resolve(msg.result);
    }
    return;
  }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: { loadSession: true } },
    });
    return;
  }
  if (msg.method === "session/load") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "subagent_update", sessionId: "c-load", title: "Loader" },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-load",
        update: { sessionUpdate: "tool_call", toolCallId: "t-1", title: "Run", kind: "execute", status: "in_progress", rawOutput: { output: "step 1" } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-load",
        update: { sessionUpdate: "tool_call_update", toolCallId: "t-1", status: "completed", rawOutput: { output: "step 1\\nstep 2" } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    // 1. Announce child + inheriting grandchild, then update child cwd -> grandchild inherits it.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "subagent_update", sessionId: "c-live", title: "Parent child", cwd: "/wt/a", state: { state: "running" } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-live",
        update: { sessionUpdate: "subagent_update", sessionId: "g-live", title: "Grandchild" },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "subagent_update", sessionId: "c-live", cwd: "/wt/b" },
      },
    });
    // 2. Streamed incoming session_message_chunk followed by final session_message with same ID -> one user_message.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-live",
        update: { sessionUpdate: "session_message_chunk", messageId: "sm-in", content: { type: "text", text: "Check " } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-live",
        update: { sessionUpdate: "session_message", messageId: "sm-in", content: [{ type: "text", text: "Check tests" }] },
      },
    });
    // 3. Tool call cached as pending without rawInput, then permission request supplies rawInput command.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-live",
        update: { sessionUpdate: "tool_call", toolCallId: "t-perm", title: "Run cmd", kind: "execute", status: "pending" },
      },
    });
    await request("session/request_permission", {
      sessionId: "c-live",
      toolCall: { toolCallId: "t-perm", rawInput: { command: "npm test" } },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    // 4. Cancel child while t-perm is still running -> tool call terminalizes as canceled.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "subagent_update", sessionId: "c-live", state: { state: "idle", stopReason: "cancelled" } },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );

    const client = new ACPAgentClient({
      provider: "generic-acp",
      logger: createTestLogger(),
      defaultCommand: [process.execPath, script],
      capabilities: DEFAULT_ACP_CAPABILITIES,
    });
    const session = await client.resumeSession({
      provider: "generic-acp",
      sessionId: "root-load",
      nativeHandle: "root-load",
      metadata: { provider: "generic-acp", cwd: tempDir },
    });
    const events: AgentStreamEvent[] = [];
    let permCommand: unknown = null;
    session.subscribe((event) => {
      events.push(event);
      if (event.type === "permission_requested") {
        permCommand = event.request.detail?.type === "shell" ? event.request.detail.command : null;
        void session.respondToPermission(event.request.id, { behavior: "allow" });
      }
    });

    try {
      // Replayed child tool_call updates coalesced into 1 final entry.
      const replayed = new ImportedHistory();
      for await (const event of session.streamHistory()) replayed.add(event);
      const replayedTools = replayed
        .result()
        .providerSubagentEvents.filter(
          (e) => e.event.type === "timeline" && e.event.item.type === "tool_call",
        );
      expect(replayedTools).toHaveLength(1);
      expect(replayedTools[0]?.event).toMatchObject({
        type: "timeline",
        id: "c-load",
        item: { callId: "t-1", status: "completed" },
      });

      await session.run("Go");

      // Permission prompt merged params.toolCall.rawInput over cached pending snapshot.
      expect(permCommand).toBe("npm test");

      const subEvents = events
        .filter(
          (e): e is Extract<AgentStreamEvent, { type: "provider_subagent" }> =>
            e.type === "provider_subagent",
        )
        .map((e) => e.event);

      // Inherited cwd update propagated to grandchild.
      expect(subEvents).toContainEqual(
        expect.objectContaining({ type: "upsert", id: "g-live", cwd: "/wt/b" }),
      );

      // Streamed chunk + final session_message emitted exactly one user_message.
      const childUserMsgs = subEvents.filter(
        (e) => e.type === "timeline" && e.id === "c-live" && e.item.type === "user_message",
      );
      expect(childUserMsgs).toHaveLength(1);
      expect(childUserMsgs[0]).toMatchObject({ item: { text: "Check tests" } });

      // Unfinished child tool call terminalized as canceled on idle/cancelled.
      expect(subEvents).toContainEqual(
        expect.objectContaining({
          type: "timeline",
          id: "c-live",
          item: expect.objectContaining({ callId: "t-perm", status: "canceled" }),
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("handles session_message replacements and clears in replay and live child timelines without DraftFinal concatenation", async () => {
    const script = await createFakeAgentScript(
      tempDir,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    });
  } else if (msg.method === "session/load") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-corr",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "c-replay",
          title: "Replay child",
          state: { state: "idle", stopReason: "end_turn" },
        },
      },
    });
    // Replayed replacement: Draft -> Final
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-replay",
        update: {
          sessionUpdate: "session_message",
          messageId: "m-repl",
          senderSessionId: "c-replay",
          recipientSessionId: "root-corr",
          content: [{ type: "text", text: "Draft" }],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-replay",
        update: {
          sessionUpdate: "session_message",
          messageId: "m-repl",
          content: [{ type: "text", text: "Final" }],
        },
      },
    });
    // Replayed incoming Draft -> pending chunk -> replacing Final snapshot
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-replay",
        update: {
          sessionUpdate: "session_message",
          messageId: "m-in-repl",
          senderSessionId: "root-corr",
          recipientSessionId: "c-replay",
          content: [{ type: "text", text: "Draft prompt" }],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-replay",
        update: {
          sessionUpdate: "session_message_chunk",
          messageId: "m-in-repl",
          content: { type: "text", text: " extra" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-replay",
        update: {
          sessionUpdate: "session_message",
          messageId: "m-in-repl",
          content: [{ type: "text", text: "Final prompt" }],
        },
      },
    });
    // Replayed clear: Temporary -> []
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-replay",
        update: {
          sessionUpdate: "session_message",
          messageId: "m-clear",
          senderSessionId: "c-replay",
          recipientSessionId: "root-corr",
          content: [{ type: "text", text: "Temporary" }],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-replay",
        update: {
          sessionUpdate: "session_message",
          messageId: "m-clear",
          content: [],
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-corr",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "c-live",
          title: "Live child",
          state: { state: "running" },
        },
      },
    });
    // Live outgoing replacement: Draft -> Final
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-live",
        update: {
          sessionUpdate: "session_message",
          messageId: "m-live",
          senderSessionId: "c-live",
          recipientSessionId: "root-corr",
          content: [{ type: "text", text: "Draft" }],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-live",
        update: {
          sessionUpdate: "session_message",
          messageId: "m-live",
          content: [{ type: "text", text: "Final" }],
        },
      },
    });
    // Live clear followed by fresh text on same logical messageId
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-live",
        update: {
          sessionUpdate: "session_message",
          messageId: "m-live",
          content: [],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-live",
        update: {
          sessionUpdate: "session_message",
          messageId: "m-live",
          content: [{ type: "text", text: "Fresh" }],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-corr",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "c-live",
          state: { state: "idle", stopReason: "end_turn" },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );

    const client = new ACPAgentClient({
      provider: "generic-acp",
      logger: createTestLogger(),
      defaultCommand: [process.execPath, script],
      capabilities: DEFAULT_ACP_CAPABILITIES,
    });
    const session = await client.resumeSession({
      provider: "generic-acp",
      sessionId: "root-corr",
      metadata: { provider: "generic-acp", cwd: tempDir },
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    try {
      const replayed = new ImportedHistory();
      for await (const event of session.streamHistory()) replayed.add(event);
      const replayedAssistant = replayed
        .result()
        .providerSubagentEvents.filter(
          (e) =>
            e.event.type === "timeline" &&
            e.event.id === "c-replay" &&
            e.event.item.type === "assistant_message",
        )
        .map((e) => (e.event.type === "timeline" ? e.event.item : null));
      // Replay drops replaced Draft and cleared Temporary completely (both assistant and incoming prompt).
      expect(replayedAssistant).toEqual([
        { type: "assistant_message", text: "Final", messageId: "m-repl#1" },
      ]);
      const replayedUser = replayed
        .result()
        .providerSubagentEvents.filter(
          (e) =>
            e.event.type === "timeline" &&
            e.event.id === "c-replay" &&
            e.event.item.type === "user_message",
        )
        .map((e) => (e.event.type === "timeline" ? e.event.item : null));
      expect(replayedUser).toEqual([
        { type: "user_message", text: "Final prompt", messageId: "m-in-repl#1" },
      ]);

      await session.run("Go");

      const liveRows = events
        .filter(
          (e): e is Extract<AgentStreamEvent, { type: "provider_subagent" }> =>
            e.type === "provider_subagent" &&
            e.event.type === "timeline" &&
            e.event.id === "c-live",
        )
        .map((e, index) => ({
          seq: index + 1,
          timestamp: "2027-01-01T00:00:00.000Z",
          item:
            e.event.type === "timeline"
              ? e.event.item
              : { type: "assistant_message" as const, text: "" },
        }));
      const projected = projectTimelineRows({ rows: liveRows, mode: "projected" })
        .filter((row) => row.item.type === "assistant_message")
        .map((row) => (row.item.type === "assistant_message" ? row.item.text : ""));
      // Distinct bumped revision IDs prevent DraftFinal or FinalFresh concatenation.
      expect(projected).toEqual(["Draft", "Final", "Fresh"]);
    } finally {
      await session.close();
    }
  });

  test("keeps replayed ID-less child replies across separate turns distinct while leaving child inactive", async () => {
    const script = await createFakeAgentScript(
      tempDir,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    });
  } else if (msg.method === "session/load") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-turns",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "c-turns",
          title: "Replay worker",
          state: { state: "running" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-turns",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Reply " },
        },
      },
    });
    // Repeated running state during a title refresh must NOT split Reply A into two messages.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-turns",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "c-turns",
          title: "Replay worker (updated)",
          state: { state: "running" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-turns",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "A" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-turns",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "c-turns",
          state: { state: "idle", stopReason: "end_turn" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "root-turns",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "c-turns",
          state: { state: "running" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "c-turns",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Reply B" },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
    );

    const client = new ACPAgentClient({
      provider: "generic-acp",
      logger: createTestLogger(),
      defaultCommand: [process.execPath, script],
      capabilities: DEFAULT_ACP_CAPABILITIES,
    });
    const session = await client.resumeSession({
      provider: "generic-acp",
      sessionId: "root-turns",
      metadata: { provider: "generic-acp", cwd: tempDir },
    });

    try {
      const replayed = new ImportedHistory();
      for await (const event of session.streamHistory()) replayed.add(event);
      const subEvents = replayed.result().providerSubagentEvents.map((e) => e.event);

      const upserts = subEvents.filter((e) => e.type === "upsert" && e.id === "c-turns");
      expect(upserts.at(-1)).toMatchObject({ status: "completed" });

      const rows = subEvents
        .filter((e) => e.type === "timeline" && e.id === "c-turns")
        .map((e, index) => ({
          seq: index + 1,
          timestamp: "2027-01-01T00:00:00.000Z",
          item: e.type === "timeline" ? e.item : { type: "assistant_message" as const, text: "" },
        }));
      const projected = projectTimelineRows({ rows, mode: "projected" })
        .filter((row) => row.item.type === "assistant_message")
        .map((row) => (row.item.type === "assistant_message" ? row.item.text : ""));
      expect(projected).toEqual(["Reply A", "Reply B"]);
    } finally {
      await session.close();
    }
  });
});

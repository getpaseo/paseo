import { readFile, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ACPAgentClient, type ACPAgentSession } from "./acp-agent.js";
import type { AgentPersistenceHandle, AgentStreamEvent } from "../agent-sdk-types.js";
import { AgentManager } from "../agent-manager.js";
import { TestAgentStorage as AgentStorage } from "../../test-utils/agent-storage.js";
import { ensureAgentLoaded } from "../agent-loading.js";
import { AgentTimeline } from "../timeline/index.js";
import { DeferredTimelineBackend } from "../timeline/testing.js";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import * as spawnUtils from "../../../utils/spawn.js";

// A controlled ACP stdio peer driven by a JSON scenario or interactive control file.
const subagentPeerScript = String.raw`
import { createInterface } from "node:readline";
import { appendFileSync, readFileSync, existsSync } from "node:fs";

const scenario = JSON.parse(readFileSync(process.argv[2], "utf8"));
const logPath = process.argv[3];
const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const log = (entry) => appendFileSync(logPath, JSON.stringify(entry) + "\n");
const notifyUpdate = (sessionId, update) =>
  write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
const askPerm = (id, sessionId, toolCall, options) =>
  write({
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall,
      options: options ?? [
        { optionId: "allow-once", name: "Allow", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    },
  });

const emitAction = (action) => {
  if (action.kind === "update") {
    notifyUpdate(action.sessionId, action.update);
  } else if (action.kind === "permission") {
    askPerm(action.id, action.sessionId, action.toolCall, action.options);
  } else if (action.kind === "delay") {
    return new Promise((resolve) => setTimeout(resolve, action.ms));
  } else if (action.kind === "exit") {
    process.exit(action.code ?? 1);
  }
  return Promise.resolve();
};

const runActions = async (actions = []) => {
  for (const action of actions) {
    await emitAction(action);
  }
};

createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log(msg);
  if (!("method" in msg)) return;

  const reply = (result) => write({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize":
      reply({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: scenario.loadSession ?? false,
          sessionCapabilities: {
            list: scenario.listSessions ? {} : undefined,
            resume: scenario.resumeSession ? {} : undefined,
            close: {},
          },
        },
      });
      break;
    case "session/new":
      await runActions(scenario.onNew);
      reply({ sessionId: scenario.sessionId ?? "root-1" });
      if (scenario.afterNew) {
        setImmediate(() => { void runActions(scenario.afterNew); });
      }
      break;
    case "session/load":
      await runActions(scenario.onLoad);
      reply({ sessionId: msg.params.sessionId });
      if (scenario.afterLoad) {
        setImmediate(() => { void runActions(scenario.afterLoad); });
      }
      break;
    case "session/resume":
      await runActions(scenario.onResume);
      reply({ sessionId: msg.params.sessionId });
      break;
    case "session/list":
      reply({ sessions: scenario.sessions ?? [] });
      break;
    case "session/prompt": {
      const idx = (globalThis.__promptCount = (globalThis.__promptCount ?? 0) + 1);
      const actions = scenario.prompts?.[idx - 1] ?? scenario.onPrompt ?? [];
      await runActions(actions);
      if (scenario.holdPrompt) return;
      reply({ stopReason: scenario.stopReason ?? "end_turn" });
      const post = scenario.afterPrompts?.[idx - 1] ?? scenario.afterPrompt;
      if (post) {
        setImmediate(() => { void runActions(post); });
      }
      break;
    }
    case "session/close":
      reply({});
      break;
    default:
      write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Unknown method: " + msg.method } });
  }
});
`;

interface PeerAction {
  kind: "update" | "permission" | "delay" | "exit";
  sessionId?: string;
  update?: Record<string, unknown>;
  id?: string | number;
  toolCall?: Record<string, unknown>;
  options?: Array<{ optionId: string; name: string; kind: string }>;
  ms?: number;
  code?: number;
}

interface PeerScenario {
  sessionId?: string;
  loadSession?: boolean;
  resumeSession?: boolean;
  listSessions?: boolean;
  sessions?: Array<{ sessionId: string; cwd: string; title?: string }>;
  onNew?: PeerAction[];
  afterNew?: PeerAction[];
  onLoad?: PeerAction[];
  afterLoad?: PeerAction[];
  onResume?: PeerAction[];
  onPrompt?: PeerAction[];
  afterPrompt?: PeerAction[];
  prompts?: PeerAction[][];
  afterPrompts?: PeerAction[][];
  holdPrompt?: boolean;
  stopReason?: string;
}

interface LoggedMessage {
  method?: string;
  id?: string | number;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => undefined);
  }
});

async function setupPeer(
  scenario: PeerScenario,
  clientOptions: {
    clientCapabilities?: Record<string, unknown>;
  } = {},
) {
  const dir = await createTempDir("acp-subagents-", { cleanup: "manual" });
  const scriptPath = path.join(dir, "peer.mjs");
  const scenarioPath = path.join(dir, "scenario.json");
  const logPath = path.join(dir, "wire.jsonl");
  await writeFile(scriptPath, subagentPeerScript);
  await writeFile(scenarioPath, JSON.stringify(scenario));
  await writeFile(logPath, "");

  const client = new ACPAgentClient({
    provider: "acp-subagent-peer",
    logger: createTestLogger(),
    defaultCommand: [process.execPath, scriptPath, scenarioPath, logPath],
    ...(clientOptions.clientCapabilities
      ? { clientCapabilities: clientOptions.clientCapabilities as never }
      : {}),
  });

  const sessions: ACPAgentSession[] = [];
  cleanups.push(async () => {
    for (const s of sessions) {
      await s.close().catch(() => undefined);
    }
    await removeTempDir(dir);
  });

  const readLog = async (): Promise<LoggedMessage[]> => {
    const text = (await readFile(logPath, "utf8")).trim();
    if (!text) return [];
    return text.split("\n").map((line) => JSON.parse(line) as LoggedMessage);
  };

  return {
    dir,
    client,
    readLog,
    async createSession(providerOptions?: Record<string, unknown>) {
      const s = (await client.createSession({
        provider: "acp-subagent-peer",
        cwd: dir,
        ...(providerOptions ? { providerOptions } : {}),
      })) as ACPAgentSession;
      sessions.push(s);
      return s;
    },
    async resumeSession(handle: AgentPersistenceHandle, purpose?: "interactive" | "history") {
      const s = await client.resumeSession(
        handle,
        { cwd: dir },
        undefined,
        purpose ? { purpose } : undefined,
      );
      sessions.push(s);
      return s;
    },
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("Timed out waiting for condition");
}

function collectEvents(session: ACPAgentSession): AgentStreamEvent[] {
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  return events;
}

function subagentEvents(events: AgentStreamEvent[]) {
  return events.filter(
    (e): e is Extract<AgentStreamEvent, { type: "provider_subagent" }> =>
      e.type === "provider_subagent",
  );
}

function timelineEvents(events: AgentStreamEvent[]) {
  return events.filter(
    (e): e is Extract<AgentStreamEvent, { type: "timeline" }> => e.type === "timeline",
  );
}

describe("ACP v1 subagents in built-in ACPAgentSession", () => {
  test("advertises clientCapabilities.subagents on real sessions, allows null opt-out, and omits on probes", async () => {
    const peer = await setupPeer({
      listSessions: true,
      sessions: [{ sessionId: "imp-1", cwd: "/tmp" }],
    });

    await peer.client.listImportableSessions();
    const probeInit = (await peer.readLog()).find((entry) => entry.method === "initialize");
    expect(
      (probeInit?.params?.clientCapabilities as Record<string, unknown> | undefined)?.subagents,
    ).toBeUndefined();

    await peer.createSession();
    const sessionInits = (await peer.readLog()).filter((entry) => entry.method === "initialize");
    expect(
      (sessionInits[1]?.params?.clientCapabilities as Record<string, unknown> | undefined)
        ?.subagents,
    ).toEqual({});

    await peer.createSession({ clientCapabilities: { subagents: null } });
    const optOutInits = (await peer.readLog()).filter((entry) => entry.method === "initialize");
    expect(
      (optOutInits[2]?.params?.clientCapabilities as Record<string, unknown> | undefined)
        ?.subagents,
    ).toBeNull();
  });

  test("handles transitive pre-response staging, nesting, and rejects cycles and reparenting", async () => {
    const peer = await setupPeer({
      sessionId: "root-1",
      onNew: [
        {
          kind: "update",
          sessionId: "root-1",
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "child-1",
            title: "Child",
            state: { state: "running" },
          },
        },
        {
          kind: "update",
          sessionId: "child-1",
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "grand-1",
            title: "Grand",
            state: { state: "running" },
          },
        },
        // Cycles / reparent attempts must be dropped.
        {
          kind: "update",
          sessionId: "child-1",
          update: { sessionUpdate: "subagent_update", sessionId: "child-1", title: "Self" },
        },
        {
          kind: "update",
          sessionId: "child-1",
          update: { sessionUpdate: "subagent_update", sessionId: "root-1", title: "Root" },
        },
        {
          kind: "update",
          sessionId: "grand-1",
          update: { sessionUpdate: "subagent_update", sessionId: "child-1", title: "Cycle" },
        },
        {
          kind: "update",
          sessionId: "root-1",
          update: { sessionUpdate: "subagent_update", sessionId: "grand-1", title: "Reparent" },
        },
      ],
    });

    const session = await peer.createSession();
    const events: AgentStreamEvent[] = [];
    // Original session/new child and grandchild announcements must flush on first subscribe.
    session.subscribe((event) => events.push(event));

    expect(await session.canStopRuntime()).toBe(false);
    expect(subagentEvents(events).map((e) => e.event)).toEqual([
      {
        type: "upsert",
        id: "child-1",
        parentSubagentId: null,
        title: "Child",
        cwd: peer.dir,
        status: "running",
        subtitle: null,
      },
      {
        type: "upsert",
        id: "grand-1",
        parentSubagentId: "child-1",
        title: "Grand",
        cwd: peer.dir,
        status: "running",
        subtitle: null,
      },
    ]);

    // Trigger metadata update on grandchild via real parent; rejected reparents must not have moved it.
    await session.sessionUpdate({
      sessionId: "child-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "grand-1",
        description: "nested",
      } as never,
    });
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "grand-1",
        description: "illegal-reparent",
      } as never,
    });

    const upserts = subagentEvents(events).map((e) => e.event);
    expect(upserts.at(-1)).toEqual({
      type: "upsert",
      id: "grand-1",
      parentSubagentId: "child-1",
      description: "nested",
    });
  });

  test("inherits child cwd for terminal/create, ignores relative paths, and rejects unknown sessionId", async () => {
    const peer = await setupPeer({ sessionId: "root-1" });
    const session = await peer.createSession();
    const makeFakeChild = () => {
      const fake = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        kill: () => boolean;
      };
      fake.stdout = new EventEmitter();
      fake.stderr = new EventEmitter();
      fake.kill = vi.fn(() => {
        fake.emit("exit", 0, null);
        return true;
      });
      return fake as never;
    };
    const spawnSpy = vi.spyOn(spawnUtils, "spawnProcess").mockImplementation(makeFakeChild);

    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c1",
        cwd: "relative/bad",
        state: { state: "running" },
      } as never,
    });
    await session.sessionUpdate({
      sessionId: "c1",
      update: { sessionUpdate: "subagent_update", sessionId: "g1" } as never,
    });

    await session.createTerminal({ sessionId: "g1", command: "echo ok" });
    expect(spawnSpy.mock.calls[0]?.[2]).toMatchObject({ cwd: peer.dir });

    await session.sessionUpdate({
      sessionId: "root-1",
      update: { sessionUpdate: "subagent_update", sessionId: "c1", cwd: "/opt/child" } as never,
    });
    await session.createTerminal({ sessionId: "g1", command: "echo ok" });
    expect(spawnSpy.mock.calls[1]?.[2]).toMatchObject({ cwd: "/opt/child" });

    await session.sessionUpdate({
      sessionId: "root-1",
      update: { sessionUpdate: "subagent_update", sessionId: "c1", cwd: null } as never,
    });
    await session.createTerminal({ sessionId: "g1", command: "echo ok" });
    expect(spawnSpy.mock.calls[2]?.[2]).toMatchObject({ cwd: peer.dir });

    await expect(
      session.createTerminal({ sessionId: "stranger", command: "echo nope" }),
    ).rejects.toThrow(/Unknown ACP session 'stranger'/);
  });

  test("handles StateUpdate variants, idempotent errors, child permission isolation, and post-cancel tool updates", async () => {
    const peer = await setupPeer({
      sessionId: "root-1",
      onPrompt: [
        {
          kind: "update",
          sessionId: "root-1",
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "c1",
            title: "Worker",
            description: "general-purpose",
            state: { state: "running" },
          },
        },
        {
          kind: "update",
          sessionId: "c1",
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "g1",
            title: "Nested",
            state: { state: "running" },
          },
        },
        // Colliding toolCallId on root and child must stay isolated.
        {
          kind: "update",
          sessionId: "root-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "shared-tc",
            title: "Root Tool",
            kind: "read",
            status: "in_progress",
          },
        },
        {
          kind: "update",
          sessionId: "c1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "shared-tc",
            title: "Child Write",
            kind: "edit",
            status: "in_progress",
          },
        },
        // Child commands, config options, and usage must not leak to parent.
        {
          kind: "update",
          sessionId: "c1",
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "child-only", description: "nope" }],
          },
        },
        {
          kind: "update",
          sessionId: "c1",
          update: { sessionUpdate: "usage_update", used: 9999, size: 10000 },
        },
        {
          kind: "update",
          sessionId: "root-1",
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "c1",
            state: { state: "requires_action" },
          },
        },
        {
          kind: "permission",
          id: "perm-c1",
          sessionId: "c1",
          toolCall: { toolCallId: "shared-tc", status: "pending" },
        },
        {
          kind: "permission",
          id: "perm-g1",
          sessionId: "g1",
          toolCall: { toolCallId: "g-tc", title: "Grand Tool", status: "pending" },
        },
      ],
    });

    const session = await peer.createSession();
    const events = collectEvents(session);

    await session.run("go");
    await waitFor(() => session.getPendingPermissions().length === 2);

    // Parent turn_completed must leave both child and grandchild permissions alive.
    const childPermReq = events.find(
      (e): e is Extract<AgentStreamEvent, { type: "permission_requested" }> =>
        e.type === "permission_requested" && e.request.metadata?.childSessionId === "c1",
    );
    expect(childPermReq).toBeDefined();
    expect(childPermReq?.turnId).toBeUndefined();
    expect(childPermReq?.request.title).toBe("Worker: Child Write");
    expect(childPermReq?.request.description).toBe("Worker (general-purpose)");
    expect(childPermReq?.request.name).toBe("edit");

    // Child usage_update and available_commands_update were ignored.
    expect(events.filter((e) => e.type === "usage_updated")).toEqual([]);
    expect(await session.listCommands()).toEqual([]);

    // Unrecognized state preserves running.
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c1",
        state: { state: "_paused" },
      } as never,
    });
    expect(await session.canStopRuntime()).toBe(false);

    // idle + cancelled cancels ONLY c1's permission (not g1's) and marks open tool calls canceled locally.
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c1",
        state: { state: "idle", stopReason: "cancelled" },
      } as never,
    });
    expect(session.getPendingPermissions().map((p) => p.title)).toEqual(["Nested: Grand Tool"]);

    const canceledChildTool = subagentEvents(events).find(
      (e) =>
        e.event.type === "timeline" &&
        e.event.id === "c1" &&
        e.event.item.type === "tool_call" &&
        e.event.item.status === "canceled",
    );
    expect(canceledChildTool).toBeDefined();

    // Still accepts later tool_call_update after local cancel mark; non-terminal statuses keep it canceled.
    await session.sessionUpdate({
      sessionId: "c1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "shared-tc",
        title: "Late update",
      } as never,
    });
    await session.sessionUpdate({
      sessionId: "c1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "shared-tc",
        status: "in_progress",
      } as never,
    });
    await session.sessionUpdate({
      sessionId: "c1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "shared-tc",
        status: "completed",
      } as never,
    });
    const childToolUpdates = subagentEvents(events)
      .filter(
        (e) =>
          e.event.type === "timeline" && e.event.id === "c1" && e.event.item.type === "tool_call",
      )
      .map((e) =>
        e.event.type === "timeline" && e.event.item.type === "tool_call"
          ? e.event.item.status
          : null,
      );
    expect(childToolUpdates).toEqual(["running", "canceled", "canceled", "canceled", "completed"]);

    // idle + error emits error once (never re-emitted on metadata-only update).
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c1",
        state: { state: "idle", stopReason: "error", error: { message: "boom" } },
      } as never,
    });
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c1",
        title: "Renamed Worker",
      } as never,
    });
    const errorItems = subagentEvents(events).filter(
      (e) => e.event.type === "timeline" && e.event.id === "c1" && e.event.item.type === "error",
    );
    expect(errorItems).toHaveLength(1);

    // unknown does not cancel grandchild's pending permission.
    await session.sessionUpdate({
      sessionId: "c1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "g1",
        state: { state: "unknown" },
      } as never,
    });
    expect(session.getPendingPermissions()).toHaveLength(1);
    expect(
      subagentEvents(events).some(
        (e) =>
          e.event.type === "upsert" &&
          e.event.id === "g1" &&
          e.event.status === "completed" &&
          e.event.subtitle === "State unknown",
      ),
    ).toBe(true);
  });

  test("maps session_message mirrored pairs, post-idle parent replies, chunks, and session tool-call links", async () => {
    const peer = await setupPeer({ sessionId: "root-1" });
    const session = await peer.createSession();
    const events = collectEvents(session);

    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c1",
        title: "Scout",
        description: "Explore",
        state: { state: "running" },
      } as never,
    });
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c2",
        title: "Reviewer",
        state: { state: "running" },
      } as never,
    });

    // Single session reference collapses to sub_agent and links toolCallId.
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "spawn-1",
        title: "Launch Scout",
        status: "in_progress",
        content: [{ type: "session", sessionId: "c1" }],
      } as never,
    });
    // Later multi-session wait tool must NOT clobber c1's toolCallId and must not collapse.
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "wait-1",
        title: "Wait for children",
        status: "completed",
        content: [
          { type: "session", sessionId: "c1" },
          { type: "session", sessionId: "c2" },
        ],
      } as never,
    });
    // Single session with rich text stays expandable.
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "read-child",
        title: "Inspect Scout",
        status: "completed",
        content: [
          { type: "session", sessionId: "c1" },
          { type: "content", content: { type: "text", text: "summary output" } },
        ],
      } as never,
    });

    // Mirrored parent -> child message: omitted on root, user_message on child.
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "session_message",
        messageId: "m-prompt",
        senderSessionId: "root-1",
        recipientSessionId: "c1",
        content: [{ type: "text", text: "Inspect repo" }],
      } as never,
    });
    await session.sessionUpdate({
      sessionId: "c1",
      update: {
        sessionUpdate: "session_message_chunk",
        messageId: "m-prompt",
        content: { type: "text", text: "Inspect " },
      } as never,
    });
    await session.sessionUpdate({
      sessionId: "c1",
      update: {
        sessionUpdate: "session_message_chunk",
        messageId: "m-prompt",
        content: { type: "text", text: "repo" },
      } as never,
    });
    await session.sessionUpdate({
      sessionId: "c1",
      update: {
        sessionUpdate: "session_message",
        messageId: "m-prompt",
        senderSessionId: "root-1",
        recipientSessionId: "c1",
      } as never,
    });

    // Child idle, then synthesized parent-only post-idle reply (no follow-up frame).
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c1",
        state: { state: "idle", stopReason: "end_turn" },
      } as never,
    });
    // Child config_option_update must be ignored.
    await session.sessionUpdate({
      sessionId: "c1",
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [
          {
            type: "select",
            id: "model",
            category: "model",
            name: "Model",
            currentValue: "child-model",
            options: [{ value: "child-model", name: "Child Model" }],
          },
        ],
      } as never,
    });
    expect((await session.getRuntimeInfo()).model).toBeNull();

    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "session_message",
        messageId: "toolu_123:reply",
        senderSessionId: "c1",
        recipientSessionId: "root-1",
        content: [{ type: "text", text: "All green" }],
      } as never,
    });

    // Unknown sender/recipient message on root -> info notification without prefix.
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "session_message",
        messageId: "m-unknown",
        content: [{ type: "text", text: "System notice" }],
      } as never,
    });

    const linkUpserts = subagentEvents(events).filter(
      (e) => e.event.type === "upsert" && e.event.id === "c1" && e.event.toolCallId !== undefined,
    );
    expect(linkUpserts).toEqual([
      {
        type: "provider_subagent",
        provider: "acp-subagent-peer",
        event: { type: "upsert", id: "c1", parentSubagentId: null, toolCallId: "spawn-1" },
      },
    ]);

    const rootToolCalls = timelineEvents(events)
      .map((e) => e.item)
      .filter((item) => item.type === "tool_call");
    expect(rootToolCalls.find((t) => t.callId === "spawn-1")?.detail).toEqual({
      type: "sub_agent",
      childSessionId: "c1",
      description: "Scout",
      subAgentType: "Explore",
      log: "",
    });
    expect(rootToolCalls.find((t) => t.callId === "wait-1")?.detail.type).not.toBe("sub_agent");
    expect(rootToolCalls.find((t) => t.callId === "read-child")?.detail.type).not.toBe("sub_agent");

    const childUserMessages = subagentEvents(events).filter(
      (e) =>
        e.event.type === "timeline" && e.event.id === "c1" && e.event.item.type === "user_message",
    );
    expect(childUserMessages).toEqual([
      {
        type: "provider_subagent",
        provider: "acp-subagent-peer",
        event: {
          type: "timeline",
          id: "c1",
          item: { type: "user_message", messageId: "m-prompt", text: "Inspect repo" },
        },
      },
    ]);

    const rootNotifications = timelineEvents(events)
      .map((e) => e.item)
      .filter((item) => item.type === "notification");
    expect(rootNotifications).toEqual([
      { type: "notification", level: "info", message: "From Scout:\nAll green" },
      { type: "notification", level: "info", message: "System notice" },
    ]);
    // Outgoing parent -> child message must not appear as parent assistant prose.
    expect(timelineEvents(events).some((e) => e.item.type === "assistant_message")).toBe(false);
  });

  test("preserves replayed provider_subagent history on session/load and emits live post-load unconfirmed upsert", async () => {
    const peer = await setupPeer({
      loadSession: true,
      onLoad: [
        {
          kind: "update",
          sessionId: "root-1",
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "c1",
            title: "Read two files",
            description: "general-purpose",
            capabilities: { cancel: {} },
            state: { state: "running" },
          },
        },
        {
          kind: "update",
          sessionId: "c1",
          update: {
            sessionUpdate: "session_message",
            messageId: "m1",
            senderSessionId: "c1",
            recipientSessionId: "root-1",
            content: [{ type: "text", text: "Done reading" }],
          },
        },
        {
          kind: "update",
          sessionId: "root-1",
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "c1",
            state: { state: "idle", stopReason: "end_turn" },
          },
        },
      ],
    });

    const session = await peer.resumeSession({
      provider: "acp-subagent-peer",
      sessionId: "root-1",
      nativeHandle: "root-1",
    });

    const history: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) {
      history.push(event);
    }

    const replayedSubagents = subagentEvents(history);
    expect(replayedSubagents[0]).toMatchObject({
      type: "provider_subagent",
      event: {
        type: "upsert",
        id: "c1",
        title: "Read two files",
        description: "general-purpose",
        status: "completed",
        subtitle: "State unknown",
      },
    });
    expect(
      replayedSubagents.some(
        (e) =>
          e.event.type === "timeline" &&
          e.event.id === "c1" &&
          e.event.item.type === "assistant_message" &&
          e.event.item.text === "Done reading",
      ),
    ).toBe(true);

    // Subscribing after load delivers the live reconciliation upsert bypassing applyHistory.
    const liveEvents = collectEvents(session);
    expect(subagentEvents(liveEvents)).toEqual([
      {
        type: "provider_subagent",
        provider: "acp-subagent-peer",
        event: {
          type: "upsert",
          id: "c1",
          parentSubagentId: null,
          title: "Read two files",
          description: "general-purpose",
          cwd: peer.dir,
          status: "completed",
          subtitle: "State unknown",
        },
      },
    ]);

    // Bare post-load live update clears subtitle without blanking title/description.
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c1",
        state: { state: "idle", stopReason: "end_turn" },
      } as never,
    });
    expect(subagentEvents(liveEvents).at(-1)).toEqual({
      type: "provider_subagent",
      provider: "acp-subagent-peer",
      event: {
        type: "upsert",
        id: "c1",
        parentSubagentId: null,
        status: "completed",
        subtitle: null,
      },
    });
  });

  test("settles active children as Disconnected on close and keeps canStopRuntime false while active", async () => {
    const peer = await setupPeer({ sessionId: "root-1" });
    const session = await peer.createSession();
    const events = collectEvents(session);

    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c1",
        title: "Background",
        state: { state: "running" },
      } as never,
    });
    await session.sessionUpdate({
      sessionId: "c1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "bg-tc",
        title: "Long tool",
        status: "in_progress",
      } as never,
    });
    expect(await session.canStopRuntime()).toBe(false);

    await session.close();

    expect(
      subagentEvents(events).some(
        (e) =>
          e.event.type === "timeline" &&
          e.event.id === "c1" &&
          e.event.item.type === "tool_call" &&
          e.event.item.callId === "bg-tc" &&
          e.event.item.status === "canceled",
      ),
    ).toBe(true);
    expect(subagentEvents(events).at(-1)).toEqual({
      type: "provider_subagent",
      provider: "acp-subagent-peer",
      event: {
        type: "upsert",
        id: "c1",
        parentSubagentId: null,
        status: "completed",
        subtitle: "Disconnected",
      },
    });
  });

  test("settles active children and cancels child pending permissions on unexpected process exit", async () => {
    const peer = await setupPeer({
      sessionId: "root-1",
      onPrompt: [
        {
          kind: "update",
          sessionId: "root-1",
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "c1",
            title: "Worker",
            state: { state: "requires_action" },
          },
        },
        {
          kind: "permission",
          id: "perm-exit",
          sessionId: "c1",
          toolCall: { toolCallId: "tc-exit", title: "Write", status: "pending" },
        },
      ],
      afterPrompt: [
        { kind: "delay", ms: 30 },
        { kind: "exit", code: 1 },
      ],
    });

    const session = await peer.createSession();
    const events = collectEvents(session);
    await session.run("start");

    const hasDisconnected = (e: Extract<AgentStreamEvent, { type: "provider_subagent" }>) =>
      e.event.type === "upsert" &&
      e.event.id === "c1" &&
      e.event.status === "completed" &&
      e.event.subtitle === "Disconnected";
    await waitFor(() => subagentEvents(events).some(hasDisconnected));
    expect(session.getPendingPermissions()).toEqual([]);
  });

  test("flushes chunked background reply when finalized by a participant-only session_message with no follow-up frame", async () => {
    const peer = await setupPeer({ sessionId: "root-1" });
    const session = await peer.createSession();
    const events = collectEvents(session);

    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c1",
        title: "Scout",
        state: { state: "idle", stopReason: "end_turn" },
      } as never,
    });

    // Chunks arrive first, then participant-only upsert closes the message outside any turn.
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "session_message_chunk",
        messageId: "bg-reply",
        content: { type: "text", text: "Background " },
      } as never,
    });
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "session_message_chunk",
        messageId: "bg-reply",
        content: { type: "text", text: "done" },
      } as never,
    });
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "session_message",
        messageId: "bg-reply",
        senderSessionId: "c1",
        recipientSessionId: "root-1",
      } as never,
    });

    expect(timelineEvents(events).map((e) => e.item)).toEqual([
      { type: "notification", level: "info", message: "From Scout:\nBackground done" },
    ]);
  });

  test("preserves full interleaved parent reply text (A -> B -> A) without duplicate rows or dropped suffix", async () => {
    const peer = await setupPeer({ sessionId: "root-1", holdPrompt: true });
    const session = await peer.createSession();
    const events = collectEvents(session);

    await session.startTurn("go");
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c1",
        title: "Scout",
        state: { state: "running" },
      } as never,
    });
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "session_message",
        messageId: "msg-a",
        senderSessionId: "c1",
        recipientSessionId: "root-1",
        content: [{ type: "text", text: "Hello" }],
      } as never,
    });
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "session_message",
        messageId: "msg-b",
        content: [{ type: "text", text: "Notice" }],
      } as never,
    });
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "session_message_chunk",
        messageId: "msg-a",
        content: { type: "text", text: "!" },
      } as never,
    });
    // Non-message update flushes both whole messages in order.
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c1",
        state: { state: "idle", stopReason: "end_turn" },
      } as never,
    });

    expect(
      timelineEvents(events)
        .map((e) => e.item)
        .filter((item) => item.type === "notification"),
    ).toEqual([
      { type: "notification", level: "info", message: "From Scout:\nHello!" },
      { type: "notification", level: "info", message: "Notice" },
    ]);
  });

  test("preserves full interleaved background reply (A -> B -> A) after prompt return while sender is still running", async () => {
    const peer = await setupPeer({ sessionId: "root-1" });
    const session = await peer.createSession();
    const events = collectEvents(session);

    await session.run("launch bg");
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c1",
        title: "Scout",
        state: { state: "running" },
      } as never,
    });
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "session_message",
        messageId: "bg-a",
        senderSessionId: "c1",
        recipientSessionId: "root-1",
        content: [{ type: "text", text: "Hello" }],
      } as never,
    });
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "session_message",
        messageId: "bg-b",
        content: [{ type: "text", text: "Side note" }],
      } as never,
    });
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "session_message_chunk",
        messageId: "bg-a",
        content: { type: "text", text: "!" },
      } as never,
    });
    // Sender becomes idle -> flushes bg-a whole with the "!" suffix intact.
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c1",
        state: { state: "idle", stopReason: "end_turn" },
      } as never,
    });

    expect(
      timelineEvents(events)
        .map((e) => e.item)
        .filter((item) => item.type === "notification"),
    ).toEqual([
      { type: "notification", level: "info", message: "Side note" },
      { type: "notification", level: "info", message: "From Scout:\nHello!" },
    ]);
  });

  test("handles bare post-load live update arriving before first subscribe", async () => {
    const peer = await setupPeer({
      loadSession: true,
      onLoad: [
        {
          kind: "update",
          sessionId: "root-1",
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "c1",
            title: "Pre-subscribe child",
            description: "general-purpose",
            state: { state: "running" },
          },
        },
      ],
    });

    const session = await peer.resumeSession({
      provider: "acp-subagent-peer",
      sessionId: "root-1",
      nativeHandle: "root-1",
    });

    // Deterministically process the bare post-load idle frame before subscribing.
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c1",
        state: { state: "idle", stopReason: "end_turn" },
      } as never,
    });

    const events = collectEvents(session);
    expect(subagentEvents(events)).toEqual([
      {
        type: "provider_subagent",
        provider: "acp-subagent-peer",
        event: {
          type: "upsert",
          id: "c1",
          parentSubagentId: null,
          title: "Pre-subscribe child",
          description: "general-purpose",
          cwd: peer.dir,
          status: "completed",
          subtitle: null,
        },
      },
    ]);
  });

  test("reconciles a child left running in shared timeline storage to State unknown via live post-load upsert", async () => {
    const logger = createTestLogger();
    const peer = await setupPeer({
      loadSession: true,
      onLoad: [
        {
          kind: "update",
          sessionId: "root-1",
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "c1",
            title: "Previously running",
            description: "general-purpose",
            state: { state: "running" },
          },
        },
      ],
    });

    const storage = new AgentStorage(path.join(peer.dir, "agents"), logger);
    const backend = new DeferredTimelineBackend();
    const firstManager = new AgentManager({
      clients: { "acp-subagent-peer": peer.client },
      registry: storage,
      logger,
      timeline: new AgentTimeline(backend),
    });
    const nextManager = new AgentManager({
      clients: { "acp-subagent-peer": peer.client },
      registry: storage,
      logger,
      timeline: new AgentTimeline(backend),
    });
    const closeAll = async () => {
      const closures: Promise<void>[] = [];
      for (const a of firstManager.listAgents()) closures.push(firstManager.closeAgent(a.id));
      for (const a of nextManager.listAgents()) closures.push(nextManager.closeAgent(a.id));
      await Promise.allSettled(closures);
      await storage.flush().catch(() => undefined);
    };
    cleanups.push(closeAll);

    const firstSession = await firstManager.createAgent(
      { provider: "acp-subagent-peer", cwd: peer.dir },
      undefined,
      { workspaceId: undefined },
    );
    const liveSession = firstManager.getAgent(firstSession.id)?.session as ACPAgentSession;
    expect(liveSession).toBeDefined();

    await liveSession!.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c1",
        title: "Previously running",
        description: "general-purpose",
        state: { state: "running" },
      } as never,
    });
    await firstManager.flush();
    await storage.flush();
    expect((await firstManager.getProviderSubagent(firstSession.id, "c1"))?.status).toBe("running");

    // Simulate reload on a fresh AgentManager reusing the same shared DeferredTimelineBackend.
    await ensureAgentLoaded(firstSession.id, {
      agentManager: nextManager,
      agentStorage: storage,
      logger,
    });
    await nextManager.flush();
    expect(await nextManager.getProviderSubagent(firstSession.id, "c1")).toMatchObject({
      id: "c1",
      title: "Previously running",
      status: "completed",
      subtitle: "State unknown",
    });
  });

  test("reconcileProviderHistory restores unseen child title, tool link, and timeline after post-load reconciliation upsert", async () => {
    const logger = createTestLogger();
    const peer = await setupPeer({
      loadSession: true,
      onLoad: [
        {
          kind: "update",
          sessionId: "root-1",
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "u-new",
            content: { type: "text", text: "External prompt" },
          },
        },
        {
          kind: "update",
          sessionId: "root-1",
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "c-unseen",
            title: "External child",
            description: "general-purpose",
            state: { state: "idle", stopReason: "end_turn" },
          },
        },
        {
          kind: "update",
          sessionId: "root-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "spawn-unseen",
            title: "Launch External child",
            status: "completed",
            content: [{ type: "session", sessionId: "c-unseen" }],
          },
        },
        {
          kind: "update",
          sessionId: "c-unseen",
          update: {
            sessionUpdate: "session_message",
            messageId: "m-unseen",
            senderSessionId: "c-unseen",
            recipientSessionId: "root-1",
            content: [{ type: "text", text: "External result" }],
          },
        },
      ],
    });

    const storage = new AgentStorage(path.join(peer.dir, "agents"), logger);
    const backend = new DeferredTimelineBackend();
    const firstManager = new AgentManager({
      clients: { "acp-subagent-peer": peer.client },
      registry: storage,
      logger,
      timeline: new AgentTimeline(backend),
    });
    const nextManager = new AgentManager({
      clients: { "acp-subagent-peer": peer.client },
      registry: storage,
      logger,
      timeline: new AgentTimeline(backend),
    });
    const closeAll = async () => {
      const closures: Promise<void>[] = [];
      for (const a of firstManager.listAgents()) closures.push(firstManager.closeAgent(a.id));
      for (const a of nextManager.listAgents()) closures.push(nextManager.closeAgent(a.id));
      await Promise.allSettled(closures);
      await storage.flush().catch(() => undefined);
    };
    cleanups.push(closeAll);

    const firstSession = await firstManager.createAgent(
      { provider: "acp-subagent-peer", cwd: peer.dir },
      undefined,
      { workspaceId: undefined },
    );
    await firstManager.flush();
    await storage.flush();
    expect(await firstManager.getProviderSubagent(firstSession.id, "c-unseen")).toBeNull();

    await ensureAgentLoaded(firstSession.id, {
      agentManager: nextManager,
      agentStorage: storage,
      logger,
    });
    await nextManager.flush();

    expect(await nextManager.reconcileProviderHistory(firstSession.id)).toEqual({
      kind: "appended",
    });
    await nextManager.flush();

    expect(await nextManager.getProviderSubagent(firstSession.id, "c-unseen")).toMatchObject({
      id: "c-unseen",
      title: "External child",
      description: "general-purpose",
      toolCallId: "spawn-unseen",
      status: "completed",
      subtitle: "State unknown",
    });
    const childPage = await nextManager.fetchProviderSubagentTimeline(firstSession.id, "c-unseen");
    expect(childPage.rows.map((row) => row.item)).toEqual([
      {
        type: "assistant_message",
        messageId: "m-unseen",
        text: "External result",
      },
    ]);
  });

  test("reconcileProviderHistory restores unseen child timeline even when a bare post-load idle update cleared subtitle", async () => {
    const logger = createTestLogger();
    const peer = await setupPeer({
      loadSession: true,
      onLoad: [
        {
          kind: "update",
          sessionId: "root-1",
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "u-new-idle",
            content: { type: "text", text: "External prompt" },
          },
        },
        {
          kind: "update",
          sessionId: "root-1",
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "c-idle-unseen",
            title: "External child",
            description: "general-purpose",
            state: { state: "running" },
          },
        },
        {
          kind: "update",
          sessionId: "c-idle-unseen",
          update: {
            sessionUpdate: "session_message",
            messageId: "m-idle-unseen",
            senderSessionId: "c-idle-unseen",
            recipientSessionId: "root-1",
            content: [{ type: "text", text: "Completed before subscribe" }],
          },
        },
      ],
    });

    // Wrap resumeSession so the bare post-load idle update runs before AgentManager subscribes.
    const origResume = peer.client.resumeSession.bind(peer.client);
    const resumeSpy = vi
      .spyOn(peer.client, "resumeSession")
      .mockImplementationOnce(async (...args) => {
        const session = await origResume(...args);
        await session.sessionUpdate({
          sessionId: "root-1",
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "c-idle-unseen",
            state: { state: "idle", stopReason: "end_turn" },
          } as never,
        });
        return session;
      });

    const storage = new AgentStorage(path.join(peer.dir, "agents"), logger);
    const backend = new DeferredTimelineBackend();
    const firstManager = new AgentManager({
      clients: { "acp-subagent-peer": peer.client },
      registry: storage,
      logger,
      timeline: new AgentTimeline(backend),
    });
    const nextManager = new AgentManager({
      clients: { "acp-subagent-peer": peer.client },
      registry: storage,
      logger,
      timeline: new AgentTimeline(backend),
    });
    const closeAll = async () => {
      const closures: Promise<void>[] = [];
      for (const a of firstManager.listAgents()) closures.push(firstManager.closeAgent(a.id));
      for (const a of nextManager.listAgents()) closures.push(nextManager.closeAgent(a.id));
      await Promise.allSettled(closures);
      await storage.flush().catch(() => undefined);
      resumeSpy.mockRestore();
    };
    cleanups.push(closeAll);

    const firstSession = await firstManager.createAgent(
      { provider: "acp-subagent-peer", cwd: peer.dir },
      undefined,
      { workspaceId: undefined },
    );
    await firstManager.flush();
    await storage.flush();

    await ensureAgentLoaded(firstSession.id, {
      agentManager: nextManager,
      agentStorage: storage,
      logger,
    });
    await nextManager.flush();
    expect(await nextManager.getProviderSubagent(firstSession.id, "c-idle-unseen")).toMatchObject({
      status: "completed",
      subtitle: null,
    });

    expect(await nextManager.reconcileProviderHistory(firstSession.id)).toEqual({
      kind: "appended",
    });
    await nextManager.flush();

    expect(await nextManager.getProviderSubagent(firstSession.id, "c-idle-unseen")).toMatchObject({
      id: "c-idle-unseen",
      title: "External child",
      description: "general-purpose",
      status: "completed",
      subtitle: null,
    });
    const childPage = await nextManager.fetchProviderSubagentTimeline(
      firstSession.id,
      "c-idle-unseen",
    );
    expect(childPage.rows.map((row) => row.item)).toEqual([
      {
        type: "assistant_message",
        messageId: "m-idle-unseen",
        text: "Completed before subscribe",
      },
    ]);
  });
});

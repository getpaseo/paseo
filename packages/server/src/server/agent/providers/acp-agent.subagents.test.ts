import { readFile, realpath, writeFile } from "node:fs/promises";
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

const childUpsert = (state: Record<string, unknown>, title = "Child"): PeerAction => ({
  kind: "update",
  sessionId: "root-1",
  update: { sessionUpdate: "subagent_update", sessionId: "c1", title, state },
});

const userPrompt = (messageId: string): PeerAction => ({
  kind: "update",
  sessionId: "root-1",
  update: {
    sessionUpdate: "user_message_chunk",
    messageId,
    content: { type: "text", text: "hello" },
  },
});

const parentReply = (messageId: string): PeerAction => ({
  kind: "update",
  sessionId: "root-1",
  update: {
    sessionUpdate: "agent_message_chunk",
    messageId,
    content: { type: "text", text: "On it" },
  },
});

const childResult: PeerAction = {
  kind: "update",
  sessionId: "c1",
  update: {
    sessionUpdate: "session_message",
    messageId: "m-child",
    senderSessionId: "c1",
    recipientSessionId: "root-1",
    content: [{ type: "text", text: "Child result" }],
  },
};

/** One stored chat opened by successive daemons: each `restart()` is a new manager over it. */
async function setupDaemon(scenario: PeerScenario) {
  const peer = await setupPeer(scenario);
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(peer.dir, "agents"), logger);
  const backend = new DeferredTimelineBackend();
  const managers: AgentManager[] = [];
  const restart = () => {
    const manager = new AgentManager({
      clients: { "acp-subagent-peer": peer.client },
      registry: storage,
      logger,
      timeline: new AgentTimeline(backend),
    });
    managers.push(manager);
    return manager;
  };
  cleanups.push(async () => {
    await Promise.allSettled(
      managers.flatMap((manager) => manager.listAgents().map((a) => manager.closeAgent(a.id))),
    );
    await storage.flush().catch(() => undefined);
  });

  return {
    peer,
    restart,
    /** The next lookup of stored children fails. */
    failNextChildLookup() {
      vi.spyOn(backend, "children").mockRejectedValueOnce(new Error("child lookup failed"));
    },
    /** The same failure, for a lookup made once the replacement session has resumed. */
    failChildLookupAfterResume() {
      const resume = peer.client.resumeSession.bind(peer.client);
      vi.spyOn(peer.client, "resumeSession").mockImplementationOnce(async (...args) => {
        const session = await resume(...args);
        this.failNextChildLookup();
        return session;
      });
    },
    /** Every lifecycle the chat's subscribers are told about from now on. */
    recordLifecycles(manager: AgentManager, agentId: string) {
      const lifecycles: string[] = [];
      manager.subscribe(
        (event) => {
          if (event.type === "agent_state") lifecycles.push(event.agent.lifecycle);
        },
        { agentId, replayState: false },
      );
      return lifecycles;
    },
    async createChat(manager: AgentManager) {
      const agent = await manager.createAgent(
        { provider: "acp-subagent-peer", cwd: peer.dir },
        undefined,
        { workspaceId: undefined },
      );
      return agent.id;
    },
    /** What the next `session/load` replays. */
    async replay(onLoad: PeerAction[]) {
      scenario.onLoad = onLoad;
      await writeFile(path.join(peer.dir, "scenario.json"), JSON.stringify(scenario));
    },
    async reopen(agentId: string) {
      await storage.flush();
      const manager = restart();
      await ensureAgentLoaded(agentId, { agentManager: manager, agentStorage: storage, logger });
      await manager.flush();
      return manager;
    },
    liveSession(manager: AgentManager, agentId: string) {
      return manager.getAgent(agentId)?.session as ACPAgentSession;
    },
    async childRows(manager: AgentManager, agentId: string) {
      const page = await manager.fetchProviderSubagentTimeline(agentId, "c1");
      return page.rows.map((row) => row.item);
    },
    /** Delivers an update once the provider session is open but before anything subscribes. */
    updateBeforeSubscribe(update: Record<string, unknown>) {
      const resume = peer.client.resumeSession.bind(peer.client);
      vi.spyOn(peer.client, "resumeSession").mockImplementationOnce(async (...args) => {
        const session = await resume(...args);
        await session.sessionUpdate({ sessionId: "root-1", update: update as never });
        return session;
      });
    },
  };
}

const childResultRow = {
  type: "assistant_message",
  messageId: "m-child",
  text: "Child result",
};

async function submittedPromptId(manager: AgentManager, agentId: string): Promise<string> {
  const [prompt] = (await manager.fetchTimeline(agentId)).rows;
  if (prompt?.item.type !== "user_message" || !prompt.item.messageId) {
    throw new Error("Expected the submitted prompt");
  }
  return prompt.item.messageId;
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
    const childDir = await createTempDir("acp-child-cwd-", { cleanup: "manual" });
    cleanups.push(() => removeTempDir(childDir));
    let terminals = 0;
    /** Runs a real terminal for the session and reports the directory it started in. */
    const startedIn = async (sessionId: string) => {
      // A file, because terminal output can still arrive after the process has exited.
      const report = path.join(peer.dir, `started-in-${++terminals}`);
      const { terminalId } = await session.createTerminal({
        sessionId,
        command: process.execPath,
        args: ["-e", "require('node:fs').writeFileSync(process.argv[1], process.cwd())", report],
      });
      await session.waitForTerminalExit({ sessionId, terminalId });
      return realpath(await readFile(report, "utf8"));
    };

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

    expect(await startedIn("g1")).toBe(await realpath(peer.dir));

    await session.sessionUpdate({
      sessionId: "root-1",
      update: { sessionUpdate: "subagent_update", sessionId: "c1", cwd: childDir } as never,
    });
    expect(await startedIn("g1")).toBe(await realpath(childDir));

    await session.sessionUpdate({
      sessionId: "root-1",
      update: { sessionUpdate: "subagent_update", sessionId: "c1", cwd: null } as never,
    });
    expect(await startedIn("g1")).toBe(await realpath(peer.dir));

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

  test("keeps replayed children as history and emits nothing live for them on session/load", async () => {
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

    // Replayed children are readable without consuming the history.
    expect(session.replayedSubagents()).toEqual(session.replayedSubagents());
    const replayed = session.replayedSubagents();
    expect(replayed[0]).toMatchObject({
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
    expect(replayed.map((entry) => entry.event)).toContainEqual({
      type: "timeline",
      id: "c1",
      item: { type: "assistant_message", messageId: "m1", text: "Done reading" },
    });

    const liveEvents = collectEvents(session);
    expect(subagentEvents(liveEvents)).toEqual([]);

    const history: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) {
      history.push(event);
    }
    expect(subagentEvents(history)).toEqual(replayed);

    // Bare post-load live update clears subtitle without blanking title/description.
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c1",
        state: { state: "idle", stopReason: "end_turn" },
      } as never,
    });
    expect(subagentEvents(liveEvents)).toEqual([
      {
        type: "provider_subagent",
        provider: "acp-subagent-peer",
        event: {
          type: "upsert",
          id: "c1",
          parentSubagentId: null,
          status: "completed",
          subtitle: null,
        },
      },
    ]);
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
      prompts: [
        [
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
        [{ kind: "exit", code: 1 }],
      ],
    });

    const session = await peer.createSession();
    const events = collectEvents(session);
    await session.run("start");
    await waitFor(() => session.getPendingPermissions().length > 0);
    expect(session.getPendingPermissions()).toEqual([
      expect.objectContaining({
        metadata: expect.objectContaining({ childSessionId: "c1" }),
      }),
    ]);

    await session.startTurn("exit");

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

  test("shows whole messages at once and appends a late chunk as its own row during a turn", async () => {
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
    const notifications = () =>
      timelineEvents(events)
        .map((e) => e.item)
        .filter((item) => item.type === "notification");
    expect(notifications()).toEqual([
      { type: "notification", level: "info", message: "From Scout:\nHello" },
      { type: "notification", level: "info", message: "Notice" },
    ]);
    // A boundary flushes the late chunk.
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c1",
        state: { state: "idle", stopReason: "end_turn" },
      } as never,
    });

    expect(notifications()).toEqual([
      { type: "notification", level: "info", message: "From Scout:\nHello" },
      { type: "notification", level: "info", message: "Notice" },
      { type: "notification", level: "info", message: "From Scout:\n!" },
    ]);
  });

  test.each([
    {
      when: "during the parent's turn",
      holdPrompt: true,
      prompt: (session: ACPAgentSession) => session.startTurn("go"),
    },
    {
      when: "after the parent's turn",
      holdPrompt: false,
      prompt: (session: ACPAgentSession) => session.run("go"),
    },
  ])(
    "shows a still-running child's mid-run message without another frame $when",
    async ({ holdPrompt, prompt }) => {
      const peer = await setupPeer({ sessionId: "root-1", holdPrompt });
      const session = await peer.createSession();
      const events = collectEvents(session);
      await prompt(session);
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
          messageId: "progress",
          senderSessionId: "c1",
          recipientSessionId: "root-1",
          content: [{ type: "text", text: "Halfway" }],
        } as never,
      });

      expect(timelineEvents(events).map((e) => e.item)).toContainEqual({
        type: "notification",
        level: "info",
        message: "From Scout:\nHalfway",
      });
    },
  );

  test("appends late chunks and rewrites of a child's prompt without losing text", async () => {
    const peer = await setupPeer({ sessionId: "root-1" });
    const session = await peer.createSession();
    const events = collectEvents(session);
    const childRows = () =>
      subagentEvents(events).flatMap((e) => (e.event.type === "timeline" ? [e.event.item] : []));
    const toChild = (update: Record<string, unknown>) =>
      session.sessionUpdate({ sessionId: "c1", update: update as never });
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "c1",
        state: { state: "running" },
      } as never,
    });
    await toChild({
      sessionUpdate: "session_message",
      messageId: "task",
      senderSessionId: "root-1",
      recipientSessionId: "c1",
      content: [{ type: "text", text: "Read a." }],
    });
    for (const text of [" Then", " b."]) {
      await toChild({
        sessionUpdate: "session_message_chunk",
        messageId: "task",
        content: { type: "text", text },
      });
    }
    await toChild({
      sessionUpdate: "plan",
      entries: [],
    });
    await toChild({
      sessionUpdate: "session_message",
      messageId: "task",
      content: [{ type: "text", text: "Read only c." }],
    });

    expect(childRows().filter((item) => item.type === "user_message")).toEqual([
      { type: "user_message", messageId: "task", text: "Read a." },
      { type: "user_message", messageId: "task", text: " Then b." },
      { type: "user_message", messageId: "task", text: "Read only c." },
    ]);
  });

  test("reopening a chat imports a child Paseo never stored, with its messages", async () => {
    const daemon = await setupDaemon({ loadSession: true, onPrompt: [parentReply("a1")] });
    const first = daemon.restart();
    const agentId = await daemon.createChat(first);
    await first.runAgent(agentId, "hello");
    await first.flush();
    // The agent replays its own prompt ids, as claude-agent-acp does.
    await daemon.replay([
      userPrompt("agent-own-id"),
      parentReply("a1"),
      childUpsert({ state: "idle", stopReason: "end_turn" }),
      childResult,
    ]);

    const next = await daemon.reopen(agentId);

    expect(await next.getProviderSubagent(agentId, "c1")).toMatchObject({
      title: "Child",
      status: "completed",
      subtitle: "State unknown",
    });
    expect(await daemon.childRows(next, agentId)).toEqual([childResultRow]);
    expect((await next.reconcileProviderHistory(agentId)).kind).toBe("diverged");
    expect(await daemon.childRows(next, agentId)).toEqual([childResultRow]);
  });

  test.each([
    {
      stored: "failed",
      live: { state: "idle", stopReason: "refusal" },
      expected: { status: "failed", subtitle: null },
    },
    {
      stored: "canceled",
      live: { state: "idle", stopReason: "cancelled" },
      expected: { status: "canceled", subtitle: null },
    },
    {
      stored: "completed",
      live: { state: "idle", stopReason: "end_turn" },
      expected: { status: "completed", subtitle: null },
    },
    // A daemon that stopped without closing the chat left the child running.
    {
      stored: "running",
      live: { state: "running" },
      expected: { status: "completed", subtitle: "State unknown" },
    },
  ])("reopening a chat with a child stored as $stored", async ({ live, expected }) => {
    const daemon = await setupDaemon({ loadSession: true });
    const first = daemon.restart();
    const agentId = await daemon.createChat(first);
    const update = childUpsert(live).update!;
    await daemon
      .liveSession(first, agentId)
      .sessionUpdate({ sessionId: "root-1", update: update as never });
    await first.flush();
    await daemon.replay([childUpsert(live)]);

    const next = await daemon.reopen(agentId);

    expect(await next.getProviderSubagent(agentId, "c1")).toMatchObject(expected);
  });

  test("a reopen that cannot read stored children fails, and the next one imports them", async () => {
    const daemon = await setupDaemon({ loadSession: true });
    const first = daemon.restart();
    const agentId = await daemon.createChat(first);
    await first.flush();
    await daemon.replay([childUpsert({ state: "idle", stopReason: "end_turn" }), childResult]);
    daemon.failNextChildLookup();

    await expect(daemon.reopen(agentId)).rejects.toThrow("child lookup failed");
    const next = await daemon.reopen(agentId);

    expect(await daemon.childRows(next, agentId)).toEqual([childResultRow]);
  });

  test("a Reload that cannot read stored children reports the chat closed", async () => {
    const daemon = await setupDaemon({ loadSession: true });
    const manager = daemon.restart();
    const agentId = await daemon.createChat(manager);
    await manager.flush();
    await daemon.replay([childUpsert({ state: "idle", stopReason: "end_turn" }), childResult]);
    daemon.failChildLookupAfterResume();
    const lifecycles = daemon.recordLifecycles(manager, agentId);

    await expect(manager.reloadAgentSession(agentId)).rejects.toThrow("child lookup failed");

    expect(lifecycles.at(-1)).toBe("closed");
  });

  test("keeps a child's newer title when Reload appends replayed history", async () => {
    const daemon = await setupDaemon({ loadSession: true, onPrompt: [parentReply("a1")] });
    const first = daemon.restart();
    const agentId = await daemon.createChat(first);
    await first.runAgent(agentId, "hello");
    await first.flush();
    const promptId = await submittedPromptId(first, agentId);
    await daemon.replay([
      userPrompt(promptId),
      parentReply("a1"),
      childUpsert({ state: "idle", stopReason: "end_turn" }),
      userPrompt("prompt-from-elsewhere"),
      parentReply("a2"),
    ]);
    const next = await daemon.reopen(agentId);
    await daemon.liveSession(next, agentId).sessionUpdate({
      sessionId: "root-1",
      update: { sessionUpdate: "subagent_update", sessionId: "c1", title: "Renamed" } as never,
    });
    await next.flush();

    expect(await next.reconcileProviderHistory(agentId)).toEqual({ kind: "appended" });
    await next.flush();

    expect((await next.getProviderSubagent(agentId, "c1"))?.title).toBe("Renamed");
  });

  test("applies a live update received during load on top of the replay", async () => {
    const daemon = await setupDaemon({ loadSession: true });
    const first = daemon.restart();
    const agentId = await daemon.createChat(first);
    await daemon.replay([childUpsert({ state: "running" }), childResult]);
    daemon.updateBeforeSubscribe({
      sessionUpdate: "subagent_update",
      sessionId: "c1",
      state: { state: "idle", stopReason: "end_turn" },
    });

    const next = await daemon.reopen(agentId);

    expect(await next.getProviderSubagent(agentId, "c1")).toMatchObject({
      title: "Child",
      status: "completed",
      subtitle: null,
    });
    expect(await daemon.childRows(next, agentId)).toEqual([childResultRow]);
  });

  test("keeps a child's message to the parent that arrives during load", async () => {
    const daemon = await setupDaemon({ loadSession: true });
    const first = daemon.restart();
    const agentId = await daemon.createChat(first);
    await daemon.replay([childUpsert({ state: "running" })]);
    daemon.updateBeforeSubscribe(childResult.update!);

    const next = await daemon.reopen(agentId);

    const rows = (await next.fetchTimeline(agentId)).rows.map((row) => row.item);
    expect(rows).toContainEqual({
      type: "notification",
      level: "info",
      message: "From Child:\nChild result",
    });
  });

  test("applies a live update on top of the replay when importing a chat", async () => {
    const daemon = await setupDaemon({
      loadSession: true,
      onLoad: [userPrompt("u1"), childUpsert({ state: "running" }), childResult],
    });
    daemon.updateBeforeSubscribe({
      sessionUpdate: "subagent_update",
      sessionId: "c1",
      state: { state: "idle", stopReason: "end_turn" },
    });
    const manager = daemon.restart();

    const imported = await manager.importProviderSession({
      provider: "acp-subagent-peer",
      providerHandleId: "root-1",
      cwd: daemon.peer.dir,
      workspaceId: "ws-imported",
      assertWorkspaceActive: async () => {},
    });
    await manager.flush();

    expect(await manager.getProviderSubagent(imported.id, "c1")).toMatchObject({
      title: "Child",
      status: "completed",
      subtitle: null,
    });
    expect(await daemon.childRows(manager, imported.id)).toEqual([childResultRow]);
  });
});

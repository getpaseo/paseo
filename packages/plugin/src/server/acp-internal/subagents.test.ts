import { describe, expect, it, vi } from "vitest";
import { AcpSessionMessageAssembler } from "./session-message-assembler.js";
import { AcpSubagentRegistry, type AcpSubagentStatePatch } from "./subagent-registry.js";
import {
  AcpSubagentSessions,
  extractSessionContentIds,
  shouldCollapseToSubAgentDetail,
  type AcpSubagentSessionUpdate,
} from "./subagents.js";

const NOTHING = { upserts: [], effects: [] };

function applyState(registry: AcpSubagentRegistry, state: AcpSubagentStatePatch) {
  return registry.applySubagentUpdate("root", { sessionId: "c1", state });
}

describe("AcpSubagentRegistry", () => {
  it("keeps state instance-owned across two registries with identical session IDs", () => {
    const first = new AcpSubagentRegistry();
    const second = new AcpSubagentRegistry();
    first.setRoot("root", "/repo-a");
    second.setRoot("root", "/repo-b");

    first.applySubagentUpdate("root", {
      sessionId: "child-1",
      title: "First",
      state: { state: "running" },
    });
    second.applySubagentUpdate("root", {
      sessionId: "child-1",
      title: "Second",
      state: { state: "idle", stopReason: "end_turn" },
    });

    expect(first.getChild("child-1")).toMatchObject({
      title: "First",
      status: "running",
      effectiveCwd: "/repo-a",
      isActive: true,
    });
    expect(second.getChild("child-1")).toMatchObject({
      title: "Second",
      status: "completed",
      effectiveCwd: "/repo-b",
      isActive: false,
    });
    expect(first.hasActiveChildren()).toBe(true);
    expect(second.hasActiveChildren()).toBe(false);
  });

  it("enforces the single-check cycle and reparent guard", () => {
    const warnings: string[] = [];
    const registry = new AcpSubagentRegistry({ onWarning: (message) => warnings.push(message) });
    registry.setRoot("root", "/repo");

    expect(registry.applySubagentUpdate("unknown-parent", { sessionId: "x" })).toEqual(NOTHING);

    registry.applySubagentUpdate("root", { sessionId: "c1", title: "Child" });
    const grandchild = registry.applySubagentUpdate("c1", { sessionId: "g1", title: "Grand" });
    expect(grandchild.upserts[0]?.parentSubagentId).toBe("c1");

    expect(registry.applySubagentUpdate("c1", { sessionId: "c1" })).toEqual(NOTHING);
    expect(registry.applySubagentUpdate("c1", { sessionId: "root" })).toEqual(NOTHING);
    expect(registry.applySubagentUpdate("g1", { sessionId: "c1" })).toEqual(NOTHING);
    expect(registry.applySubagentUpdate("root", { sessionId: "g1" })).toEqual(NOTHING);

    expect(registry.getChild("g1")?.parentNativeSessionId).toBe("c1");
    expect(warnings).toHaveLength(5);
  });

  it("applies ACP v1 patch semantics for metadata and null clears", () => {
    const registry = new AcpSubagentRegistry();
    registry.setRoot("root", "/repo");

    registry.applySubagentUpdate("root", {
      sessionId: "c1",
      title: "Scout",
      description: "Find files",
      state: { state: "running" },
    });
    expect(registry.getChild("c1")).toMatchObject({
      title: "Scout",
      description: "Find files",
      status: "running",
      subtitle: null,
    });

    // Omitted fields stay unchanged.
    expect(registry.applySubagentUpdate("root", { sessionId: "c1" })).toEqual(NOTHING);

    // Null clears title/description and leaves state unconfirmed.
    expect(
      registry.applySubagentUpdate("root", {
        sessionId: "c1",
        title: null,
        description: null,
        state: null,
      }),
    ).toEqual({
      upserts: [
        {
          id: "c1",
          parentSubagentId: null,
          title: null,
          description: null,
          status: "completed",
          subtitle: "State unknown",
        },
      ],
      effects: [],
    });
    expect(registry.getChild("c1")?.isActive).toBe(false);
    expect(registry.getChild("c1")?.displayLabel).toBe("c1");
  });

  it("validates cwd and propagates it to inheriting descendants", () => {
    const onWarning = vi.fn();
    const registry = new AcpSubagentRegistry({ onWarning });
    registry.setRoot("root", "/root");

    registry.applySubagentUpdate("root", { sessionId: "c1", cwd: "relative/path" });
    expect(onWarning).toHaveBeenCalledTimes(1);
    expect(registry.getChild("c1")).toMatchObject({ cwd: null, effectiveCwd: "/root" });

    registry.applySubagentUpdate("c1", { sessionId: "g1" });
    registry.applySubagentUpdate("c1", { sessionId: "g2", cwd: "/pinned" });

    expect(
      registry.applySubagentUpdate("root", { sessionId: "c1", cwd: "/c1-dir" }).upserts,
    ).toEqual([
      { id: "c1", parentSubagentId: null, cwd: "/c1-dir" },
      { id: "g1", parentSubagentId: "c1", cwd: "/c1-dir" },
    ]);
    expect(registry.getEffectiveCwd("g2")).toBe("/pinned");

    // Explicit null restores inheritance from the immediate parent.
    registry.applySubagentUpdate("root", { sessionId: "c1", cwd: null });
    expect(registry.getEffectiveCwd("c1")).toBe("/root");
    expect(registry.getEffectiveCwd("g1")).toBe("/root");
    expect(registry.getEffectiveCwd("g2")).toBe("/pinned");
  });

  it("maps every StateUpdate and stopReason variant accurately and idempotently", () => {
    const registry = new AcpSubagentRegistry();
    registry.setRoot("root", "/repo");

    registry.applySubagentUpdate("root", {
      sessionId: "c1",
      state: { state: "requires_action" },
    });
    expect(registry.getChild("c1")).toMatchObject({
      status: "running",
      subtitle: null,
      isActive: true,
    });

    // Unrecognized state preserves current confirmed state.
    expect(applyState(registry, { state: "_paused" })).toEqual(NOTHING);
    expect(registry.getChild("c1")).toMatchObject({
      status: "running",
      subtitle: null,
      isActive: true,
    });

    // unknown stops presenting as running without canceling permissions.
    const unknown = registry.applySubagentUpdate("root", {
      sessionId: "c1",
      state: { state: "unknown" },
    });
    expect(unknown.effects).toEqual([]);
    expect(unknown.upserts[0]).toMatchObject({
      status: "completed",
      subtitle: "State unknown",
    });
    expect(registry.getChild("c1")?.isActive).toBe(false);

    // idle + cancelled cancels ONLY this child's own permissions and open tool calls.
    registry.applySubagentUpdate("root", { sessionId: "c1", state: { state: "running" } });
    const cancelled = registry.applySubagentUpdate("root", {
      sessionId: "c1",
      state: { state: "idle", stopReason: "cancelled" },
    });
    expect(cancelled.effects).toEqual([
      { type: "cancel_own_permissions", sessionId: "c1" },
      { type: "mark_open_tool_calls_canceled", sessionId: "c1" },
    ]);
    expect(cancelled.upserts[0]).toMatchObject({ status: "canceled", subtitle: null });

    // idle + error emits error once (idempotent on duplicate or metadata-only updates).
    const failed = registry.applySubagentUpdate("root", {
      sessionId: "c1",
      state: { state: "idle", stopReason: "error", error: { code: -32000, message: "Boom" } },
    });
    expect(failed.upserts[0]).toMatchObject({ status: "failed", subtitle: null });
    expect(failed.effects).toEqual([{ type: "emit_error", sessionId: "c1", message: "Boom" }]);

    const metaOnly = registry.applySubagentUpdate("root", { sessionId: "c1", title: "Renamed" });
    expect(metaOnly.effects).toEqual([]);
    expect(metaOnly.upserts).toEqual([{ id: "c1", parentSubagentId: null, title: "Renamed" }]);

    const dupError = registry.applySubagentUpdate("root", {
      sessionId: "c1",
      state: { state: "idle", stopReason: "error", error: { code: -32000, message: "Boom" } },
    });
    expect(dupError.effects).toEqual([]);

    // Re-running clears error dedupe so a subsequent failure with the same message emits again.
    registry.applySubagentUpdate("root", { sessionId: "c1", state: { state: "running" } });
    const failedAgain = registry.applySubagentUpdate("root", {
      sessionId: "c1",
      state: { state: "idle", stopReason: "error", error: { message: "Boom" } },
    });
    expect(failedAgain.effects).toEqual([{ type: "emit_error", sessionId: "c1", message: "Boom" }]);

    // Non-normal stop reasons fail with readable messages.
    const failureCases: Array<[string, string]> = [
      ["refusal", "Subagent refused the request"],
      ["max_tokens", "Subagent stopped after reaching max tokens"],
      ["max_turn_requests", "Subagent stopped after reaching max turn requests"],
    ];
    for (const [stopReason, expectedMessage] of failureCases) {
      const result = registry.applySubagentUpdate("root", {
        sessionId: "c1",
        state: { state: "idle", stopReason },
      });
      expect(registry.getChild("c1")?.status).toBe("failed");
      expect(result.effects).toEqual([
        { type: "emit_error", sessionId: "c1", message: expectedMessage },
      ]);
    }

    // end_turn / omitted / null stopReason completes without canceling permissions.
    for (const state of [
      { state: "idle", stopReason: "end_turn" },
      { state: "idle", stopReason: null },
      { state: "idle" },
    ]) {
      const result = registry.applySubagentUpdate("root", { sessionId: "c1", state });
      expect(registry.getChild("c1")).toMatchObject({ status: "completed", subtitle: null });
      expect(result.effects).toEqual([]);
    }
  });

  it("keeps replayed children unconfirmed until a live update reports otherwise", () => {
    const registry = new AcpSubagentRegistry();
    registry.setRoot("root", "/repo");
    registry.beginReplay();

    expect(
      registry.applySubagentUpdate("root", {
        sessionId: "c1",
        title: "Read two files",
        description: "general-purpose",
        state: { state: "running" },
      }).upserts,
    ).toEqual([
      {
        id: "c1",
        parentSubagentId: null,
        title: "Read two files",
        description: "general-purpose",
        cwd: "/repo",
        status: "completed",
        subtitle: "State unknown",
      },
    ]);
    expect(registry.hasActiveChildren()).toBe(false);

    registry.endReplay();

    // A bare live update preserves title and description.
    expect(applyState(registry, { state: "idle", stopReason: "end_turn" }).upserts).toEqual([
      { id: "c1", parentSubagentId: null, status: "completed", subtitle: null },
    ]);
    expect(registry.getChild("c1")).toMatchObject({
      title: "Read two files",
      description: "general-purpose",
    });
  });

  it("settles only active children to Disconnected on disconnect", () => {
    const registry = new AcpSubagentRegistry();
    registry.setRoot("root", "/repo");
    registry.applySubagentUpdate("root", { sessionId: "active", state: { state: "running" } });
    registry.applySubagentUpdate("root", {
      sessionId: "done",
      state: { state: "idle", stopReason: "end_turn" },
    });

    const settled = registry.disconnect();
    expect(settled.map((entry) => entry.upsertPatch)).toEqual([
      {
        id: "active",
        parentSubagentId: null,
        status: "completed",
        subtitle: "Disconnected",
      },
    ]);
    expect(registry.hasActiveChildren()).toBe(false);
    expect(registry.getChild("done")?.subtitle).toBeNull();
  });

  it("links toolCallId only once and only from the immediate parent", () => {
    const registry = new AcpSubagentRegistry();
    registry.setRoot("root", "/repo");
    registry.applySubagentUpdate("root", { sessionId: "c1" });
    registry.applySubagentUpdate("c1", { sessionId: "g1" });

    expect(registry.linkToolCallId("other", "c1", "wrong")).toBeNull();
    expect(registry.linkToolCallId("root", "g1", "wrong-ancestor")).toBeNull();
    expect(registry.linkToolCallId("root", "c1", "spawn-1")).toEqual({
      id: "c1",
      parentSubagentId: null,
      toolCallId: "spawn-1",
    });
    // Later wait/send_message tool call must not clobber spawning call.
    expect(registry.linkToolCallId("root", "c1", "wait-2")).toBeNull();
    expect(registry.getChild("c1")?.toolCallId).toBe("spawn-1");
  });
});

function upsert(
  messageId: string,
  fields: { sender?: string | null; recipient?: string | null; text?: string | null } = {},
) {
  return {
    sessionUpdate: "session_message" as const,
    messageId,
    ...(fields.sender !== undefined ? { senderSessionId: fields.sender } : {}),
    ...(fields.recipient !== undefined ? { recipientSessionId: fields.recipient } : {}),
    ...(fields.text !== undefined
      ? { content: fields.text === null ? null : [{ type: "text", text: fields.text }] }
      : {}),
  };
}

function chunk(messageId: string, text: string) {
  return {
    sessionUpdate: "session_message_chunk" as const,
    messageId,
    content: { type: "text", text },
  };
}

describe("AcpSessionMessageAssembler", () => {
  it("infers direction through assembly rules matching Zed semantics", () => {
    const assembler = new AcpSessionMessageAssembler();
    assembler.apply("root", upsert("d1", { sender: "root", recipient: "child", text: "out" }));
    assembler.apply("child", upsert("d2", { sender: "root", recipient: "child", text: "in" }));
    assembler.apply("root", upsert("d3", { sender: "child", recipient: null, text: "s" }));
    assembler.apply("root", upsert("d4", { sender: null, recipient: "child", text: "r" }));
    assembler.apply("root", upsert("d5", { text: "unknown" }));

    expect(
      assembler
        .flushAll()
        .map((m) => [m.messageId, m.direction])
        .sort(),
    ).toEqual([
      ["d1", "outgoing"],
      ["d2", "incoming"],
      ["d3", "incoming"],
      ["d4", "outgoing"],
      ["d5", "unknown"],
    ]);
  });

  it("assembles a whole message, then adds only what is new to it", () => {
    const assembler = new AcpSessionMessageAssembler();
    const texts = () => assembler.flushSession("child").map((m) => m.text);

    // Chunks concatenate without inventing newlines, and wait for a boundary.
    expect(assembler.apply("child", chunk("m1", "Hel"))).toBe(false);
    assembler.apply("child", chunk("m1", "lo"));
    // A header without content preserves the streamed chunks.
    expect(assembler.apply("child", upsert("m1", { sender: "root", recipient: "child" }))).toBe(
      true,
    );
    expect(assembler.flushMessage("child", "m1")).toEqual([
      expect.objectContaining({ messageId: "m1", text: "Hello", direction: "incoming" }),
    ]);

    // An append-only message takes late chunks at the next boundary, as one row.
    expect(assembler.apply("child", chunk("m1", "!"))).toBe(false);
    assembler.apply("child", chunk("m1", "!"));
    expect(texts()).toEqual(["!!"]);

    // A growing replacement adds its suffix, and direction stays locked.
    assembler.apply(
      "child",
      upsert("m1", { sender: "child", recipient: "root", text: "Hello!! world" }),
    );
    expect(assembler.flushSession("child")).toEqual([
      expect.objectContaining({ text: " world", direction: "incoming" }),
    ]);

    // A rewrite cannot replace the rows already shown, so it is added whole.
    assembler.apply("child", upsert("m1", { text: "Rewritten" }));
    expect(texts()).toEqual(["Rewritten"]);

    // Clearing adds nothing.
    assembler.apply("child", upsert("m1", { text: null }));
    expect(texts()).toEqual([]);
  });

  it("merges the session's own late chunks into its reply at once", () => {
    const assembler = new AcpSessionMessageAssembler();
    assembler.apply("child", upsert("m1", { sender: "child", recipient: "root", text: "Found" }));
    assembler.flushSession("child");

    expect(assembler.apply("child", chunk("m1", " two"))).toBe(true);
    expect(assembler.flushMessage("child", "m1").map((m) => m.text)).toEqual([" two"]);

    assembler.apply("child", upsert("m1", { text: "Found nothing" }));
    expect(assembler.flushMessage("child", "m1").map((m) => m.text)).toEqual(["\n\nFound nothing"]);
  });

  it("replaces or clears content before a message is shown", () => {
    const assembler = new AcpSessionMessageAssembler();
    assembler.apply("root", upsert("m2", { text: "first" }));
    assembler.apply("root", upsert("m2", { text: "second" }));
    assembler.apply("root", upsert("m3", { text: "gone" }));
    assembler.apply("root", upsert("m3", { text: null }));

    expect(assembler.flushSession("root").map((m) => m.text)).toEqual(["second"]);
  });

  it("retains participant-only headers across interleaved message IDs until content arrives", () => {
    const assembler = new AcpSessionMessageAssembler();
    assembler.apply("root", upsert("A", { sender: "child-1", recipient: "root" }));
    assembler.apply("root", upsert("B", { sender: "root", recipient: "child-2" }));
    assembler.apply("root", chunk("A", "Reply from child 1"));
    assembler.apply("root", chunk("B", "Prompt to child 2"));

    expect(assembler.flushSession("root")).toEqual([
      expect.objectContaining({
        messageId: "A",
        senderSessionId: "child-1",
        recipientSessionId: "root",
        direction: "incoming",
        text: "Reply from child 1",
      }),
      expect.objectContaining({
        messageId: "B",
        senderSessionId: "root",
        recipientSessionId: "child-2",
        direction: "outgoing",
        text: "Prompt to child 2",
      }),
    ]);
  });
});

function recordingSessions() {
  const log: unknown[][] = [];
  const sessions = new AcpSubagentSessions({
    sink: {
      upsert: (patch) => log.push(["upsert", patch]),
      row: (child, row) => log.push(["row", child, row]),
      cancelPermissions: (child) => log.push(["cancelPermissions", child]),
      cancelOpenToolCalls: (child) => log.push(["cancelOpenToolCalls", child]),
    },
  });
  sessions.open("root", "/repo");
  const child = (state: string, stopReason?: string) =>
    sessions.receive("root", {
      sessionUpdate: "subagent_update",
      sessionId: "c1",
      title: "Scout",
      state: { state, stopReason },
    });
  const message = (sessionId: string, update: AcpSubagentSessionUpdate) =>
    sessions.receive(sessionId, update);
  const rows = () => log.filter(([kind]) => kind === "row").map(([, id, row]) => [id, row]);
  return { sessions, log, child, message, rows };
}

describe("AcpSubagentSessions", () => {
  it("places messages on the root and child transcripts", () => {
    const { child, message, rows } = recordingSessions();
    child("running");

    // The parent's prompt shows on the child only.
    message("root", upsert("p", { sender: "root", recipient: "c1", text: "Check files" }));
    message("c1", upsert("p", { sender: "root", recipient: "c1", text: "Check files" }));
    message("c1", upsert("a", { sender: "c1", recipient: "root", text: "Found 2" }));
    message("root", upsert("a", { sender: "c1", recipient: "root", text: "Found 2" }));
    message("root", upsert("n", { text: "Note" }));

    expect(rows()).toEqual([
      ["c1", { type: "user_message", messageId: "p", text: "Check files" }],
      ["c1", { type: "assistant_message", messageId: "a", text: "Found 2" }],
      [null, { type: "notification", level: "info", message: "From Scout:\nFound 2" }],
      [null, { type: "notification", level: "info", message: "Note" }],
    ]);
  });

  it("shows a running child's whole message at once and late chunks at a boundary", () => {
    const { sessions, child, message, rows } = recordingSessions();
    child("running");
    message("root", upsert("a", { sender: "c1", recipient: "root", text: "Half" }));
    message("root", chunk("a", "way"));
    expect(rows()).toHaveLength(1);

    sessions.flushSession("root");

    expect(rows()).toEqual([
      [null, { type: "notification", level: "info", message: "From Scout:\nHalf" }],
      [null, { type: "notification", level: "info", message: "From Scout:\nway" }],
    ]);
  });

  it("holds replayed messages until the replay ends", () => {
    const { sessions, message, rows } = recordingSessions();
    sessions.beginReplay();
    message("root", upsert("n", { text: "No" }));
    message("root", upsert("n", { text: "Note" }));
    expect(rows()).toEqual([]);

    sessions.endReplay();

    expect(rows()).toEqual([[null, { type: "notification", level: "info", message: "Note" }]]);
    expect(sessions.isReplaying).toBe(false);
  });

  it("routes a canceled child's effects and a failure to the sink", () => {
    const { child, log, rows } = recordingSessions();
    child("running");
    child("idle", "cancelled");
    child("running");
    child("idle", "refusal");

    expect(log).toContainEqual(["cancelPermissions", "c1"]);
    expect(log).toContainEqual(["cancelOpenToolCalls", "c1"]);
    expect(rows()).toEqual([["c1", { type: "error", message: "Subagent refused the request" }]]);
  });

  it("shows buffered text, then settles active children on disconnect", () => {
    const { sessions, child, message, log } = recordingSessions();
    child("running");
    message("c1", chunk("a", "Partial"));
    log.length = 0;

    sessions.disconnect();

    expect(log.map(([kind]) => kind)).toEqual([
      "row",
      "cancelPermissions",
      "cancelOpenToolCalls",
      "upsert",
    ]);
    expect(sessions.hasActiveChildren()).toBe(false);
  });

  it("links the tool call that names a child", () => {
    const { sessions, child, log } = recordingSessions();
    child("running");
    log.length = 0;

    sessions.linkToolCall("root", "spawn-1", [{ type: "session", sessionId: "c1" }]);

    expect(log).toEqual([["upsert", { id: "c1", parentSubagentId: null, toolCallId: "spawn-1" }]]);
  });
});

describe("session tool-call content helpers", () => {
  it("extracts unique session IDs and collapses only single session without rich output", () => {
    const single = [{ type: "session", sessionId: "c1" }];
    const multi = [
      { type: "session", sessionId: "c1" },
      { type: "session", sessionId: "c2" },
      { type: "session", sessionId: "c1" },
    ];
    const withText = [
      { type: "session", sessionId: "c1" },
      { type: "content", content: { type: "text", text: "summary" } },
    ];
    const withDiff = [
      { type: "session", sessionId: "c1" },
      { type: "diff", path: "a.ts", newText: "x" },
    ];
    const withTerminal = [
      { type: "session", sessionId: "c1" },
      { type: "terminal", terminalId: "t1" },
    ];

    expect(extractSessionContentIds(single)).toEqual(["c1"]);
    expect(extractSessionContentIds(multi)).toEqual(["c1", "c2"]);
    expect(shouldCollapseToSubAgentDetail(["c1"], single)).toBe(true);
    expect(shouldCollapseToSubAgentDetail(["c1", "c2"], multi)).toBe(false);
    expect(shouldCollapseToSubAgentDetail(["c1"], withText)).toBe(false);
    expect(shouldCollapseToSubAgentDetail(["c1"], withDiff)).toBe(false);
    expect(shouldCollapseToSubAgentDetail(["c1"], withTerminal)).toBe(false);
  });
});

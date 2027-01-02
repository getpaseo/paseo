import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AcpSubagentSessions,
  extractSessionContentIds,
  shouldCollapseToSubAgentDetail,
  type AcpSubagentSessionUpdate,
} from "./subagents.js";

type StatePatch = {
  state: string;
  stopReason?: string | null;
  error?: { message?: string };
} | null;

interface ChildUpdate {
  sessionId: string;
  title?: string | null;
  description?: string | null;
  cwd?: string | null;
  state?: StatePatch;
}

/** One coordinator over a sink that records what reaches it, in order. */
function recordingSessions(rootCwd = "/repo") {
  const log: unknown[][] = [];
  const warnings: string[] = [];
  const sessions = new AcpSubagentSessions({
    onWarning: (message) => warnings.push(message),
    sink: {
      upsert: (patch) => log.push(["upsert", patch]),
      row: (child, row) => log.push(["row", child, row]),
      cancelPermissions: (child) => log.push(["cancelPermissions", child]),
      cancelOpenToolCalls: (child) => log.push(["cancelOpenToolCalls", child]),
    },
  });
  sessions.open("root", rootCwd);

  /** Everything the sink received because of `act`. */
  const during = (act: () => void) => {
    const start = log.length;
    act();
    return log.slice(start);
  };
  const announce = (parent: string, update: ChildUpdate) =>
    during(() => sessions.receive(parent, { sessionUpdate: "subagent_update", ...update }));
  const message = (sessionId: string, update: AcpSubagentSessionUpdate) =>
    sessions.receive(sessionId, update);
  const rows = () => log.filter(([kind]) => kind === "row").map(([, id, row]) => [id, row]);
  const newRows = (act: () => void) =>
    during(act)
      .filter(([kind]) => kind === "row")
      .map(([, id, row]) => [id, row]);
  return { sessions, log, warnings, during, announce, message, rows, newRows };
}

function upsertsIn(entries: unknown[][]) {
  return entries.filter(([kind]) => kind === "upsert").map(([, patch]) => patch);
}

describe("AcpSubagentSessions children", () => {
  it("keeps state instance-owned across two coordinators with identical session IDs", () => {
    const first = recordingSessions("/repo-a");
    const second = recordingSessions("/repo-b");

    first.announce("root", { sessionId: "child-1", title: "First", state: { state: "running" } });
    second.announce("root", {
      sessionId: "child-1",
      title: "Second",
      state: { state: "idle", stopReason: "end_turn" },
    });

    expect(first.sessions.getChild("child-1")).toMatchObject({
      title: "First",
      status: "running",
      effectiveCwd: "/repo-a",
      isActive: true,
    });
    expect(second.sessions.getChild("child-1")).toMatchObject({
      title: "Second",
      status: "completed",
      effectiveCwd: "/repo-b",
      isActive: false,
    });
    expect(first.sessions.hasActiveChildren()).toBe(true);
    expect(second.sessions.hasActiveChildren()).toBe(false);
  });

  it("enforces the single-check cycle and reparent guard", () => {
    const { sessions, announce, warnings } = recordingSessions();

    expect(announce("unknown-parent", { sessionId: "x" })).toEqual([]);

    announce("root", { sessionId: "c1", title: "Child" });
    expect(upsertsIn(announce("c1", { sessionId: "g1", title: "Grand" }))).toEqual([
      expect.objectContaining({ id: "g1", parentSubagentId: "c1" }),
    ]);

    expect(announce("c1", { sessionId: "c1" })).toEqual([]);
    expect(announce("c1", { sessionId: "root" })).toEqual([]);
    expect(announce("g1", { sessionId: "c1" })).toEqual([]);
    expect(announce("root", { sessionId: "g1" })).toEqual([]);

    expect(sessions.getChild("g1")?.parentNativeSessionId).toBe("c1");
    expect(warnings).toHaveLength(5);
  });

  it("applies ACP v1 patch semantics for metadata and null clears", () => {
    const { sessions, announce } = recordingSessions();

    announce("root", {
      sessionId: "c1",
      title: "Scout",
      description: "Find files",
      state: { state: "running" },
    });
    expect(sessions.getChild("c1")).toMatchObject({
      title: "Scout",
      description: "Find files",
      status: "running",
      subtitle: null,
    });

    // Omitted fields stay unchanged.
    expect(announce("root", { sessionId: "c1" })).toEqual([]);

    // Null clears title/description and leaves state unconfirmed.
    expect(
      announce("root", { sessionId: "c1", title: null, description: null, state: null }),
    ).toEqual([
      [
        "upsert",
        {
          id: "c1",
          parentSubagentId: null,
          title: null,
          description: null,
          status: "completed",
          subtitle: "State unknown",
        },
      ],
    ]);
    expect(sessions.getChild("c1")?.isActive).toBe(false);
    expect(sessions.getChild("c1")?.displayLabel).toBe("c1");
  });

  it("validates cwd and propagates it to inheriting descendants", () => {
    const { sessions, announce, warnings } = recordingSessions("/root");

    announce("root", { sessionId: "c1", cwd: "relative/path" });
    expect(warnings).toHaveLength(1);
    expect(sessions.getChild("c1")).toMatchObject({ cwd: null, effectiveCwd: "/root" });

    announce("c1", { sessionId: "g1" });
    announce("c1", { sessionId: "g2", cwd: "/pinned" });

    expect(upsertsIn(announce("root", { sessionId: "c1", cwd: "/c1-dir" }))).toEqual([
      { id: "c1", parentSubagentId: null, cwd: "/c1-dir" },
      { id: "g1", parentSubagentId: "c1", cwd: "/c1-dir" },
    ]);
    expect(sessions.getEffectiveCwd("g2")).toBe("/pinned");

    // Explicit null restores inheritance from the immediate parent.
    announce("root", { sessionId: "c1", cwd: null });
    expect(sessions.getEffectiveCwd("c1")).toBe("/root");
    expect(sessions.getEffectiveCwd("g1")).toBe("/root");
    expect(sessions.getEffectiveCwd("g2")).toBe("/pinned");
  });

  it("maps every StateUpdate and stopReason variant accurately and idempotently", () => {
    const { sessions, announce } = recordingSessions();
    const state = (next: StatePatch) => announce("root", { sessionId: "c1", state: next });
    const childUpsert = (fields: Record<string, unknown>) => [
      "upsert",
      expect.objectContaining({ id: "c1", ...fields }),
    ];
    const errorRow = (message: string) => ["row", "c1", { type: "error", message }];

    state({ state: "requires_action" });
    expect(sessions.getChild("c1")).toMatchObject({
      status: "running",
      subtitle: null,
      isActive: true,
    });

    // Unrecognized state preserves current confirmed state.
    expect(state({ state: "_paused" })).toEqual([]);
    expect(sessions.getChild("c1")).toMatchObject({
      status: "running",
      subtitle: null,
      isActive: true,
    });

    // unknown stops presenting as running without canceling permissions.
    expect(state({ state: "unknown" })).toEqual([
      childUpsert({ status: "completed", subtitle: "State unknown" }),
    ]);
    expect(sessions.getChild("c1")?.isActive).toBe(false);

    // idle + cancelled cancels ONLY this child's own permissions and open tool calls.
    state({ state: "running" });
    expect(state({ state: "idle", stopReason: "cancelled" })).toEqual([
      childUpsert({ status: "canceled", subtitle: null }),
      ["cancelPermissions", "c1"],
      ["cancelOpenToolCalls", "c1"],
    ]);

    // idle + error emits error once (idempotent on duplicate or metadata-only updates).
    const boom: StatePatch = { state: "idle", stopReason: "error", error: { message: "Boom" } };
    expect(state(boom)).toEqual([
      childUpsert({ status: "failed", subtitle: null }),
      errorRow("Boom"),
    ]);
    expect(announce("root", { sessionId: "c1", title: "Renamed" })).toEqual([
      ["upsert", { id: "c1", parentSubagentId: null, title: "Renamed" }],
    ]);
    expect(state(boom)).toEqual([]);

    // Re-running clears error dedupe so a subsequent failure with the same message emits again.
    state({ state: "running" });
    expect(state(boom)).toContainEqual(errorRow("Boom"));

    // Non-normal stop reasons fail with readable messages.
    const failureCases: Array<[string, string]> = [
      ["refusal", "Subagent refused the request"],
      ["max_tokens", "Subagent stopped after reaching max tokens"],
      ["max_turn_requests", "Subagent stopped after reaching max turn requests"],
    ];
    for (const [stopReason, expectedMessage] of failureCases) {
      expect(state({ state: "idle", stopReason })).toEqual([errorRow(expectedMessage)]);
      expect(sessions.getChild("c1")?.status).toBe("failed");
    }

    // end_turn / omitted / null stopReason completes without canceling permissions.
    const completions: StatePatch[] = [
      { state: "idle", stopReason: "end_turn" },
      { state: "idle", stopReason: null },
      { state: "idle" },
    ];
    for (const completion of completions) {
      state({ state: "running" });
      expect(state(completion)).toEqual([childUpsert({ status: "completed", subtitle: null })]);
    }
  });

  it("keeps replayed children unconfirmed until a live update reports otherwise", () => {
    const { sessions, announce } = recordingSessions();
    sessions.beginReplay();

    expect(
      upsertsIn(
        announce("root", {
          sessionId: "c1",
          title: "Read two files",
          description: "general-purpose",
          state: { state: "running" },
        }),
      ),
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
    expect(sessions.hasActiveChildren()).toBe(false);

    sessions.endReplay();

    // A bare live update preserves title and description.
    expect(
      upsertsIn(
        announce("root", { sessionId: "c1", state: { state: "idle", stopReason: "end_turn" } }),
      ),
    ).toEqual([{ id: "c1", parentSubagentId: null, status: "completed", subtitle: null }]);
    expect(sessions.getChild("c1")).toMatchObject({
      title: "Read two files",
      description: "general-purpose",
    });
  });

  it("settles only active children to Disconnected, after showing buffered text", () => {
    const { sessions, during, announce, message } = recordingSessions();
    announce("root", { sessionId: "active", state: { state: "running" } });
    announce("root", { sessionId: "done", state: { state: "idle", stopReason: "end_turn" } });
    message("active", chunk("a", "Partial"));

    expect(during(() => sessions.disconnect())).toEqual([
      ["row", "active", { type: "notification", level: "info", message: "Partial" }],
      ["cancelPermissions", "active"],
      ["cancelOpenToolCalls", "active"],
      [
        "upsert",
        { id: "active", parentSubagentId: null, status: "completed", subtitle: "Disconnected" },
      ],
    ]);
    expect(sessions.hasActiveChildren()).toBe(false);
    expect(sessions.getChild("done")?.subtitle).toBeNull();
  });

  it("links a child only once and only from its immediate parent", () => {
    const { sessions, during, announce } = recordingSessions();
    announce("root", { sessionId: "c1" });
    announce("c1", { sessionId: "g1" });
    const link = (owner: string, toolCallId: string, childId: string) =>
      during(() =>
        sessions.linkToolCall(owner, toolCallId, [{ type: "session", sessionId: childId }]),
      );

    expect(link("other", "wrong", "c1")).toEqual([]);
    expect(link("root", "wrong-ancestor", "g1")).toEqual([]);
    expect(link("root", "spawn-1", "c1")).toEqual([
      ["upsert", { id: "c1", parentSubagentId: null, toolCallId: "spawn-1" }],
    ]);
    // Later wait/send_message tool call must not clobber spawning call.
    expect(link("root", "wait-2", "c1")).toEqual([]);
    expect(sessions.getChild("c1")?.toolCallId).toBe("spawn-1");
  });
});

interface UpsertMessageFields {
  sender?: string | null;
  recipient?: string | null;
  text?: string | null;
}

function upsert(messageId: string, fields: UpsertMessageFields = {}) {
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

describe("AcpSubagentSessions messages", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const assistant = (messageId: string, text: string) => ({
    type: "assistant_message",
    messageId,
    text,
  });
  const user = (messageId: string, text: string) => ({ type: "user_message", messageId, text });
  const notice = (message: string) => ({ type: "notification", level: "info", message });

  function sessionsWithScout() {
    const recording = recordingSessions();
    recording.announce("root", { sessionId: "c1", title: "Scout", state: { state: "running" } });
    return recording;
  }

  it("infers direction from the participants, matching Zed semantics", () => {
    const { message, rows } = sessionsWithScout();

    message("root", upsert("d1", { sender: "root", recipient: "other", text: "out" }));
    message("c1", upsert("d2", { sender: "root", recipient: "c1", text: "in" }));
    message("root", upsert("d3", { sender: "c1", recipient: null, text: "s" }));
    message("root", upsert("d4", { sender: null, recipient: "other", text: "r" }));
    message("root", upsert("d5", { text: "unknown" }));

    expect(rows()).toEqual([
      [null, assistant("d1", "out")],
      ["c1", user("d2", "in")],
      [null, notice("From Scout:\ns")],
      [null, assistant("d4", "r")],
      [null, notice("unknown")],
    ]);
  });

  it("places messages on the root and child transcripts", () => {
    const { message, rows } = sessionsWithScout();

    // The parent's prompt shows on the child only.
    message("root", upsert("p", { sender: "root", recipient: "c1", text: "Check files" }));
    message("c1", upsert("p", { sender: "root", recipient: "c1", text: "Check files" }));
    message("c1", upsert("a", { sender: "c1", recipient: "root", text: "Found 2" }));
    message("root", upsert("a", { sender: "c1", recipient: "root", text: "Found 2" }));

    expect(rows()).toEqual([
      ["c1", user("p", "Check files")],
      ["c1", assistant("a", "Found 2")],
      [null, notice("From Scout:\nFound 2")],
    ]);
  });

  it("shows a whole message, then adds only what is new to it", () => {
    const { sessions, message, newRows } = sessionsWithScout();
    const afterReceiving = (update: AcpSubagentSessionUpdate) =>
      newRows(() => message("c1", update));
    const atBoundary = () => newRows(() => sessions.flushSession("c1"));

    // Chunks concatenate without inventing newlines, and wait for a boundary.
    expect(afterReceiving(chunk("m1", "Hel"))).toEqual([]);
    expect(afterReceiving(chunk("m1", "lo"))).toEqual([]);
    // A header without content preserves the streamed chunks.
    expect(afterReceiving(upsert("m1", { sender: "root", recipient: "c1" }))).toEqual([
      ["c1", user("m1", "Hello")],
    ]);

    // An append-only message takes late chunks at the next boundary, as one row.
    expect(afterReceiving(chunk("m1", "!"))).toEqual([]);
    expect(afterReceiving(chunk("m1", "!"))).toEqual([]);
    expect(atBoundary()).toEqual([["c1", user("m1", "!!")]]);

    // A growing replacement adds its suffix, and direction stays locked.
    expect(
      afterReceiving(upsert("m1", { sender: "c1", recipient: "root", text: "Hello!! world" })),
    ).toEqual([["c1", user("m1", " world")]]);

    // A rewrite cannot replace the rows already shown, so it is added whole.
    expect(afterReceiving(upsert("m1", { text: "Rewritten" }))).toEqual([
      ["c1", user("m1", "Rewritten")],
    ]);

    // Clearing adds nothing.
    expect(afterReceiving(upsert("m1", { text: null }))).toEqual([]);
    expect(atBoundary()).toEqual([]);
  });

  it("merges the session's own late chunks into its reply at once", () => {
    const { message, newRows } = sessionsWithScout();
    const afterReceiving = (update: AcpSubagentSessionUpdate) =>
      newRows(() => message("c1", update));
    message("c1", upsert("m1", { sender: "c1", recipient: "root", text: "Found" }));

    expect(afterReceiving(chunk("m1", " two"))).toEqual([["c1", assistant("m1", " two")]]);
    expect(afterReceiving(upsert("m1", { text: "Found nothing" }))).toEqual([
      ["c1", assistant("m1", "\n\nFound nothing")],
    ]);
  });

  it("shows a running child's whole message at once and late chunks at a boundary", () => {
    const { sessions, message, rows } = sessionsWithScout();
    message("root", upsert("a", { sender: "c1", recipient: "root", text: "Half" }));
    message("root", chunk("a", "way"));
    expect(rows()).toHaveLength(1);

    sessions.flushSession("root");

    expect(rows()).toEqual([
      [null, notice("From Scout:\nHalf")],
      [null, notice("From Scout:\nway")],
    ]);
  });

  it("holds replayed messages until the replay ends, keeping their last content", () => {
    const { sessions, message, rows } = sessionsWithScout();
    sessions.beginReplay();
    message("root", upsert("n", { text: "No" }));
    message("root", upsert("n", { text: "Note" }));
    message("root", upsert("gone", { text: "gone" }));
    message("root", upsert("gone", { text: null }));
    expect(rows()).toEqual([]);

    sessions.endReplay();

    expect(rows()).toEqual([[null, notice("Note")]]);
    expect(sessions.isReplaying).toBe(false);
  });

  it("shows a chunk stream that goes quiet when no boundary follows it", () => {
    vi.useFakeTimers();
    const { message, rows } = sessionsWithScout();
    message("root", upsert("a", { sender: "c1", recipient: "root" }));

    // Each chunk restarts the quiet period, so a steady stream stays one row.
    message("root", chunk("a", "Do"));
    vi.advanceTimersByTime(1_500);
    message("root", chunk("a", "ne"));
    vi.advanceTimersByTime(1_500);
    expect(rows()).toEqual([]);
    vi.advanceTimersByTime(500);

    expect(rows()).toEqual([[null, notice("From Scout:\nDone")]]);
  });

  it("keeps a reply's sender however many other messages arrive while it streams", () => {
    const { sessions, message, rows } = sessionsWithScout();
    message("root", upsert("a", { sender: "c1", recipient: "root", text: "Half" }));
    for (let index = 0; index < 1_000; index += 1) {
      message("root", upsert(`other-${index}`, { text: "Note" }));
    }

    message("root", chunk("a", "way"));
    sessions.flushSession("root");

    expect(rows().at(-1)).toEqual([null, notice("From Scout:\nway")]);
  });

  it("retains participant-only headers across interleaved message IDs until content arrives", () => {
    const { sessions, message, rows } = recordingSessions();
    message("root", upsert("A", { sender: "child-1", recipient: "root" }));
    message("root", upsert("B", { sender: "root", recipient: "child-2" }));
    message("root", chunk("A", "Reply from child 1"));
    message("root", chunk("B", "Prompt to child 2"));

    sessions.flushSession("root");

    expect(rows()).toEqual([
      [null, notice("From child-1:\nReply from child 1")],
      [null, assistant("B", "Prompt to child 2")],
    ]);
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

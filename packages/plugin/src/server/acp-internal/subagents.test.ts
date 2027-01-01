import { describe, expect, it } from "vitest";
import {
  AcpSessionMessageAssembler,
  AcpSubagentRegistry,
  buildSubAgentToolCallDetail,
  extractSessionReference,
} from "./subagents.js";

describe("AcpSubagentRegistry", () => {
  it("announces children, supports arbitrary nesting, and enforces tree invariants", () => {
    const registry = new AcpSubagentRegistry();
    registry.reset("root-1", "/repo");

    expect(registry.isKnownSession("root-1")).toBe(true);
    expect(registry.isChildSession("root-1")).toBe(false);
    expect(registry.isKnownSession("unknown")).toBe(false);

    // Announcement without state starts non-running ("completed").
    const childResult = registry.applySubagentUpdate("root-1", {
      sessionId: "child-1",
      title: "Test investigator",
      description: "Checks failing tests",
      capabilities: { cancel: {} },
    });
    expect(childResult).not.toBeNull();
    expect(childResult?.isNew).toBe(true);
    expect(childResult?.record).toMatchObject({
      id: "child-1",
      parentSessionId: "root-1",
      parentSubagentId: null,
      title: "Test investigator",
      description: "Checks failing tests",
      status: "completed",
      ownCwd: null,
      effectiveCwd: "/repo",
      canCancel: true,
      toolCallId: null,
    });

    // Nested grandchild inherits parentSubagentId and effectiveCwd.
    const grandResult = registry.applySubagentUpdate("child-1", {
      sessionId: "grand-1",
      title: "Log reader",
      state: { state: "running" },
      cwd: "/repo/.worktrees/grand",
    });
    expect(grandResult?.isNew).toBe(true);
    expect(grandResult?.record).toMatchObject({
      id: "grand-1",
      parentSessionId: "child-1",
      parentSubagentId: "child-1",
      status: "running",
      ownCwd: "/repo/.worktrees/grand",
      effectiveCwd: "/repo/.worktrees/grand",
      canCancel: false,
    });

    // Invariants: reject unknown outer, self-parenting, root adoption, and reparenting.
    expect(registry.applySubagentUpdate("nope", { sessionId: "x" })).toBeNull();
    expect(registry.applySubagentUpdate("child-1", { sessionId: "child-1" })).toBeNull();
    expect(registry.applySubagentUpdate("child-1", { sessionId: "root-1" })).toBeNull();
    expect(registry.applySubagentUpdate("root-1", { sessionId: "grand-1" })).toBeNull();
    expect(registry.applySubagentUpdate("grand-1", { sessionId: "child-1" })).toBeNull();
    expect(registry.get("grand-1")?.parentSessionId).toBe("child-1");
  });

  it("applies ACP v1 patch semantics for omitted vs null vs concrete fields", () => {
    const registry = new AcpSubagentRegistry();
    registry.reset("root-1", "/repo");

    registry.applySubagentUpdate("root-1", {
      sessionId: "child-1",
      title: "Worker",
      description: "Initial role",
      cwd: "/repo/wt-1",
      capabilities: { cancel: {} },
      state: { state: "running" },
    });
    registry.applySubagentUpdate("child-1", {
      sessionId: "grand-1",
      title: "Nested",
    });
    expect(registry.effectiveCwd("grand-1")).toBe("/repo/wt-1");

    // Omitted fields remain unchanged.
    const unchanged = registry.applySubagentUpdate("root-1", { sessionId: "child-1" });
    expect(unchanged?.isNew).toBe(false);
    expect(unchanged?.metadataChanged).toBe(false);
    expect(unchanged?.statusChanged).toBe(false);
    expect(unchanged?.record).toMatchObject({
      title: "Worker",
      description: "Initial role",
      ownCwd: "/repo/wt-1",
      effectiveCwd: "/repo/wt-1",
      canCancel: true,
      status: "running",
    });

    // null clears title, description, cwd (inheriting parent again), capabilities, and state (no longer confirmed running).
    const cleared = registry.applySubagentUpdate("root-1", {
      sessionId: "child-1",
      title: null,
      description: null,
      cwd: null,
      capabilities: null,
      state: null,
    });
    expect(cleared?.metadataChanged).toBe(true);
    expect(cleared?.statusChanged).toBe(true);
    expect(cleared?.record).toMatchObject({
      title: null,
      description: null,
      ownCwd: null,
      effectiveCwd: "/repo",
      canCancel: false,
      status: "completed",
    });
    // Descendant inherits the parent's updated effective cwd immediately.
    expect(registry.effectiveCwd("grand-1")).toBe("/repo");
  });

  it("maps work states for live updates and session/load replay", () => {
    const registry = new AcpSubagentRegistry();
    registry.reset("root-1", "/repo");

    // Live transitions: running -> requires_action -> unknown -> running -> idle(error) -> running -> idle(cancelled).
    let result = registry.applySubagentUpdate("root-1", {
      sessionId: "c1",
      state: { state: "running" },
    });
    expect(result?.record.status).toBe("running");

    result = registry.applySubagentUpdate("root-1", {
      sessionId: "c1",
      state: { state: "running" },
      title: "Still running",
    });
    expect(result?.record.status).toBe("running");
    expect(result?.statusChanged).toBe(false);
    expect(result?.resetFallbackMessageIds).toBe(false);

    result = registry.applySubagentUpdate("root-1", {
      sessionId: "c1",
      state: { state: "requires_action" },
    });
    expect(result?.record.status).toBe("running");
    expect(result?.statusChanged).toBe(false);

    result = registry.applySubagentUpdate("root-1", {
      sessionId: "c1",
      state: { state: "unknown" },
    });
    expect(result?.record.status).toBe("completed");
    expect(result?.statusChanged).toBe(true);

    // Custom unrecognized state does not change status.
    result = registry.applySubagentUpdate("root-1", {
      sessionId: "c1",
      state: { state: "_vendor_queued" },
    });
    expect(result?.record.status).toBe("completed");
    expect(result?.statusChanged).toBe(false);

    registry.applySubagentUpdate("root-1", {
      sessionId: "c1",
      state: { state: "running" },
    });
    result = registry.applySubagentUpdate("root-1", {
      sessionId: "c1",
      state: {
        state: "idle",
        stopReason: "error",
        error: { code: -32000, message: "Authentication required" },
      },
    });
    expect(result?.record.status).toBe("failed");
    expect(result?.errorMessage).toBe("Authentication required");
    expect(result?.cancelledNow).toBe(false);

    // Reuse same child then cancel it.
    registry.applySubagentUpdate("root-1", {
      sessionId: "c1",
      state: { state: "running" },
    });
    result = registry.applySubagentUpdate("root-1", {
      sessionId: "c1",
      state: { state: "idle", stopReason: "cancelled" },
    });
    expect(result?.record.status).toBe("canceled");
    expect(result?.cancelledNow).toBe(true);
    expect(result?.cancelPermissions).toBe(true);
    expect(result?.terminalizeTools).toBe("canceled");
    expect(result?.resetFallbackMessageIds).toBe(true);
  });

  it("maps historical work states during session/load replay without activating children", () => {
    const registry = new AcpSubagentRegistry();
    registry.reset("root-1", "/repo");

    // Replay: historical running and capabilities MUST NOT become active/permitted,
    // and consecutive state updates still mark turn boundaries even though status stays completed.
    const replayedRunning = registry.applySubagentUpdate(
      "root-1",
      {
        sessionId: "c-replay-running",
        capabilities: { cancel: {} },
        state: { state: "running" },
      },
      { isReplay: true },
    );
    expect(replayedRunning?.record.status).toBe("completed");
    expect(replayedRunning?.record.canCancel).toBe(false);
    expect(replayedRunning?.cancelPermissions).toBe(false);
    expect(replayedRunning?.terminalizeTools).toBeNull();

    const replayedIdle = registry.applySubagentUpdate(
      "root-1",
      {
        sessionId: "c-replay-running",
        state: { state: "idle", stopReason: "end_turn" },
      },
      { isReplay: true },
    );
    expect(replayedIdle?.record.status).toBe("completed");
    expect(replayedIdle?.statusChanged).toBe(false);
    expect(replayedIdle?.resetFallbackMessageIds).toBe(true);

    const replayedSecondRun = registry.applySubagentUpdate(
      "root-1",
      {
        sessionId: "c-replay-running",
        state: { state: "running" },
      },
      { isReplay: true },
    );
    expect(replayedSecondRun?.record.status).toBe("completed");
    expect(replayedSecondRun?.resetFallbackMessageIds).toBe(true);

    // Replay: historical terminal error/cancelled outcomes are preserved without live tool termination.
    const replayedFailed = registry.applySubagentUpdate(
      "root-1",
      {
        sessionId: "c-replay-failed",
        state: {
          state: "idle",
          stopReason: "error",
          error: { code: -32001, message: "Timed out" },
        },
      },
      { isReplay: true },
    );
    expect(replayedFailed?.record.status).toBe("failed");
    expect(replayedFailed?.errorMessage).toBe("Timed out");
    expect(replayedFailed?.terminalizeTools).toBeNull();
  });

  it("links spawning toolCallId and extracts session references into sub_agent details", () => {
    const registry = new AcpSubagentRegistry();
    registry.reset("root-1", "/repo");

    registry.applySubagentUpdate("root-1", {
      sessionId: "child-1",
      title: "Code reviewer",
      description: "Reviews diff for regressions",
    });

    const refId = extractSessionReference([
      { type: "content", content: { type: "text", text: "Spawning" } },
      { type: "session", sessionId: "child-1" },
    ]);
    expect(refId).toBe("child-1");

    const linked = registry.linkToolCall("root-1", "child-1", "call-9");
    expect(linked?.toolCallId).toBe("call-9");
    // Second tool call referencing the same child keeps the original spawning toolCallId.
    expect(registry.linkToolCall("root-1", "child-1", "call-10")).toBeNull();
    expect(registry.get("child-1")?.toolCallId).toBe("call-9");

    expect(
      buildSubAgentToolCallDetail({
        childSessionId: "child-1",
        toolTitle: "Delegate task",
        child: registry.get("child-1"),
      }),
    ).toEqual({
      type: "sub_agent",
      subAgentType: "Code reviewer",
      description: "Reviews diff for regressions",
      childSessionId: "child-1",
      log: "",
    });
  });

  it("assembles ordered session_message and session_message_chunk operations by direction and messageId", () => {
    const assembler = new AcpSessionMessageAssembler();

    // Incoming message from parent -> user_message.
    expect(
      assembler.reduceMessage("child-1", {
        messageId: "m-in-1",
        senderSessionId: "root-1",
        recipientSessionId: "child-1",
        content: [{ type: "text", text: "Investigate flaky test" }],
      }),
    ).toEqual([
      {
        type: "append",
        source: "session_message",
        role: "user_message",
        messageId: "m-in-1",
        effectiveMessageId: "m-in-1",
        text: "Investigate flaky test",
        delta: "Investigate flaky test",
      },
    ]);

    // Pre-established incoming and outgoing headers: incoming chunk buffers until outgoing chunk
    // arrives, which flushes the incoming prompt BEFORE emitting the outgoing reply.
    expect(
      assembler.reduceMessage("child-1", {
        messageId: "m-in-2",
        senderSessionId: "root-1",
        recipientSessionId: "child-1",
      }),
    ).toEqual([]);
    expect(
      assembler.reduceMessage("child-1", {
        messageId: "m-out-stream",
        senderSessionId: "child-1",
        recipientSessionId: "root-1",
      }),
    ).toEqual([]);
    expect(
      assembler.reduceChunk("child-1", {
        messageId: "m-in-2",
        content: { type: "text", text: "Part 1 " },
      }),
    ).toEqual([]);
    expect(
      assembler.reduceChunk("child-1", {
        messageId: "m-in-2",
        content: { type: "text", text: "Part 2" },
      }),
    ).toEqual([]);
    expect(
      assembler.reduceChunk("child-1", {
        messageId: "m-out-stream",
        content: { type: "text", text: "On it" },
      }),
    ).toEqual([
      {
        type: "append",
        source: "session_message",
        role: "user_message",
        messageId: "m-in-2",
        effectiveMessageId: "m-in-2",
        text: "Part 1 Part 2",
        delta: "Part 1 Part 2",
      },
      {
        type: "append",
        source: "session_message",
        role: "assistant_message",
        messageId: "m-out-stream",
        effectiveMessageId: "m-out-stream",
        text: "On it",
        delta: "On it",
      },
    ]);

    // Outgoing message from child back to parent -> assistant_message.
    expect(
      assembler.reduceMessage("child-1", {
        messageId: "m-out-1",
        senderSessionId: "child-1",
        recipientSessionId: "root-1",
        content: [{ type: "text", text: "Found race condition" }],
      }),
    ).toEqual([
      {
        type: "append",
        source: "session_message",
        role: "assistant_message",
        messageId: "m-out-1",
        effectiveMessageId: "m-out-1",
        text: "Found race condition",
        delta: "Found race condition",
      },
    ]);

    // Metadata-only patch or repeated identical snapshot emits nothing.
    expect(
      assembler.reduceMessage("child-1", {
        messageId: "m-out-1",
        recipientMessageId: "parent-msg-1",
      }),
    ).toEqual([]);
    expect(
      assembler.reduceMessage("child-1", {
        messageId: "m-out-1",
        content: [{ type: "text", text: "Found race condition" }],
      }),
    ).toEqual([]);

    // Non-prefix replacement bumps effectiveMessageId with a required previousEffectiveMessageId.
    expect(
      assembler.reduceMessage("child-1", {
        messageId: "m-out-1",
        content: [{ type: "text", text: "Final fix verified" }],
      }),
    ).toEqual([
      {
        type: "replace",
        source: "session_message",
        role: "assistant_message",
        messageId: "m-out-1",
        effectiveMessageId: "m-out-1#1",
        previousEffectiveMessageId: "m-out-1",
        text: "Final fix verified",
        delta: "Final fix verified",
      },
    ]);

    // Clearing emitted content reports an explicit clear op and advances the revision.
    expect(
      assembler.reduceMessage("child-1", {
        messageId: "m-out-1",
        content: [],
      }),
    ).toEqual([
      {
        type: "clear",
        source: "session_message",
        role: "assistant_message",
        messageId: "m-out-1",
        effectiveMessageId: "m-out-1#2",
        previousEffectiveMessageId: "m-out-1#1",
      },
    ]);

    // Subsequent text after a clear starts cleanly on the bumped revision ID.
    expect(
      assembler.reduceMessage("child-1", {
        messageId: "m-out-1",
        content: [{ type: "text", text: "After clear" }],
      }),
    ).toEqual([
      {
        type: "append",
        source: "session_message",
        role: "assistant_message",
        messageId: "m-out-1",
        effectiveMessageId: "m-out-1#2",
        text: "After clear",
        delta: "After clear",
      },
    ]);

    // Buffered incoming chunk followed by identical final snapshot emits once; buffered clear drops silently.
    expect(
      assembler.reduceChunk("child-1", {
        messageId: "m-in-3",
        content: { type: "text", text: "Check " },
      }),
    ).toEqual([]);
    expect(
      assembler.reduceMessage("child-1", {
        messageId: "m-in-3",
        content: [{ type: "text", text: "Check tests" }],
      }),
    ).toEqual([
      {
        type: "append",
        source: "session_message",
        role: "user_message",
        messageId: "m-in-3",
        effectiveMessageId: "m-in-3",
        text: "Check tests",
        delta: "Check tests",
      },
    ]);
    expect(
      assembler.reduceChunk("child-1", {
        messageId: "m-in-4",
        content: { type: "text", text: "Drop me" },
      }),
    ).toEqual([]);
    expect(
      assembler.reduceMessage("child-1", {
        messageId: "m-in-4",
        content: [],
      }),
    ).toEqual([]);

    // Legacy user_message_chunk buffering shares the same ordered queue and flushes cleanly.
    expect(
      assembler.reduceUserMessageChunk("child-1", {
        text: "Legacy ",
        messageId: "u-1",
        effectiveId: "u-1",
      }),
    ).toEqual([]);
    expect(
      assembler.reduceUserMessageChunk("child-1", {
        text: "prompt",
        messageId: "u-1",
        effectiveId: "u-1",
      }),
    ).toEqual([]);
    expect(assembler.flush("child-1")).toEqual([
      {
        type: "append",
        source: "user_message_chunk",
        role: "user_message",
        messageId: "u-1",
        effectiveMessageId: "u-1",
        text: "Legacy prompt",
        delta: "Legacy prompt",
      },
    ]);
    expect(assembler.flush("child-1")).toEqual([]);

    // Emitted incoming Draft -> pending chunk -> replacing Final snapshot MUST emit replace
    // so replay prunes the earlier Draft row instead of appending Final after it.
    expect(
      assembler.reduceMessage("child-1", {
        messageId: "m-in-repl",
        senderSessionId: "root-1",
        recipientSessionId: "child-1",
        content: [{ type: "text", text: "Draft" }],
      }),
    ).toEqual([
      {
        type: "append",
        source: "session_message",
        role: "user_message",
        messageId: "m-in-repl",
        effectiveMessageId: "m-in-repl",
        text: "Draft",
        delta: "Draft",
      },
    ]);
    expect(
      assembler.reduceChunk("child-1", {
        messageId: "m-in-repl",
        content: { type: "text", text: " extra" },
      }),
    ).toEqual([]);
    expect(
      assembler.reduceMessage("child-1", {
        messageId: "m-in-repl",
        content: [{ type: "text", text: "Final" }],
      }),
    ).toEqual([
      {
        type: "replace",
        source: "session_message",
        role: "user_message",
        messageId: "m-in-repl",
        effectiveMessageId: "m-in-repl#1",
        previousEffectiveMessageId: "m-in-repl",
        text: "Final",
        delta: "Final",
      },
    ]);

    // Correcting senderSessionId after an initial snapshot without sender metadata MUST emit a
    // full replace as assistant_message (both when text grows and when text stays identical).
    expect(
      assembler.reduceMessage("child-1", {
        messageId: "m-role-grow",
        content: [{ type: "text", text: "Draft" }],
      }),
    ).toEqual([
      {
        type: "append",
        source: "session_message",
        role: "user_message",
        messageId: "m-role-grow",
        effectiveMessageId: "m-role-grow",
        text: "Draft",
        delta: "Draft",
      },
    ]);
    expect(
      assembler.reduceChunk("child-1", {
        messageId: "m-role-grow",
        content: { type: "text", text: " more" },
      }),
    ).toEqual([]);
    expect(
      assembler.reduceMessage("child-1", {
        messageId: "m-role-grow",
        senderSessionId: "child-1",
        recipientSessionId: "root-1",
        content: [{ type: "text", text: "Draft final" }],
      }),
    ).toEqual([
      {
        type: "replace",
        source: "session_message",
        role: "assistant_message",
        messageId: "m-role-grow",
        effectiveMessageId: "m-role-grow#1",
        previousEffectiveMessageId: "m-role-grow",
        text: "Draft final",
        delta: "Draft final",
      },
    ]);

    expect(
      assembler.reduceMessage("child-1", {
        messageId: "m-role-same",
        content: [{ type: "text", text: "Draft" }],
      }),
    ).toEqual([
      {
        type: "append",
        source: "session_message",
        role: "user_message",
        messageId: "m-role-same",
        effectiveMessageId: "m-role-same",
        text: "Draft",
        delta: "Draft",
      },
    ]);
    expect(
      assembler.reduceMessage("child-1", {
        messageId: "m-role-same",
        senderSessionId: "child-1",
        recipientSessionId: "root-1",
        content: [{ type: "text", text: "Draft" }],
      }),
    ).toEqual([
      {
        type: "replace",
        source: "session_message",
        role: "assistant_message",
        messageId: "m-role-same",
        effectiveMessageId: "m-role-same#1",
        previousEffectiveMessageId: "m-role-same",
        text: "Draft",
        delta: "Draft",
      },
    ]);
  });
});

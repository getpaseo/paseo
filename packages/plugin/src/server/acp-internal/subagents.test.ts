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

    // Replay: historical running and capabilities MUST NOT become active/permitted.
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

    // Replay: historical terminal error/cancelled outcomes are preserved.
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

  it("assembles session_message and session_message_chunk by direction and messageId", () => {
    const assembler = new AcpSessionMessageAssembler();

    // Incoming message from parent -> user_message.
    const incoming = assembler.applyMessage("child-1", {
      messageId: "m-in-1",
      senderSessionId: "root-1",
      recipientSessionId: "child-1",
      content: [{ type: "text", text: "Investigate flaky test" }],
    });
    expect(incoming).toEqual({
      kind: "append",
      role: "user_message",
      messageId: "m-in-1",
      effectiveMessageId: "m-in-1",
      previousEffectiveMessageId: null,
      text: "Investigate flaky test",
      delta: "Investigate flaky test",
      textChanged: true,
      isChunk: false,
    });

    // Streamed incoming chunks via metadata header + chunks.
    expect(
      assembler.applyMessage("child-1", {
        messageId: "m-in-2",
        senderSessionId: "root-1",
        recipientSessionId: "child-1",
      }),
    ).toBeNull();
    expect(
      assembler.applyChunk("child-1", {
        messageId: "m-in-2",
        content: { type: "text", text: "Part 1 " },
      }),
    ).toEqual({
      kind: "append",
      role: "user_message",
      messageId: "m-in-2",
      effectiveMessageId: "m-in-2",
      previousEffectiveMessageId: null,
      text: "Part 1 ",
      delta: "Part 1 ",
      textChanged: true,
      isChunk: true,
    });
    expect(
      assembler.applyChunk("child-1", {
        messageId: "m-in-2",
        content: { type: "text", text: "Part 2" },
      }),
    ).toEqual({
      kind: "append",
      role: "user_message",
      messageId: "m-in-2",
      effectiveMessageId: "m-in-2",
      previousEffectiveMessageId: null,
      text: "Part 1 Part 2",
      delta: "Part 2",
      textChanged: true,
      isChunk: true,
    });

    // Outgoing message from child back to parent -> assistant_message.
    const outgoing = assembler.applyMessage("child-1", {
      messageId: "m-out-1",
      senderSessionId: "child-1",
      recipientSessionId: "root-1",
      content: [{ type: "text", text: "Found race condition" }],
    });
    expect(outgoing).toEqual({
      kind: "append",
      role: "assistant_message",
      messageId: "m-out-1",
      effectiveMessageId: "m-out-1",
      previousEffectiveMessageId: null,
      text: "Found race condition",
      delta: "Found race condition",
      textChanged: true,
      isChunk: false,
    });

    // Metadata-only patch or repeated identical snapshot reports zero new delta.
    expect(
      assembler.applyMessage("child-1", {
        messageId: "m-out-1",
        recipientMessageId: "parent-msg-1",
      }),
    ).toEqual({
      kind: "unchanged",
      role: "assistant_message",
      messageId: "m-out-1",
      effectiveMessageId: "m-out-1",
      previousEffectiveMessageId: null,
      text: "Found race condition",
      delta: "",
      textChanged: false,
      isChunk: false,
    });
    expect(
      assembler.applyMessage("child-1", {
        messageId: "m-out-1",
        content: [{ type: "text", text: "Found race condition" }],
      }),
    ).toEqual({
      kind: "unchanged",
      role: "assistant_message",
      messageId: "m-out-1",
      effectiveMessageId: "m-out-1",
      previousEffectiveMessageId: null,
      text: "Found race condition",
      delta: "",
      textChanged: false,
      isChunk: false,
    });

    // Non-prefix replacement bumps effectiveMessageId so timelines do not merge Draft + Final.
    expect(
      assembler.applyMessage("child-1", {
        messageId: "m-out-1",
        content: [{ type: "text", text: "Final fix verified" }],
      }),
    ).toEqual({
      kind: "replace",
      role: "assistant_message",
      messageId: "m-out-1",
      effectiveMessageId: "m-out-1#1",
      previousEffectiveMessageId: "m-out-1",
      text: "Final fix verified",
      delta: "Final fix verified",
      textChanged: true,
      isChunk: false,
    });

    // Clearing content reports an explicit clear event and advances the revision.
    expect(
      assembler.applyMessage("child-1", {
        messageId: "m-out-1",
        content: [],
      }),
    ).toEqual({
      kind: "clear",
      role: "assistant_message",
      messageId: "m-out-1",
      effectiveMessageId: "m-out-1#2",
      previousEffectiveMessageId: "m-out-1#1",
      text: "",
      delta: "",
      textChanged: true,
      isChunk: false,
    });

    // Subsequent text after a clear starts cleanly on the bumped revision ID.
    expect(
      assembler.applyMessage("child-1", {
        messageId: "m-out-1",
        content: [{ type: "text", text: "After clear" }],
      }),
    ).toEqual({
      kind: "append",
      role: "assistant_message",
      messageId: "m-out-1",
      effectiveMessageId: "m-out-1#2",
      previousEffectiveMessageId: null,
      text: "After clear",
      delta: "After clear",
      textChanged: true,
      isChunk: false,
    });
  });
});

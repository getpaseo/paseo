import { describe, expect, it, vi } from "vitest";
import {
  AcpSessionMessageAssembler,
  AcpSubagentRegistry,
  extractSessionContentIds,
  mapSessionMessageToRenderIntent,
  shouldCollapseToSubAgentDetail,
  type AcpSubagentUpdateResult,
} from "./subagents.js";

function expectOpened(
  result: AcpSubagentUpdateResult,
): Extract<AcpSubagentUpdateResult, { kind: "opened" }> {
  expect(result.kind).toBe("opened");
  return result as Extract<AcpSubagentUpdateResult, { kind: "opened" }>;
}

function expectUpdated(
  result: AcpSubagentUpdateResult,
): Extract<AcpSubagentUpdateResult, { kind: "updated" }> {
  expect(result.kind).toBe("updated");
  return result as Extract<AcpSubagentUpdateResult, { kind: "updated" }>;
}

describe("AcpSubagentRegistry", () => {
  it("keeps state instance-owned across two registries with identical session IDs", () => {
    const first = new AcpSubagentRegistry();
    const second = new AcpSubagentRegistry();
    first.setRootSessionId("root", "/repo-a");
    second.setRootSessionId("root", "/repo-b");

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
    registry.setRootSessionId("root", "/repo");

    expect(registry.applySubagentUpdate("unknown-parent", { sessionId: "x" })).toEqual({
      kind: "ignored",
      reason: "unknown_parent",
    });

    expectOpened(registry.applySubagentUpdate("root", { sessionId: "c1", title: "Child" }));

    const grandchild = expectOpened(
      registry.applySubagentUpdate("c1", { sessionId: "g1", title: "Grand" }),
    );
    expect(grandchild.upsertPatch.parentSubagentId).toBe("c1");

    expect(registry.applySubagentUpdate("c1", { sessionId: "c1" })).toEqual({
      kind: "ignored",
      reason: "cycle_or_reparent",
    });
    expect(registry.applySubagentUpdate("c1", { sessionId: "root" })).toEqual({
      kind: "ignored",
      reason: "cycle_or_reparent",
    });
    expect(registry.applySubagentUpdate("g1", { sessionId: "c1" })).toEqual({
      kind: "ignored",
      reason: "cycle_or_reparent",
    });
    expect(registry.applySubagentUpdate("root", { sessionId: "g1" })).toEqual({
      kind: "ignored",
      reason: "cycle_or_reparent",
    });

    expect(registry.getChild("g1")?.parentNativeSessionId).toBe("c1");
    expect(warnings.length).toBeGreaterThanOrEqual(5);
  });

  it("applies ACP v1 patch semantics for metadata, capabilities, and null clears", () => {
    const registry = new AcpSubagentRegistry();
    registry.setRootSessionId("root", "/repo");

    expectOpened(
      registry.applySubagentUpdate("root", {
        sessionId: "c1",
        title: "Scout",
        description: "Find files",
        capabilities: { cancel: {} },
        state: { state: "running" },
      }),
    );
    expect(registry.getChild("c1")).toMatchObject({
      title: "Scout",
      description: "Find files",
      capabilities: { cancel: true },
      status: "running",
      subtitle: null,
    });

    // Omitted fields stay unchanged.
    expect(registry.applySubagentUpdate("root", { sessionId: "c1" })).toMatchObject({
      kind: "updated",
      metadataChanged: false,
      stateChanged: false,
      capabilitiesChanged: false,
      upsertPatch: null,
    });

    // Capabilities replaced wholesale; empty object or null disables cancel.
    expect(
      registry.applySubagentUpdate("root", {
        sessionId: "c1",
        capabilities: {},
      }),
    ).toMatchObject({ kind: "updated", capabilitiesChanged: true });
    expect(registry.getChild("c1")?.capabilities).toEqual({ cancel: false });

    registry.applySubagentUpdate("root", { sessionId: "c1", capabilities: { cancel: {} } });
    registry.applySubagentUpdate("root", { sessionId: "c1", capabilities: null });
    expect(registry.getChild("c1")?.capabilities).toEqual({ cancel: false });

    // Null clears title/description and leaves state unconfirmed.
    const cleared = expectUpdated(
      registry.applySubagentUpdate("root", {
        sessionId: "c1",
        title: null,
        description: null,
        state: null,
      }),
    );
    expect(cleared.upsertPatch).toEqual({
      id: "c1",
      parentSubagentId: null,
      title: null,
      description: null,
      status: "completed",
      subtitle: "State unknown",
    });
    expect(cleared.effects).toEqual([]);
    expect(registry.getChild("c1")?.isActive).toBe(false);
    expect(registry.getChild("c1")?.displayLabel).toBe("c1");
  });

  it("validates absolute paths and propagates inherited cwd and additionalDirectories independently", () => {
    const onWarning = vi.fn();
    const registry = new AcpSubagentRegistry({ onWarning });
    registry.setRootSessionId("root", "/root", ["/root/shared"]);

    registry.applySubagentUpdate("root", {
      sessionId: "c1",
      cwd: "relative/path",
      additionalDirectories: ["relative/dir"],
    });
    expect(onWarning).toHaveBeenCalledTimes(2);
    expect(registry.getChild("c1")).toMatchObject({
      cwd: null,
      effectiveCwd: "/root",
      additionalDirectories: null,
      effectiveAdditionalDirectories: ["/root/shared"],
    });

    registry.applySubagentUpdate("c1", { sessionId: "g1" });
    registry.applySubagentUpdate("c1", { sessionId: "g2", cwd: "/pinned" });

    // Updating parent cwd propagates only to inheriting descendants.
    const patched = expectUpdated(
      registry.applySubagentUpdate("root", {
        sessionId: "c1",
        cwd: "/c1-dir",
      }),
    );
    expect(patched.descendantPatches).toEqual([
      { id: "g1", parentSubagentId: "c1", cwd: "/c1-dir" },
    ]);
    expect(registry.getEffectiveCwd("g1")).toBe("/c1-dir");
    expect(registry.getEffectiveCwd("g2")).toBe("/pinned");

    // additionalDirectories inherits independently of cwd.
    registry.applySubagentUpdate("root", {
      sessionId: "c1",
      additionalDirectories: ["/c1-extra", "bad/rel"],
    });
    expect(registry.getEffectiveAdditionalDirectories("g1")).toEqual(["/c1-extra"]);
    expect(registry.getEffectiveAdditionalDirectories("g2")).toEqual(["/c1-extra"]);
    expect(registry.getEffectiveCwd("g2")).toBe("/pinned");

    // Explicit null restores inheritance from immediate parent.
    registry.applySubagentUpdate("root", { sessionId: "c1", cwd: null });
    expect(registry.getEffectiveCwd("c1")).toBe("/root");
    expect(registry.getEffectiveCwd("g1")).toBe("/root");
    expect(registry.getEffectiveCwd("g2")).toBe("/pinned");
  });

  it("maps every StateUpdate and stopReason variant accurately and idempotently", () => {
    const registry = new AcpSubagentRegistry();
    registry.setRootSessionId("root", "/repo");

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
    expect(
      registry.applySubagentUpdate("root", {
        sessionId: "c1",
        state: { state: "_paused" },
      }),
    ).toMatchObject({ kind: "updated", stateChanged: false, effects: [] });
    expect(registry.getChild("c1")).toMatchObject({
      status: "running",
      subtitle: null,
      isActive: true,
    });

    // unknown stops presenting as running without canceling permissions.
    const unknown = expectUpdated(
      registry.applySubagentUpdate("root", {
        sessionId: "c1",
        state: { state: "unknown" },
      }),
    );
    expect(unknown.effects).toEqual([]);
    expect(unknown.upsertPatch).toMatchObject({
      status: "completed",
      subtitle: "State unknown",
    });
    expect(registry.getChild("c1")?.isActive).toBe(false);

    // idle + cancelled cancels ONLY this child's own permissions and open tool calls.
    registry.applySubagentUpdate("root", { sessionId: "c1", state: { state: "running" } });
    const cancelled = expectUpdated(
      registry.applySubagentUpdate("root", {
        sessionId: "c1",
        state: { state: "idle", stopReason: "cancelled" },
      }),
    );
    expect(cancelled.effects).toEqual([
      { type: "cancel_own_permissions", sessionId: "c1" },
      { type: "mark_open_tool_calls_canceled", sessionId: "c1" },
    ]);
    expect(cancelled.upsertPatch).toMatchObject({ status: "canceled", subtitle: null });

    // idle + error emits error once (idempotent on duplicate or metadata-only updates).
    const failed = expectUpdated(
      registry.applySubagentUpdate("root", {
        sessionId: "c1",
        state: { state: "idle", stopReason: "error", error: { code: -32000, message: "Boom" } },
      }),
    );
    expect(failed.upsertPatch).toMatchObject({ status: "failed", subtitle: null });
    expect(failed.effects).toEqual([{ type: "emit_error", sessionId: "c1", message: "Boom" }]);

    const metaOnly = expectUpdated(
      registry.applySubagentUpdate("root", { sessionId: "c1", title: "Renamed" }),
    );
    expect(metaOnly.effects).toEqual([]);
    expect(metaOnly.upsertPatch).toEqual({
      id: "c1",
      parentSubagentId: null,
      title: "Renamed",
    });

    const dupError = expectUpdated(
      registry.applySubagentUpdate("root", {
        sessionId: "c1",
        state: { state: "idle", stopReason: "error", error: { code: -32000, message: "Boom" } },
      }),
    );
    expect(dupError.effects).toEqual([]);

    // Re-running clears error dedupe so a subsequent failure with the same message emits again.
    registry.applySubagentUpdate("root", { sessionId: "c1", state: { state: "running" } });
    const failedAgain = expectUpdated(
      registry.applySubagentUpdate("root", {
        sessionId: "c1",
        state: { state: "idle", stopReason: "error", error: { message: "Boom" } },
      }),
    );
    expect(failedAgain.effects).toEqual([{ type: "emit_error", sessionId: "c1", message: "Boom" }]);

    // Non-normal stop reasons fail with readable messages.
    const failureCases: Array<[string, string]> = [
      ["refusal", "Subagent refused the request"],
      ["max_tokens", "Subagent stopped after reaching max tokens"],
      ["max_turn_requests", "Subagent stopped after reaching max turn requests"],
    ];
    for (const [stopReason, expectedMessage] of failureCases) {
      const result = expectUpdated(
        registry.applySubagentUpdate("root", {
          sessionId: "c1",
          state: { state: "idle", stopReason },
        }),
      );
      expect(result.child.status).toBe("failed");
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
      const result = expectUpdated(
        registry.applySubagentUpdate("root", { sessionId: "c1", state }),
      );
      expect(result.child.status).toBe("completed");
      expect(result.child.subtitle).toBeNull();
      expect(result.effects).toEqual([]);
    }
  });

  it("separates replay and live phases and preserves title/description on bare post-load patches", () => {
    const registry = new AcpSubagentRegistry();
    registry.beginLoad("root", "/repo");
    expect(registry.currentPhase).toBe("replaying");

    const replayed = expectOpened(
      registry.applySubagentUpdate("root", {
        sessionId: "c1",
        title: "Read two files",
        description: "general-purpose",
        capabilities: { cancel: {} },
        state: { state: "running" },
      }),
    );
    expect(replayed.phase).toBe("replaying");
    expect(replayed.upsertPatch).toMatchObject({
      id: "c1",
      title: "Read two files",
      description: "general-purpose",
      status: "completed",
      subtitle: "State unknown",
    });
    expect(replayed.child.capabilities).toEqual({ cancel: false });
    expect(replayed.child.isActive).toBe(false);

    const unconfirmed = registry.endLoad();
    expect(registry.currentPhase).toBe("live");
    expect(unconfirmed).toHaveLength(1);
    expect(unconfirmed[0]?.upsertPatch).toEqual({
      id: "c1",
      parentSubagentId: null,
      title: "Read two files",
      description: "general-purpose",
      cwd: "/repo",
      status: "completed",
      subtitle: "State unknown",
    });

    // Bare post-load live update preserves title/description.
    const livePatch = expectUpdated(
      registry.applySubagentUpdate("root", {
        sessionId: "c1",
        state: { state: "idle", stopReason: "end_turn" },
      }),
    );
    expect(livePatch.child.title).toBe("Read two files");
    expect(livePatch.child.description).toBe("general-purpose");
    expect(livePatch.upsertPatch).toEqual({
      id: "c1",
      parentSubagentId: null,
      status: "completed",
      subtitle: null,
    });

    // beginResume discards prior live state and capabilities immediately.
    registry.applySubagentUpdate("root", {
      sessionId: "c1",
      capabilities: { cancel: {} },
      state: { state: "running" },
    });
    registry.beginResume("root", "/repo");
    expect(registry.currentPhase).toBe("live");
    expect(registry.getChild("c1")).toMatchObject({
      capabilities: { cancel: false },
      isActive: false,
      status: "completed",
      subtitle: "State unknown",
    });
  });

  it("settles only active children to Disconnected on disconnect", () => {
    const registry = new AcpSubagentRegistry();
    registry.setRootSessionId("root", "/repo");
    registry.applySubagentUpdate("root", { sessionId: "active", state: { state: "running" } });
    registry.applySubagentUpdate("root", {
      sessionId: "done",
      state: { state: "idle", stopReason: "end_turn" },
    });

    const settled = registry.onDisconnect();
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
    registry.setRootSessionId("root", "/repo");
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

describe("AcpSessionMessageAssembler", () => {
  it("infers direction through assembly rules matching Zed semantics", () => {
    const assembler = new AcpSessionMessageAssembler();
    const collected = [
      ...assembler.apply("root", {
        sessionUpdate: "session_message",
        messageId: "d1",
        senderSessionId: "root",
        recipientSessionId: "child",
        content: [{ type: "text", text: "out" }],
      }),
      ...assembler.apply("child", {
        sessionUpdate: "session_message",
        messageId: "d2",
        senderSessionId: "root",
        recipientSessionId: "child",
        content: [{ type: "text", text: "in" }],
      }),
      ...assembler.apply("root", {
        sessionUpdate: "session_message",
        messageId: "d3",
        senderSessionId: "child",
        recipientSessionId: null,
        content: [{ type: "text", text: "sender-only" }],
      }),
      ...assembler.apply("root", {
        sessionUpdate: "session_message",
        messageId: "d4",
        senderSessionId: null,
        recipientSessionId: "child",
        content: [{ type: "text", text: "recipient-only" }],
      }),
      ...assembler.apply("root", {
        sessionUpdate: "session_message",
        messageId: "d5",
        content: [{ type: "text", text: "unknown" }],
      }),
      ...assembler.flushAll(),
    ];

    expect(collected.map((m) => [m.messageId, m.direction]).sort()).toEqual([
      ["d1", "outgoing"],
      ["d2", "incoming"],
      ["d3", "incoming"],
      ["d4", "outgoing"],
      ["d5", "unknown"],
    ]);
  });

  it("handles replace, clear, preserve, chunk append, distinct omitted IDs, and delta continuations", () => {
    let seq = 0;
    const assembler = new AcpSessionMessageAssembler({
      createMessageId: () => `gen-${++seq}`,
    });

    // Chunks concatenate seamlessly without inventing newlines.
    expect(
      assembler.apply("child", {
        sessionUpdate: "session_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "Hel" },
      }),
    ).toEqual([]);
    expect(
      assembler.apply("child", {
        sessionUpdate: "session_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "lo" },
      }),
    ).toEqual([]);
    // Participant-only patch (content omitted) preserves streamed chunks.
    expect(
      assembler.apply("child", {
        sessionUpdate: "session_message",
        messageId: "m1",
        senderSessionId: "root",
        recipientSessionId: "child",
      }),
    ).toEqual([]);
    expect(assembler.flushSession("child")).toEqual([
      expect.objectContaining({
        messageId: "m1",
        text: "Hello",
        direction: "incoming",
        lockedDirection: "incoming",
      }),
    ]);

    // Late chunk emits ONLY the delta and keeps direction locked.
    expect(
      assembler.apply("child", {
        sessionUpdate: "session_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "!" },
      }),
    ).toEqual([
      expect.objectContaining({
        messageId: "m1",
        text: "!",
        direction: "incoming",
        lockedDirection: "incoming",
        isContinuation: true,
      }),
    ]);

    // Growing suffix replacement emits only the suffix delta; non-prefix rewrite and clear emit nothing.
    expect(
      assembler.apply("child", {
        sessionUpdate: "session_message",
        messageId: "m1",
        senderSessionId: "child",
        recipientSessionId: "root",
        content: [{ type: "text", text: "Hello! world" }],
      }),
    ).toEqual([
      expect.objectContaining({
        messageId: "m1",
        text: " world",
        direction: "incoming",
        lockedDirection: "incoming",
        isContinuation: true,
      }),
    ]);
    expect(
      assembler.apply("child", {
        sessionUpdate: "session_message",
        messageId: "m1",
        content: [{ type: "text", text: "Completely rewritten" }],
      }),
    ).toEqual([]);
    expect(
      assembler.apply("child", {
        sessionUpdate: "session_message",
        messageId: "m1",
        content: [],
      }),
    ).toEqual([]);

    // Non-empty content replaces before flush; [] and null clear before flush.
    assembler.apply("root", {
      sessionUpdate: "session_message",
      messageId: "m2",
      content: [{ type: "text", text: "first" }],
    });
    assembler.apply("root", {
      sessionUpdate: "session_message",
      messageId: "m2",
      content: [{ type: "text", text: "second" }],
    });
    expect(assembler.flushSession("root").map((m) => m.text)).toEqual(["second"]);

    assembler.apply("root", {
      sessionUpdate: "session_message",
      messageId: "m3",
      content: [{ type: "text", text: "gone" }],
    });
    assembler.apply("root", {
      sessionUpdate: "session_message",
      messageId: "m3",
      content: [],
    });
    expect(assembler.flushSession("root")).toEqual([]);

    // Omitted messageIds never merge.
    expect(
      assembler.apply("root", {
        sessionUpdate: "session_message_chunk",
        content: { type: "text", text: "one" },
      }),
    ).toEqual([]);
    const flushedOnSecond = assembler.apply("root", {
      sessionUpdate: "session_message_chunk",
      content: { type: "text", text: "two" },
    });
    const flushedAtEnd = assembler.flushSession("root");
    expect([...flushedOnSecond, ...flushedAtEnd].map((m) => [m.messageId, m.text])).toEqual([
      ["gen-1", "one"],
      ["gen-2", "two"],
    ]);
  });

  it("retains participant-only headers across interleaved message IDs until content arrives", () => {
    const assembler = new AcpSessionMessageAssembler();

    expect(
      assembler.apply("root", {
        sessionUpdate: "session_message",
        messageId: "A",
        senderSessionId: "child-1",
        recipientSessionId: "root",
      }),
    ).toEqual([]);
    expect(
      assembler.apply("root", {
        sessionUpdate: "session_message",
        messageId: "B",
        senderSessionId: "root",
        recipientSessionId: "child-2",
      }),
    ).toEqual([]);
    expect(
      assembler.apply("root", {
        sessionUpdate: "session_message_chunk",
        messageId: "A",
        content: { type: "text", text: "Reply from child 1" },
      }),
    ).toEqual([]);
    expect(assembler.hasRenderableActiveMessage("root")).toBe(true);

    // Chunk for B does not prematurely flush A; both flush whole with intact participants.
    expect(
      assembler.apply("root", {
        sessionUpdate: "session_message_chunk",
        messageId: "B",
        content: { type: "text", text: "Prompt to child 2" },
      }),
    ).toEqual([]);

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

  it("flushes only complete upsert messages while keeping bare chunk streams buffered", () => {
    const assembler = new AcpSessionMessageAssembler();
    assembler.apply("child-1", {
      sessionUpdate: "session_message",
      messageId: "complete",
      senderSessionId: "child-1",
      recipientSessionId: "root",
      content: [{ type: "text", text: "Finished" }],
    });
    assembler.apply("child-2", {
      sessionUpdate: "session_message_chunk",
      messageId: "streaming",
      content: { type: "text", text: "Partial" },
    });

    expect(assembler.flushCompleteMessages().map((m) => [m.targetSessionId, m.text])).toEqual([
      ["child-1", "Finished"],
    ]);
    expect(assembler.flushAll().map((m) => [m.targetSessionId, m.text])).toEqual([
      ["child-2", "Partial"],
    ]);
  });

  it("maps messages to locked render intents on child and root timelines", () => {
    const knownChildren = new Set(["c1"]);
    const getChildLabel = (id: string) => (id === "c1" ? "Scout" : undefined);

    expect(
      mapSessionMessageToRenderIntent({
        isRoot: false,
        isKnownChild: (id) => knownChildren.has(id),
        getChildLabel,
        message: {
          targetSessionId: "c1",
          messageId: "m1",
          senderSessionId: "root",
          recipientSessionId: "c1",
          senderMessageId: null,
          recipientMessageId: null,
          text: "Check files",
          direction: "incoming",
          lockedDirection: "incoming",
        },
      }),
    ).toEqual({ kind: "user_message", messageId: "m1", text: "Check files" });

    expect(
      mapSessionMessageToRenderIntent({
        isRoot: false,
        isKnownChild: (id) => knownChildren.has(id),
        getChildLabel,
        message: {
          targetSessionId: "c1",
          messageId: "m2",
          senderSessionId: "c1",
          recipientSessionId: "root",
          senderMessageId: null,
          recipientMessageId: null,
          text: "Found 2 files",
          direction: "outgoing",
          lockedDirection: "outgoing",
        },
      }),
    ).toEqual({ kind: "assistant_message", messageId: "m2", text: "Found 2 files" });

    expect(
      mapSessionMessageToRenderIntent({
        isRoot: true,
        isKnownChild: (id) => knownChildren.has(id),
        getChildLabel,
        message: {
          targetSessionId: "root",
          messageId: "m1",
          senderSessionId: "root",
          recipientSessionId: "c1",
          senderMessageId: null,
          recipientMessageId: null,
          text: "Check files",
          direction: "outgoing",
          lockedDirection: "outgoing",
        },
      }),
    ).toEqual({ kind: "omit" });

    expect(
      mapSessionMessageToRenderIntent({
        isRoot: true,
        isKnownChild: (id) => knownChildren.has(id),
        getChildLabel,
        message: {
          targetSessionId: "root",
          messageId: "m2:reply",
          senderSessionId: "c1",
          recipientSessionId: "root",
          senderMessageId: null,
          recipientMessageId: null,
          text: "Found 2 files",
          direction: "incoming",
          lockedDirection: "incoming",
        },
      }),
    ).toEqual({ kind: "notification", level: "info", message: "From Scout:\nFound 2 files" });

    expect(
      mapSessionMessageToRenderIntent({
        isRoot: true,
        isKnownChild: (id) => knownChildren.has(id),
        getChildLabel,
        message: {
          targetSessionId: "root",
          messageId: "m3",
          senderSessionId: null,
          recipientSessionId: null,
          senderMessageId: null,
          recipientMessageId: null,
          text: "Note",
          direction: "unknown",
          lockedDirection: "unknown",
        },
      }),
    ).toEqual({ kind: "notification", level: "info", message: "Note" });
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

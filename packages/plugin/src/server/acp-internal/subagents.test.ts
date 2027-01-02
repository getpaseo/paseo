import { describe, expect, it, vi } from "vitest";
import {
  AcpSessionMessageAssembler,
  AcpSubagentRegistry,
  extractSessionContentIds,
  hasRichNonSessionOutput,
  inferSessionMessageDirection,
  mapSessionMessageToRenderIntent,
  shouldCollapseToSubAgentDetail,
} from "./subagents.js";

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

    const child = registry.applySubagentUpdate("root", { sessionId: "c1", title: "Child" });
    expect(child.kind).toBe("opened");

    const grandchild = registry.applySubagentUpdate("c1", { sessionId: "g1", title: "Grand" });
    expect(grandchild.kind).toBe("opened");
    if (grandchild.kind === "opened") {
      expect(grandchild.upsertPatch.parentSubagentId).toBe("c1");
    }

    // Self-parent
    expect(registry.applySubagentUpdate("c1", { sessionId: "c1" })).toEqual({
      kind: "ignored",
      reason: "cycle_or_reparent",
    });
    // Root-as-child
    expect(registry.applySubagentUpdate("c1", { sessionId: "root" })).toEqual({
      kind: "ignored",
      reason: "cycle_or_reparent",
    });
    // Ancestor cycle
    expect(registry.applySubagentUpdate("g1", { sessionId: "c1" })).toEqual({
      kind: "ignored",
      reason: "cycle_or_reparent",
    });
    // Cross-parent reparent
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

    const opened = registry.applySubagentUpdate("root", {
      sessionId: "c1",
      title: "Scout",
      description: "Find files",
      capabilities: { cancel: {} },
      state: { state: "running" },
    });
    expect(opened.kind).toBe("opened");
    expect(registry.getChild("c1")).toMatchObject({
      title: "Scout",
      description: "Find files",
      capabilities: { cancel: true },
      status: "running",
      subtitle: null,
    });

    // Omitted fields stay unchanged.
    const bare = registry.applySubagentUpdate("root", { sessionId: "c1" });
    expect(bare).toMatchObject({
      kind: "updated",
      metadataChanged: false,
      stateChanged: false,
      capabilitiesChanged: false,
      upsertPatch: null,
    });

    // Capabilities replaced wholesale; empty object or null disables cancel.
    const emptyCaps = registry.applySubagentUpdate("root", {
      sessionId: "c1",
      capabilities: {},
    });
    expect(emptyCaps).toMatchObject({ kind: "updated", capabilitiesChanged: true });
    expect(registry.getChild("c1")?.capabilities).toEqual({ cancel: false });

    registry.applySubagentUpdate("root", { sessionId: "c1", capabilities: { cancel: {} } });
    registry.applySubagentUpdate("root", { sessionId: "c1", capabilities: null });
    expect(registry.getChild("c1")?.capabilities).toEqual({ cancel: false });

    // Null clears title/description and leaves state unconfirmed.
    const cleared = registry.applySubagentUpdate("root", {
      sessionId: "c1",
      title: null,
      description: null,
      state: null,
    });
    expect(cleared.kind).toBe("updated");
    if (cleared.kind === "updated") {
      expect(cleared.upsertPatch).toEqual({
        id: "c1",
        parentSubagentId: null,
        title: null,
        description: null,
        status: "completed",
        subtitle: "State unknown",
      });
      expect(cleared.effects).toEqual([]);
    }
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
    const patched = registry.applySubagentUpdate("root", {
      sessionId: "c1",
      cwd: "/c1-dir",
    });
    expect(patched.kind).toBe("updated");
    if (patched.kind === "updated") {
      expect(patched.descendantPatches).toEqual([
        { id: "g1", parentSubagentId: "c1", cwd: "/c1-dir" },
      ]);
    }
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
    const custom = registry.applySubagentUpdate("root", {
      sessionId: "c1",
      state: { state: "_paused" },
    });
    expect(custom).toMatchObject({ kind: "updated", stateChanged: false, effects: [] });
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
    expect(unknown.kind).toBe("updated");
    if (unknown.kind === "updated") {
      expect(unknown.effects).toEqual([]);
      expect(unknown.upsertPatch).toMatchObject({
        status: "completed",
        subtitle: "State unknown",
      });
    }
    expect(registry.getChild("c1")?.isActive).toBe(false);

    // idle + cancelled cancels ONLY this child's own permissions and open tool calls.
    registry.applySubagentUpdate("root", { sessionId: "c1", state: { state: "running" } });
    const cancelled = registry.applySubagentUpdate("root", {
      sessionId: "c1",
      state: { state: "idle", stopReason: "cancelled" },
    });
    expect(cancelled.kind).toBe("updated");
    if (cancelled.kind === "updated") {
      expect(cancelled.effects).toEqual([
        { type: "cancel_own_permissions", sessionId: "c1" },
        { type: "mark_open_tool_calls_canceled", sessionId: "c1" },
      ]);
      expect(cancelled.upsertPatch).toMatchObject({ status: "canceled", subtitle: null });
    }

    // idle + error emits error once (idempotent on duplicate or metadata-only updates).
    const failed = registry.applySubagentUpdate("root", {
      sessionId: "c1",
      state: { state: "idle", stopReason: "error", error: { code: -32000, message: "Boom" } },
    });
    expect(failed.kind).toBe("updated");
    if (failed.kind === "updated") {
      expect(failed.upsertPatch).toMatchObject({ status: "failed", subtitle: null });
      expect(failed.effects).toEqual([{ type: "emit_error", sessionId: "c1", message: "Boom" }]);
    }
    const metaOnly = registry.applySubagentUpdate("root", { sessionId: "c1", title: "Renamed" });
    expect(metaOnly.kind).toBe("updated");
    if (metaOnly.kind === "updated") {
      expect(metaOnly.effects).toEqual([]);
      expect(metaOnly.upsertPatch).toEqual({
        id: "c1",
        parentSubagentId: null,
        title: "Renamed",
      });
    }
    const dupError = registry.applySubagentUpdate("root", {
      sessionId: "c1",
      state: { state: "idle", stopReason: "error", error: { code: -32000, message: "Boom" } },
    });
    expect(dupError.kind).toBe("updated");
    if (dupError.kind === "updated") {
      expect(dupError.effects).toEqual([]);
    }

    // Re-running clears error dedupe so a subsequent failure with the same message emits again.
    registry.applySubagentUpdate("root", { sessionId: "c1", state: { state: "running" } });
    const failedAgain = registry.applySubagentUpdate("root", {
      sessionId: "c1",
      state: { state: "idle", stopReason: "error", error: { message: "Boom" } },
    });
    expect(failedAgain.kind).toBe("updated");
    if (failedAgain.kind === "updated") {
      expect(failedAgain.effects).toEqual([
        { type: "emit_error", sessionId: "c1", message: "Boom" },
      ]);
    }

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
      expect(result.kind).toBe("updated");
      if (result.kind === "updated") {
        expect(result.child.status).toBe("failed");
        expect(result.effects).toEqual([
          { type: "emit_error", sessionId: "c1", message: expectedMessage },
        ]);
      }
    }

    // end_turn / omitted / null stopReason completes without canceling permissions.
    for (const state of [
      { state: "idle", stopReason: "end_turn" },
      { state: "idle", stopReason: null },
      { state: "idle" },
    ]) {
      const result = registry.applySubagentUpdate("root", { sessionId: "c1", state });
      expect(result.kind).toBe("updated");
      if (result.kind === "updated") {
        expect(result.child.status).toBe("completed");
        expect(result.child.subtitle).toBeNull();
        expect(result.effects).toEqual([]);
      }
    }
  });

  it("separates replay and live phases and preserves title/description on bare post-load patches", () => {
    const registry = new AcpSubagentRegistry();
    registry.beginLoad("root", "/repo");
    expect(registry.currentPhase).toBe("replaying");

    const replayed = registry.applySubagentUpdate("root", {
      sessionId: "c1",
      title: "Read two files",
      description: "general-purpose",
      capabilities: { cancel: {} },
      state: { state: "running" },
    });
    expect(replayed.kind).toBe("opened");
    if (replayed.kind === "opened") {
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
    }

    const unconfirmed = registry.endLoad();
    expect(registry.currentPhase).toBe("live");
    expect(unconfirmed).toHaveLength(1);
    expect(unconfirmed[0]?.upsertPatch).toEqual({
      id: "c1",
      parentSubagentId: null,
      status: "completed",
      subtitle: "State unknown",
    });

    // Bare post-load live update preserves title/description.
    const livePatch = registry.applySubagentUpdate("root", {
      sessionId: "c1",
      state: { state: "idle", stopReason: "end_turn" },
    });
    expect(livePatch.kind).toBe("updated");
    if (livePatch.kind === "updated") {
      expect(livePatch.child.title).toBe("Read two files");
      expect(livePatch.child.description).toBe("general-purpose");
      expect(livePatch.upsertPatch).toEqual({
        id: "c1",
        parentSubagentId: null,
        status: "completed",
        subtitle: null,
      });
    }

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
  it("matches Zed direction inference rules", () => {
    expect(inferSessionMessageDirection("root", "root", "child")).toBe("outgoing");
    expect(inferSessionMessageDirection("child", "root", "child")).toBe("incoming");
    expect(inferSessionMessageDirection("root", "child", null)).toBe("incoming");
    expect(inferSessionMessageDirection("root", null, "child")).toBe("outgoing");
    expect(inferSessionMessageDirection("root", null, null)).toBe("unknown");
  });

  it("handles replace, clear, preserve, chunk append, distinct omitted IDs, and locked row role", () => {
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

    // Late patch on an already-emitted row never retypes direction.
    const late = assembler.apply("child", {
      sessionUpdate: "session_message",
      messageId: "m1",
      senderSessionId: "child",
      recipientSessionId: "root",
      content: [{ type: "text", text: "Updated" }],
    });
    expect(late).toEqual([
      expect.objectContaining({
        messageId: "m1",
        text: "Updated",
        direction: "incoming",
        lockedDirection: "incoming",
      }),
    ]);

    // Non-empty content replaces; [] and null clear.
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

    // Header A and Header B arrive with no content yet.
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
    // Chunk for A arrives after B interleaved; A must keep its original participants.
    expect(
      assembler.apply("root", {
        sessionUpdate: "session_message_chunk",
        messageId: "A",
        content: { type: "text", text: "Reply from child 1" },
      }),
    ).toEqual([]);
    expect(assembler.hasRenderableActiveMessage("root")).toBe(true);

    // Chunk for B flushes A with direction "incoming" and sender "child-1".
    const flushedOnB = assembler.apply("root", {
      sessionUpdate: "session_message_chunk",
      messageId: "B",
      content: { type: "text", text: "Prompt to child 2" },
    });
    expect(flushedOnB).toEqual([
      expect.objectContaining({
        messageId: "A",
        senderSessionId: "child-1",
        recipientSessionId: "root",
        direction: "incoming",
        text: "Reply from child 1",
      }),
    ]);

    const flushedEnd = assembler.flushSession("root");
    expect(flushedEnd).toEqual([
      expect.objectContaining({
        messageId: "B",
        senderSessionId: "root",
        recipientSessionId: "child-2",
        direction: "outgoing",
        text: "Prompt to child 2",
      }),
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
          content: [],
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
          content: [],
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
          content: [],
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
          content: [],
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
          content: [],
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
    expect(hasRichNonSessionOutput(single)).toBe(false);
    expect(hasRichNonSessionOutput(withText)).toBe(true);
    expect(hasRichNonSessionOutput(withDiff)).toBe(true);
    expect(hasRichNonSessionOutput(withTerminal)).toBe(true);
    expect(shouldCollapseToSubAgentDetail(["c1"], single)).toBe(true);
    expect(shouldCollapseToSubAgentDetail(["c1", "c2"], multi)).toBe(false);
    expect(shouldCollapseToSubAgentDetail(["c1"], withText)).toBe(false);
  });
});

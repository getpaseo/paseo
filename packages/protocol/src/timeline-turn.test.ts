import { describe, expect, it } from "vitest";
import {
  continuesAssistantReply,
  createProviderImageMessageId,
  isProviderImageMessageId,
  isTimelineTurnTrigger,
} from "./timeline-turn.js";

describe("timeline turn triggers", () => {
  it.each([
    "heartbeat",
    "agent_message",
    "agent_finished",
    "agent_errored",
    "agent_needs_permission",
    "agent_closed",
  ])("a delivered %s prompt starts a turn", (name) => {
    expect(isTimelineTurnTrigger({ type: "tool_call", name })).toBe(true);
  });

  it("an ordinary tool call stays inside its turn", () => {
    expect(isTimelineTurnTrigger({ type: "tool_call", name: "Bash" })).toBe(false);
    expect(isTimelineTurnTrigger({ type: "user_message" })).toBe(true);
  });
});

describe("assistant reply boundaries", () => {
  it.each([
    ["the same message", "turn-1", "m1", true],
    ["a chunk without a message ID", "turn-1", undefined, true],
    ["another message", "turn-1", "m2", false],
    ["the same message ID in another turn", "turn-2", "m1", false],
    ["a chunk without IDs", undefined, undefined, false],
  ])("after m1 of turn-1, %s", (_name, turnId, messageId, continues) => {
    const previous = { turnId: "turn-1", messageId: "m1" };
    expect(continuesAssistantReply(previous, { turnId, messageId })).toBe(continues);
  });

  it("a message ID starts a new reply after a chunk without one", () => {
    expect(continuesAssistantReply({}, { messageId: "m1" })).toBe(false);
    expect(continuesAssistantReply({}, {})).toBe(true);
    expect(continuesAssistantReply({}, { turnId: "turn-1" })).toBe(false);
  });
});

describe("provider image message IDs", () => {
  it("constructs and recognizes synthetic tool-output image IDs", () => {
    const id = createProviderImageMessageId("call-42", 0);
    expect(id).toBe("tool-image:call-42:0");
    expect(isProviderImageMessageId(id)).toBe(true);
    expect(createProviderImageMessageId("  ")).toBeUndefined();
    expect(isProviderImageMessageId("step-64")).toBe(false);
    expect(isProviderImageMessageId(undefined)).toBe(false);
  });
});

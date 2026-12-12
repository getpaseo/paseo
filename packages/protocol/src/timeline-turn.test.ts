import { describe, expect, it } from "vitest";
import { isLeadingSlashCommand, isTimelineTurnTrigger } from "./timeline-turn.js";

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

describe("isLeadingSlashCommand", () => {
  it.each(["/compact", "/review now", "  /summarize  ", "/grill-with-docs\nthe plan"])(
    "matches leading slash command %j",
    (input) => {
      expect(isLeadingSlashCommand(input)).toBe(true);
    },
  );

  it.each([
    "hello",
    "",
    "   ",
    "/",
    "/tmp/build.log",
    "/docs/api.md check this",
    "Please run /compact later",
  ])("does not match non-command text %j", (input) => {
    expect(isLeadingSlashCommand(input)).toBe(false);
  });
});

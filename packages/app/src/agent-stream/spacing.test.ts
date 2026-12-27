import { describe, expect, it } from "vitest";
import { getAssistantMessageSpacing, getGapBetweenStreamItems } from "./spacing";
import { summarizeToolCalls } from "@/tool-calls/detail-level/overview/model";
import type { StreamItem } from "@/types/stream";
import { SPACING } from "@/styles/theme";

const message: StreamItem = {
  kind: "assistant_message",
  id: "m",
  text: "First\n\nSecond",
  timestamp: new Date(0),
};
const prompt: StreamItem = {
  kind: "user_message",
  id: "p",
  text: "Fix it",
  timestamp: new Date(0),
};
const thought: StreamItem = {
  kind: "thought",
  id: "t",
  text: "Reading",
  timestamp: new Date(0),
  status: "ready",
};
const summary: StreamItem = {
  kind: "turn_summary",
  id: "turn-summary:p",
  hostId: "p",
  expanded: false,
  timestamp: new Date(0),
  stepCount: 0,
  tools: summarizeToolCalls([]),
};
describe("whole-message spacing", () => {
  it("compacts only the gap to its turn footer", () => {
    expect(getAssistantMessageSpacing({ item: message })).toBe("default");
    expect(getAssistantMessageSpacing({ item: message, hasFooterBelow: true })).toBe(
      "compactBottom",
    );
  });
  it("keeps separate messages separated", () => {
    expect(getGapBetweenStreamItems(message, { ...message, id: "next" })).toBeGreaterThan(0);
  });
  it("sets a prompt the same distance above whatever answers it", () => {
    const belowPrompt = getGapBetweenStreamItems(prompt, thought);
    expect(belowPrompt).toBeGreaterThan(0);
    expect(getGapBetweenStreamItems(prompt, message)).toBe(belowPrompt);
    expect(getGapBetweenStreamItems(prompt, summary)).toBe(belowPrompt);
  });
  it("spaces a turn's summary row like the work rows it stands for", () => {
    expect(getGapBetweenStreamItems(summary, message)).toBe(
      getGapBetweenStreamItems(thought, message),
    );
    expect(getGapBetweenStreamItems(thought, summary)).toBe(
      getGapBetweenStreamItems(thought, thought),
    );
  });
});

const toolCall: StreamItem = {
  kind: "tool_call",
  id: "tc",
  timestamp: new Date(0),
  payload: {
    source: "agent",
    data: {
      provider: "claude",
      callId: "tc",
      name: "Bash",
      status: "running",
      error: null,
      detail: { type: "shell", command: "ls" },
    },
  },
};
const todoList: StreamItem = {
  kind: "todo_list",
  id: "todo",
  timestamp: new Date(0),
  provider: "claude",
  items: [],
  activity: { type: "created", count: 0 },
};
const notification: StreamItem = {
  kind: "notification",
  sourceType: "notification",
  id: "n",
  timestamp: new Date(0),
  level: "info",
  message: "Heads up",
};

/** A plugin row, either replacing `source` or appended by the plugin when there is none. */
function pluginRow(source?: StreamItem): StreamItem {
  return {
    kind: "plugin",
    id: `card:${source?.id ?? "appended"}`,
    timestamp: new Date(0),
    pluginId: "tools",
    pluginItemId: "card",
    itemKind: "card",
    version: 1,
    data: null,
    ...(source ? { source } : {}),
  };
}

describe("plugin row spacing", () => {
  it.each([toolCall, thought, todoList])(
    "spaces a row replacing a $kind like the original",
    (source) => {
      const card = pluginRow(source);
      for (const neighbor of [prompt, message, summary, toolCall, thought, todoList]) {
        expect(getGapBetweenStreamItems(card, neighbor)).toBe(
          getGapBetweenStreamItems(source, neighbor),
        );
        expect(getGapBetweenStreamItems(neighbor, card)).toBe(
          getGapBetweenStreamItems(neighbor, source),
        );
      }
    },
  );

  it("stacks consecutive replaced work rows", () => {
    expect(getGapBetweenStreamItems(pluginRow(toolCall), pluginRow(thought))).toBe(0);
    expect(getGapBetweenStreamItems(pluginRow(thought), pluginRow(todoList))).toBe(0);
  });

  it.each([
    { row: "appended by a plugin", card: pluginRow() },
    { row: "replacing a reply", card: pluginRow(message) },
    { row: "replacing a prompt", card: pluginRow(prompt) },
    { row: "replacing a notification", card: pluginRow(notification) },
  ])("keeps the default gap around a row $row", ({ card }) => {
    expect(getGapBetweenStreamItems(card, toolCall)).toBe(SPACING[4]);
    expect(getGapBetweenStreamItems(toolCall, card)).toBe(SPACING[4]);
    expect(getGapBetweenStreamItems(card, card)).toBe(SPACING[4]);
  });
});

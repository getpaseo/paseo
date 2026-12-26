import { readFileSync } from "node:fs";
import pino from "pino";
import { expect, onTestFinished, test } from "vitest";
import type { AgentStreamEvent, AgentTimelineItem } from "../../agent-sdk-types.js";
import { isolatePaseoHome } from "../../../../test-utils/isolated-paseo-home.js";
import { PiRpcAgentClient } from "./agent.js";
import { streamPiHistory } from "./history-mapper.js";
import type { PiAgentMessage, PiAgentSessionEvent } from "./rpc-types.js";
import { FakePi } from "./test-utils/fake-pi.js";

isolatePaseoHome();

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
const PARENT_ID = "call_parent";

const parentStart: PiAgentSessionEvent = {
  type: "tool_execution_start",
  toolCallId: PARENT_ID,
  toolName: "codemode",
  args: { code: 'return "ok";' },
};

const parentEnd: PiAgentSessionEvent = {
  type: "tool_execution_end",
  toolCallId: PARENT_ID,
  toolName: "codemode",
  result: { content: [{ type: "text", text: "ok" }], details: { calls: [] } },
  isError: false,
};

function nestedCall(input: {
  id: string;
  toolName: string;
  args: unknown;
  result: unknown;
  isError?: boolean;
}): PiAgentSessionEvent[] {
  const call = {
    toolCallId: `${PARENT_ID}/${input.id}`,
    toolName: input.toolName,
    parentToolCallId: PARENT_ID,
  };
  return [
    { type: "tool_execution_start", ...call, args: input.args },
    { type: "tool_execution_update", ...call, args: input.args, partialResult: input.result },
    {
      type: "tool_execution_end",
      ...call,
      result: input.result,
      isError: input.isError ?? false,
    },
  ];
}

/** The same captured tool events, made by a script instead of by the model. */
function insideScript(events: PiAgentSessionEvent[]): PiAgentSessionEvent[] {
  const nested = events.map((event) =>
    "toolCallId" in event ? { ...event, parentToolCallId: PARENT_ID } : event,
  );
  return [parentStart, ...nested, parentEnd];
}

async function runLive(events: PiAgentSessionEvent[]): Promise<AgentStreamEvent[]> {
  const pi = new FakePi();
  const client = new PiRpcAgentClient({ logger: pino({ level: "silent" }), runtime: pi });
  const session = await client.createSession({ provider: "pi", cwd: "/tmp/paseo-pi-nested-test" });
  onTestFinished(() => session.close());
  const live: AgentStreamEvent[] = [];
  const completed = new Promise<void>((resolve) => {
    session.subscribe((event) => {
      live.push(event);
      if (event.type === "turn_completed") resolve();
    });
  });
  await session.startTurn("Run a script");
  for (const event of events) pi.latestSession().emit(event);
  pi.latestSession().finishTurn();
  await completed;
  return live;
}

function timelineItems(events: AgentStreamEvent[]): AgentTimelineItem[] {
  return events.flatMap((event) => (event.type === "timeline" ? [event.item] : []));
}

/** What the chat ends up holding: one entry per tool call, in its last state. */
function storedRows(events: AgentStreamEvent[]): AgentTimelineItem[] {
  const rows = new Map<string, AgentTimelineItem>();
  for (const [index, item] of timelineItems(events).entries()) {
    if (item.type === "user_message") continue;
    rows.set(item.type === "tool_call" ? item.callId : `item-${index}`, item);
  }
  return [...rows.values()];
}

async function importedRows(messages: PiAgentMessage[]): Promise<AgentTimelineItem[]> {
  const events: AgentStreamEvent[] = [];
  for await (const event of streamPiHistory("pi", messages)) events.push(event);
  return storedRows(events);
}

function readFixture(path: string): {
  events: PiAgentSessionEvent[];
  messages: PiAgentMessage[];
} {
  return JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
}

test("a captured script stays on one row, live and imported", async () => {
  const { events, messages } = readFixture("./extensions/codemode/fixtures/completed.json");
  const rows = storedRows(await runLive(events));
  expect(rows).toEqual([
    {
      type: "tool_call",
      callId: PARENT_ID,
      name: "codemode",
      status: "completed",
      error: null,
      detail: {
        type: "plain_text",
        label: "3 calls, 1 failed",
        text: [
          'await tools.bash({ command: "echo gh pr create" });',
          "await tools.shot({});",
          "try {",
          '  await tools.read({ path: "missing.txt" });',
          "} catch (error) {",
          '  text("No notes file");',
          "}",
          'return "ok";',
          "",
          "3 calls, 1 failed",
          '✓ bash {"command":"echo gh pr create"}  20ms',
          "✓ shot {}  137ms",
          `✗ read {"path":"missing.txt"}  2ms  ENOENT: no such file or directory, access '/workspace/missing.txt'`,
          "",
          "Output:",
          "==> text 1/2 <==",
          "No notes file",
          "==> text 2/2 <==",
          "ok",
        ].join("\n"),
      },
    },
  ]);
  expect(await importedRows(messages)).toEqual(rows);
});

test("a captured script that threw shows its error once, live and imported", async () => {
  const { events, messages } = readFixture("./extensions/codemode/fixtures/failed.json");
  const rows = storedRows(await runLive(events));
  expect(rows).toEqual([
    {
      type: "tool_call",
      callId: PARENT_ID,
      name: "codemode",
      status: "failed",
      error: expect.stringMatching(/^Script error:\nError: boom\n/),
      detail: {
        type: "plain_text",
        label: "1 call",
        text: expect.not.stringContaining("Script error"),
      },
    },
  ]);
  expect(await importedRows(messages)).toEqual(rows);
});

test("an image the script itself returns still renders", async () => {
  const image = { type: "image" as const, data: PNG, mimeType: "image/png" };
  const { events, messages } = readFixture("./extensions/codemode/fixtures/completed.json");
  const end = events.at(-1);
  const saved = messages.at(-1);
  if (end?.type !== "tool_execution_end" || saved?.role !== "toolResult") {
    throw new Error("Expected the capture to end with the script's result");
  }
  (end.result as { content: unknown[] }).content.push(image);
  saved.content.push(image);
  const kinds = (rows: AgentTimelineItem[]) => rows.map((row) => row.type);
  expect(kinds(storedRows(await runLive(events)))).toEqual(["tool_call", "assistant_message"]);
  expect(kinds(await importedRows(messages))).toEqual(["tool_call", "assistant_message"]);
});

test("a nested shell command reports that it finished without adding a row", async () => {
  const events = await runLive([
    parentStart,
    ...nestedCall({
      id: "1",
      toolName: "bash",
      args: { command: "gh pr create" },
      result: { content: [{ type: "text", text: "created" }] },
    }),
    ...nestedCall({
      id: "2",
      toolName: "bash",
      args: { command: "git push" },
      result: { content: [{ type: "text", text: "rejected" }] },
      isError: true,
    }),
    parentEnd,
  ]);
  expect(events.filter((event) => event.type === "command_finished")).toEqual([
    { type: "command_finished", provider: "pi", command: "gh pr create" },
  ]);
});

test("a question asked inside a script still opens its form", async () => {
  const { frames } = JSON.parse(
    readFileSync(
      new URL("./extensions/rpiv-ask-user-question/fixtures/rpc-session.json", import.meta.url),
      "utf8",
    ),
  ) as { frames: PiAgentSessionEvent[] };
  const [question] = frames;
  const events = await runLive([
    parentStart,
    { ...question, parentToolCallId: PARENT_ID } as PiAgentSessionEvent,
  ]);
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "permission_requested",
      request: expect.objectContaining({ kind: "question" }),
    }),
  );
});

test("a todo list updated inside a script still renders", async () => {
  const { events } = readFixture("./extensions/rpiv-todo/fixtures/rpc-session.json");
  const todos = (stream: AgentStreamEvent[]) =>
    timelineItems(stream).filter((item) => item.type === "todo");
  const nested = await runLive(insideScript(events));
  expect(todos(nested).length).toBeGreaterThan(0);
  expect(todos(nested)).toEqual(todos(await runLive(events)));
  expect(storedRows(nested).filter((row) => row.type === "tool_call")).toHaveLength(1);
});

test("a subagent started inside a script still reports its output", async () => {
  const { events } = readFixture("./extensions/tintinweb-pi-subagents/fixtures/foreground.json");
  const subagents = (stream: AgentStreamEvent[]) =>
    stream.filter((event) => event.type === "provider_subagent");
  const nested = await runLive(insideScript(events));
  expect(subagents(nested).length).toBeGreaterThan(0);
  expect(subagents(nested)).toEqual(subagents(await runLive(events)));
  expect(storedRows(nested).filter((row) => row.type === "tool_call")).toHaveLength(1);
});

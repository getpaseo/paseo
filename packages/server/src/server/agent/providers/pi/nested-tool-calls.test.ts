import { readFileSync } from "node:fs";
import pino from "pino";
import { expect, onTestFinished, test, vi } from "vitest";
import { AgentManager } from "../../agent-manager.js";
import type { AgentStreamEvent, AgentTimelineItem } from "../../agent-sdk-types.js";
import { projectTimelineRows } from "../../timeline-projection.js";
import { isolatePaseoHome } from "../../../../test-utils/isolated-paseo-home.js";
import { PiRpcAgentClient } from "./agent.js";
import type { PiAgentSessionEvent } from "./rpc-types.js";
import {
  playPiEvents,
  readPiCapture,
  replayPiMessages,
  type PiCapture,
} from "./test-utils/capture-playback.js";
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

/** The same captured tool events, made by another tool call instead of by the model. */
function madeBy(parentToolCallId: string, events: PiAgentSessionEvent[]): PiAgentSessionEvent[] {
  const nested: PiAgentSessionEvent[] = [];
  for (const event of events) {
    nested.push("toolCallId" in event ? { ...event, parentToolCallId } : event);
  }
  return nested;
}

function insideScript(events: PiAgentSessionEvent[]): PiAgentSessionEvent[] {
  return [parentStart, ...madeBy(PARENT_ID, events), parentEnd];
}

function timelineItems(events: AgentStreamEvent[]): AgentTimelineItem[] {
  return events.flatMap((event) => (event.type === "timeline" ? [event.item] : []));
}

/** The rows the daemon's timeline makes of these events, without the prompt. */
function timelineRows(events: AgentStreamEvent[]): AgentTimelineItem[] {
  const rows = timelineItems(events).map((item, index) => ({
    seq: index + 1,
    timestamp: "2026-12-26T00:00:00.000Z",
    item,
  }));
  return projectTimelineRows({ rows, mode: "projected" })
    .map((entry) => entry.item)
    .filter((item) => item.type !== "user_message");
}

function capture(path: string): PiCapture {
  return readPiCapture(new URL(path, import.meta.url));
}

test("a captured script stays on one row, live and imported", async () => {
  const { events, messages } = capture("./extensions/codemode/fixtures/completed.json");
  const live = await playPiEvents(events);
  const calls = timelineItems(live).filter((item) => item.type === "tool_call");
  expect(new Set(calls.map((item) => item.callId))).toEqual(new Set([PARENT_ID]));
  expect(calls.filter((item) => item.status !== "running")).toHaveLength(1);

  const rows = timelineRows(live);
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
  expect(timelineRows(await replayPiMessages(messages))).toEqual(rows);
});

test("a captured script that threw shows its error once, live and imported", async () => {
  const { events, messages } = capture("./extensions/codemode/fixtures/failed.json");
  const rows = timelineRows(await playPiEvents(events));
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
  expect(timelineRows(await replayPiMessages(messages))).toEqual(rows);
});

test("an image the script itself returns attaches onto tool_call.images", async () => {
  const image = { type: "image" as const, data: PNG, mimeType: "image/png" };
  const { events, messages } = capture("./extensions/codemode/fixtures/completed.json");
  const end = events.at(-1);
  const saved = messages.at(-1);
  if (end?.type !== "tool_execution_end" || saved?.role !== "toolResult") {
    throw new Error("Expected the capture to end with the script's result");
  }
  (end.result as { content: unknown[] }).content.push(image);
  saved.content.push(image);
  const liveRows = timelineRows(await playPiEvents(events));
  const replayRows = timelineRows(await replayPiMessages(messages));
  expect(liveRows).toMatchObject([
    {
      type: "tool_call",
      callId: PARENT_ID,
      name: "codemode",
      status: "completed",
      images: [
        {
          source: expect.stringMatching(/paseo-attachments[\\/][0-9a-f]{64}\.png$/),
          mimeType: "image/png",
        },
      ],
    },
  ]);
  expect(replayRows).toEqual(liveRows);
});

test("a nested shell command reports that it finished without adding a row", async () => {
  const events = await playPiEvents([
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
  const events = await playPiEvents([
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
  const { events } = capture("./extensions/rpiv-todo/fixtures/rpc-session.json");
  const todos = (stream: AgentStreamEvent[]) =>
    timelineItems(stream).filter((item) => item.type === "todo");
  const nested = await playPiEvents(insideScript(events));
  expect(todos(nested).length).toBeGreaterThan(0);
  expect(todos(nested)).toEqual(todos(await playPiEvents(events)));
  expect(timelineRows(nested).filter((row) => row.type === "tool_call")).toHaveLength(1);
});

test("a subagent started inside a script reports its output from the script's row", async () => {
  const { events } = capture("./extensions/tintinweb-pi-subagents/fixtures/foreground.json");
  const subagents = (stream: AgentStreamEvent[]) =>
    stream.flatMap((event) => (event.type === "provider_subagent" ? [event.event] : []));
  const nested = await playPiEvents(insideScript(events));
  const direct = subagents(await playPiEvents(events));
  expect(direct.length).toBeGreaterThan(0);
  const fromScript = direct.map((event) =>
    event.type === "upsert" ? Object.assign({}, event, { toolCallId: PARENT_ID }) : event,
  );
  expect(subagents(nested)).toEqual(fromScript);
  expect(timelineRows(nested).filter((row) => row.type === "tool_call")).toHaveLength(1);
});

test("rewinding past a script removes the subagents it started, at any depth", async () => {
  const { events } = capture("./extensions/tintinweb-pi-subagents/fixtures/foreground.json");
  const middle = {
    toolCallId: `${PARENT_ID}/1`,
    toolName: "delegate",
    parentToolCallId: PARENT_ID,
  };
  const pi = new FakePi();
  const logger = pino({ level: "silent" });
  const manager = new AgentManager({
    clients: {
      pi: new PiRpcAgentClient({
        logger,
        runtime: pi,
        // The manager checks that the command exists; the fake runtime never runs it.
        runtimeSettings: { command: { mode: "replace", argv: [process.execPath] } },
      }),
    },
    logger,
  });
  const agent = await manager.createAgent({ provider: "pi", cwd: process.cwd() }, undefined, {
    workspaceId: undefined,
  });
  onTestFinished(() => manager.closeAgent(agent.id));
  const session = pi.latestSession();
  const prompt = { id: "entry-1", parentId: null, text: "Run a script" };
  session.treeUserEntries = [prompt];

  const run = manager.runAgent(agent.id, prompt.text, { clientMessageId: "prompt-1" });
  await manager.waitForAgentRunStart(agent.id);
  session.finishSubmittedUserMessage(prompt);
  const script: PiAgentSessionEvent[] = [
    parentStart,
    { type: "tool_execution_start", ...middle, args: {} },
    ...madeBy(middle.toolCallId, events),
    { type: "tool_execution_end", ...middle, result: "ok", isError: false },
    parentEnd,
  ];
  for (const event of script) session.emit(event);
  session.finishTurn();
  await run;
  await vi.waitFor(async () =>
    expect(await manager.listProviderSubagents(agent.id)).toEqual([
      expect.objectContaining({ status: "completed", toolCallId: PARENT_ID }),
    ]),
  );

  await manager.rewind(agent.id, "prompt-1", "conversation");
  expect(await manager.listProviderSubagents(agent.id)).toEqual([]);
});

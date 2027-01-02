import { readFile } from "node:fs/promises";
import { materializeToolCallImages } from "../../provider-image-output.js";
import { describe, expect, it } from "vitest";

import type { AgentTimelineItem } from "../../../agent-sdk-types.js";
import { ProviderSubagentStore } from "../../../provider-subagents/store.js";
import { AgentTimeline } from "../../../timeline/index.js";
import { foldSubagentObservations, type SubagentObservation } from "./observation.js";
import type { ClaudeReplayEntry } from "./replay-source.js";
import {
  parseClaudeWorkflowRun,
  prepareReplayWorkflows,
  type ClaudeWorkflowParentEntry,
  type ClaudeWorkflowRun,
} from "./workflow-replay-source.js";
import { isolatePaseoHome } from "../../../../../test-utils/isolated-paseo-home.js";

isolatePaseoHome();

async function observeReplayWorkflows(input: {
  workflows: readonly ClaudeWorkflowRun[];
  parentEntries: Iterable<ClaudeWorkflowParentEntry> | AsyncIterable<ClaudeWorkflowParentEntry>;
  entriesByRunId?: ReadonlyMap<
    string,
    Iterable<ClaudeReplayEntry> | AsyncIterable<ClaudeReplayEntry>
  >;
  convertEntry?: (entry: ClaudeReplayEntry) => AgentTimelineItem[] | Promise<AgentTimelineItem[]>;
}): Promise<SubagentObservation[]> {
  const prepared = await prepareReplayWorkflows(input);
  const observations: SubagentObservation[] = [];
  for await (const observation of prepared.stream(input.convertEntry)) {
    observations.push(observation);
  }
  return observations;
}

const TOOL_CALL_ID = "toolu_01XskpjeASyuFyXC5qsLHYps";
const RUN_ID = "wf_4a0af4f7-f56";

function parentEntries(
  resultContent: unknown = `Workflow launched in background.\nRun ID: ${RUN_ID}`,
): ClaudeWorkflowParentEntry[] {
  return [
    {
      message: {
        content: [{ type: "tool_use", id: TOOL_CALL_ID, name: "Workflow", input: {} }],
      },
    },
    {
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: TOOL_CALL_ID,
            content: resultContent,
          },
        ],
      },
    },
  ];
}

describe("Claude workflow replay", () => {
  it("skips parent history when there are no workflow summaries", async () => {
    const entries = {
      [Symbol.iterator](): Iterator<ClaudeWorkflowParentEntry> {
        throw new Error("parent history must not be read");
      },
    };
    await expect(
      observeReplayWorkflows({ workflows: [], parentEntries: entries }),
    ).resolves.toEqual([]);
  });

  it("links workflow results from a single traversal, including results before their calls", async () => {
    const [call, result] = parentEntries();
    const entries = (async function* () {
      yield result!;
      yield call!;
    })();
    const observations = await observeReplayWorkflows({
      workflows: [{ runId: RUN_ID, status: "completed" }],
      parentEntries: entries,
    });
    expect(observations).toEqual([
      { kind: "declared", id: TOOL_CALL_ID, toolCallId: TOOL_CALL_ID, title: "Workflow" },
      { kind: "subtitle", id: TOOL_CALL_ID, subtitle: "Workflow" },
      { kind: "status", id: TOOL_CALL_ID, status: "completed" },
    ]);
  });

  it("parses the persisted run summary observed from Claude Code 2.1.220", async () => {
    expect(
      parseClaudeWorkflowRun(
        JSON.stringify({
          runId: RUN_ID,
          timestamp: "2026-08-06T08:04:46.347Z",
          summary: "Runs one deterministic child and returns its structured result",
          workflowName: "paseo-workflow-one-child",
          status: "completed",
          startTime: 1786003484150,
          defaultModel: "claude-sonnet-5",
          totalTokens: 20_417,
          workflowProgress: [{ type: "workflow_phase", title: "Inspect" }],
        }),
      ),
    ).toEqual({
      runId: RUN_ID,
      timestamp: "2026-08-06T08:04:46.347Z",
      summary: "Runs one deterministic child and returns its structured result",
      workflowName: "paseo-workflow-one-child",
      status: "completed",
      startTime: 1786003484150,
      defaultModel: "claude-sonnet-5",
      totalTokens: 20_417,
    });
  });

  it("rebuilds the same generic completed descriptor through the parent Workflow call", async () => {
    const observations = await observeReplayWorkflows({
      workflows: [
        {
          runId: RUN_ID,
          summary: "Runs one deterministic child and returns its structured result",
          status: "completed",
          startTime: 1786003484150,
          defaultModel: "claude-sonnet-5",
          totalTokens: 20_417,
        },
      ],
      parentEntries: parentEntries(),
    });
    const store = new ProviderSubagentStore(new AgentTimeline());
    for (const event of foldSubagentObservations(observations)) {
      await store.apply("parent", "claude", event);
    }

    expect(await store.get("parent", TOOL_CALL_ID)).toMatchObject({
      id: TOOL_CALL_ID,
      title: "Workflow",
      description: "Runs one deterministic child and returns its structured result",
      subtitle: "Workflow · Sonnet 5 · 20.4k tokens",
      status: "completed",
      toolCallId: TOOL_CALL_ID,
    });
  });

  it("rebuilds a workflow when Claude persists its result as structured text blocks", async () => {
    const observations = await observeReplayWorkflows({
      workflows: [{ runId: RUN_ID, summary: "Structured result workflow", status: "completed" }],
      parentEntries: parentEntries([
        {
          type: "text",
          text: `Workflow launched in background.\nRun ID: ${RUN_ID}`,
        },
      ]),
    });
    const store = new ProviderSubagentStore(new AgentTimeline());
    for (const event of foldSubagentObservations(observations)) {
      await store.apply("parent", "claude", event);
    }

    expect(await store.get("parent", TOOL_CALL_ID)).toMatchObject({
      id: TOOL_CALL_ID,
      title: "Workflow",
      description: "Structured result workflow",
      status: "completed",
    });
  });

  it("replays the workflow result without exposing its script or child prompt", async () => {
    const workflow = parseClaudeWorkflowRun(
      JSON.stringify({
        runId: RUN_ID,
        summary: "Inspect Paseo",
        status: "completed",
        result: { report: "What Paseo is\nA local-first coding-agent environment." },
        script: "SECRET WORKFLOW SOURCE",
        workflowProgress: [{ promptPreview: "SECRET CHILD PROMPT" }],
      }),
    );
    expect(workflow).not.toBeNull();
    if (!workflow) throw new Error("expected workflow");

    const observations = await observeReplayWorkflows({
      workflows: [workflow],
      parentEntries: parentEntries(),
    });

    expect(observations).toContainEqual({
      kind: "timeline",
      id: TOOL_CALL_ID,
      item: {
        type: "assistant_message",
        text: "What Paseo is\nA local-first coding-agent environment.",
      },
    });
    expect(JSON.stringify(observations)).not.toContain("SECRET WORKFLOW SOURCE");
    expect(JSON.stringify(observations)).not.toContain("SECRET CHILD PROMPT");
  });

  it("does not duplicate a result already present in the child transcript", async () => {
    const report = "What Paseo is\nA local-first coding-agent environment.";
    const observations = await observeReplayWorkflows({
      workflows: [
        { runId: RUN_ID, summary: "Inspect Paseo", status: "completed", result: { report } },
      ],
      parentEntries: parentEntries(),
      entriesByRunId: new Map([[RUN_ID, [{} as never]]]),
      convertEntry: () => [{ type: "assistant_message", text: report }],
    });

    expect(
      observations.filter(
        (observation) =>
          observation.kind === "timeline" &&
          observation.item.type === "assistant_message" &&
          observation.item.text === report,
      ),
    ).toHaveLength(1);
  });

  it("fails a nonterminal persisted run because its former runtime cannot update it", async () => {
    const observations = await observeReplayWorkflows({
      workflows: [{ runId: RUN_ID, summary: "Interrupted workflow", status: "running" }],
      parentEntries: parentEntries(),
    });

    expect(observations.at(-1)).toMatchObject({
      kind: "status",
      id: TOOL_CALL_ID,
      status: "failed",
    });
  });

  it("drops a run that no parent Workflow tool call declared", async () => {
    expect(
      await observeReplayWorkflows({
        workflows: [{ runId: RUN_ID, status: "completed" }],
        parentEntries: [],
      }),
    ).toEqual([]);
  });

  it.each(["", "not json", "[]", '{"status":"completed"}'])(
    "ignores malformed persisted content %j",
    (contents) => {
      expect(parseClaudeWorkflowRun(contents)).toBeNull();
    },
  );
});

it("awaits image materialization before publishing replay observations", async () => {
  const bytes = Buffer.from("async replay image fixture");
  const convertEntry = async () => {
    const images = await materializeToolCallImages([
      { data: bytes.toString("base64"), mimeType: "image/png" },
    ]);
    return [
      {
        type: "tool_call" as const,
        callId: "call_replay_img",
        name: "screenshot",
        status: "completed" as const,
        detail: { type: "unknown" as const, input: {}, output: null },
        error: null,
        ...(images ? { images } : {}),
      },
    ];
  };
  const observations = await observeReplayWorkflows({
    workflows: [{ runId: RUN_ID, status: "completed" }],
    parentEntries: parentEntries(),
    entriesByRunId: new Map([[RUN_ID, [{ type: "assistant", message: { content: [] } }]]]),
    convertEntry,
  });
  const toolCall = observations.find(
    (observation) => observation.kind === "timeline" && observation.item.type === "tool_call",
  );
  if (!toolCall || toolCall.kind !== "timeline" || toolCall.item.type !== "tool_call")
    throw new Error("Expected replay tool call image");
  const source = toolCall.item.images?.[0]?.source;
  expect(source).toBeTruthy();
  expect(await readFile(source!)).toEqual(bytes);
});

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  materializeProviderImage,
  renderProviderImageOutputAsAssistantMarkdown,
} from "../../provider-image-output.js";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";

import {
  ProviderSubagentStore,
  type ProviderSubagentDescriptor,
} from "../../../provider-subagents/store.js";
import { AgentTimeline } from "../../../timeline/index.js";
import { ClaudeTaskProtocolSource } from "./live-source.js";
import { foldSubagentObservations, type SubagentObservation } from "./observation.js";
import {
  observeReplaySubagents,
  parseClaudeSubagentMeta,
  type ClaudeReplayEntry,
  type ClaudeReplayParentFacts,
} from "./replay-source.js";
import { isolatePaseoHome } from "../../../../../test-utils/isolated-paseo-home.js";

isolatePaseoHome();

const TOOL_USE_ID = "toolu_01DgLoPMW9";
const AGENT_ID = "a1730a6215e1f5cf6";

function emptyParent(): ClaudeReplayParentFacts {
  return { toolCalls: new Map(), linksByAgentId: new Map(), outcomesByToolCallId: new Map() };
}

function parentWithTaskCall(failed = false): ClaudeReplayParentFacts {
  return {
    toolCalls: new Map([
      [
        TOOL_USE_ID,
        { title: "general-purpose", description: "Summarize hover and unistyles docs" },
      ],
    ]),
    linksByAgentId: new Map(),
    outcomesByToolCallId: new Map([[TOOL_USE_ID, { status: failed ? "failed" : "completed" }]]),
  };
}

async function applyToStore(
  observations: SubagentObservation[],
): Promise<ProviderSubagentDescriptor | null> {
  const store = new ProviderSubagentStore(new AgentTimeline());
  let descriptor: ProviderSubagentDescriptor | null = null;
  for (const event of foldSubagentObservations(observations)) {
    const applied = await store.apply("parent", "claude", event);
    if (applied.type === "upsert") descriptor = applied.subagent;
  }
  return descriptor;
}

describe("parseClaudeSubagentMeta", () => {
  it("reads the real sidecar shape", async () => {
    expect(
      parseClaudeSubagentMeta(
        '{"agentType":"general-purpose","description":"Reply banana","toolUseId":"toolu_013i","spawnDepth":1}',
      ),
    ).toEqual({
      agentType: "general-purpose",
      description: "Reply banana",
      toolUseId: "toolu_013i",
      spawnDepth: 1,
    });
  });

  it.each([
    ["truncated json", '{"agentType":"Explore"'],
    ["not json at all", "agentType: Explore"],
    ["empty", ""],
    ["a json array", "[1,2,3]"],
    ["an object with no known fields", '{"unrelated":true}'],
  ])("treats %s as absent rather than throwing", (_label, contents) => {
    expect(parseClaudeSubagentMeta(contents)).toBeNull();
  });

  it("keeps the good fields when one field has the wrong type", async () => {
    expect(parseClaudeSubagentMeta('{"agentType":"Explore","toolUseId":42}')).toEqual({
      agentType: "Explore",
      description: undefined,
      toolUseId: undefined,
      spawnDepth: undefined,
    });
  });
});

describe("observeReplaySubagents", () => {
  it("restores a resumed child on its original row after consuming async history", async () => {
    async function* entries(): AsyncGenerator<ClaudeReplayEntry> {
      yield { type: "assistant", message: { model: "claude-opus-5" } };
      yield {
        type: "assistant",
        effort: "high",
        message: { model: "claude-sonnet-5", usage: { input_tokens: 10, output_tokens: 2 } },
      };
    }
    const replay = await observeReplaySubagents({
      subagents: [{ agentId: AGENT_ID, meta: { toolUseId: TOOL_USE_ID }, entries: entries() }],
      parent: parentWithTaskCall(),
      convertEntry: async () => [],
    });
    expect(replay.restored).toEqual([
      {
        taskId: AGENT_ID,
        id: TOOL_USE_ID,
        presentation: {
          title: "general-purpose",
          model: "claude-sonnet-5",
          effort: "high",
          usage: { totalTokens: 12 },
        },
      },
    ]);
    const live = new ClaudeTaskProtocolSource();
    live.restore(replay.restored);
    expect(
      live.observe({
        type: "system",
        subtype: "task_started",
        task_id: AGENT_ID,
        tool_use_id: "resumed-tool",
        description: "Resume the captured task",
        task_type: "local_agent",
        is_backgrounded: true,
        uuid: "00000000-0000-0000-0000-000000000000",
        session_id: "reopened-session",
      }),
    ).toEqual([{ kind: "status", id: TOOL_USE_ID, status: "running" }]);
    expect(live.resolveSubagentId("resumed-tool")).toBe(TOOL_USE_ID);
  });

  it("links a subagent to its Task call through meta.toolUseId", async () => {
    const observations = (
      await observeReplaySubagents({
        subagents: [{ agentId: AGENT_ID, meta: { toolUseId: TOOL_USE_ID }, entries: [] }],
        parent: parentWithTaskCall(),
        convertEntry: () => [],
      })
    ).observations;

    expect(observations[0]).toMatchObject({
      kind: "declared",
      id: TOOL_USE_ID,
      toolCallId: TOOL_USE_ID,
      title: "general-purpose",
      description: "Summarize hover and unistyles docs",
    });
  });

  it("replays descendants beneath the sidechain that declared their Task", async () => {
    const nestedToolUseId = "toolu_012rzYnFZA";
    const observations = (
      await observeReplaySubagents({
        subagents: [
          {
            agentId: AGENT_ID,
            meta: { toolUseId: TOOL_USE_ID, spawnDepth: 1 },
            entries: [],
            parentFacts: {
              toolCalls: new Map([
                [nestedToolUseId, { title: "Explore", description: "Nested audit" }],
              ]),
              linksByAgentId: new Map(),
              outcomesByToolCallId: new Map([[nestedToolUseId, { status: "completed" }]]),
            },
          },
          {
            agentId: "a6acb4b898",
            meta: { toolUseId: nestedToolUseId, agentType: "Explore", spawnDepth: 2 },
            entries: [],
          },
        ],
        parent: parentWithTaskCall(),
        convertEntry: () => [],
      })
    ).observations;

    expect(observations).toContainEqual(
      expect.objectContaining({
        kind: "declared",
        id: nestedToolUseId,
        parentSubagentId: TOOL_USE_ID,
      }),
    );
  });

  it("keeps a subagent recorded before spawnDepth existed", async () => {
    const observations = (
      await observeReplaySubagents({
        subagents: [{ agentId: AGENT_ID, meta: { toolUseId: TOOL_USE_ID }, entries: [] }],
        parent: parentWithTaskCall(),
        convertEntry: () => [],
      })
    ).observations;

    expect(observations[0]).toMatchObject({ kind: "declared", id: TOOL_USE_ID });
  });

  it("drops a meta-linked subagent when the parent never declared its Task", async () => {
    const observations = (
      await observeReplaySubagents({
        subagents: [
          {
            agentId: AGENT_ID,
            meta: { toolUseId: TOOL_USE_ID, agentType: "Explore", description: "Find the code" },
            entries: [],
          },
        ],
        parent: emptyParent(),
        convertEntry: () => [],
      })
    ).observations;

    expect(observations).toEqual([]);
  });

  it("falls back to the scraped link when there is no meta file", async () => {
    const parent: ClaudeReplayParentFacts = {
      toolCalls: new Map([[TOOL_USE_ID, { title: "Explore" }]]),
      linksByAgentId: new Map([[AGENT_ID, { toolCallId: TOOL_USE_ID }]]),
      outcomesByToolCallId: new Map([[TOOL_USE_ID, { status: "completed" }]]),
    };

    const [declared, ...rest] = (
      await observeReplaySubagents({
        subagents: [{ agentId: AGENT_ID, meta: null, entries: [] }],
        parent,
        convertEntry: () => [],
      })
    ).observations;

    expect(declared).toMatchObject({ id: TOOL_USE_ID, toolCallId: TOOL_USE_ID, title: "Explore" });
    expect(rest.at(-1)).toMatchObject({ kind: "status", status: "completed" });
  });

  it("drops an unlinkable subagent", async () => {
    const observations = (
      await observeReplaySubagents({
        subagents: [{ agentId: AGENT_ID, meta: null, entries: [] }],
        parent: emptyParent(),
        convertEntry: () => [],
      })
    ).observations;
    expect(observations).toEqual([]);
  });

  it("drops a terminal subagent the parent has no Task call for", async () => {
    // A legacy grandchild: its toolUseId names a Task call made inside a sibling's transcript, so
    // no tool_result for it can ever reach the parent. Left running, it never stops.
    const descriptor = await applyToStore(
      (
        await observeReplaySubagents({
          subagents: [
            {
              agentId: AGENT_ID,
              meta: { toolUseId: TOOL_USE_ID },
              entries: [
                {
                  type: "assistant",
                  timestamp: "2026-07-31T03:41:00.000Z",
                  message: { stop_reason: "end_turn" },
                },
              ],
            },
          ],
          parent: emptyParent(),
          convertEntry: () => [],
        })
      ).observations,
    );

    expect(descriptor).toBeNull();
  });

  it("drops a terminal skill-spawned subagent that has no link at all", async () => {
    // A /code-review run: no Task tool_use exists to name it, so its sidecar carries only
    // agentType and its id appears nowhere in the parent transcript.
    const descriptor = await applyToStore(
      (
        await observeReplaySubagents({
          subagents: [
            {
              agentId: AGENT_ID,
              meta: { agentType: "general-purpose" },
              entries: [
                {
                  type: "assistant",
                  timestamp: "2026-07-31T03:41:00.000Z",
                  message: { stop_reason: "end_turn" },
                },
              ],
            },
          ],
          parent: emptyParent(),
          convertEntry: () => [],
        })
      ).observations,
    );

    expect(descriptor).toBeNull();
  });

  it("reports a scraped link's failure as failed", async () => {
    const descriptor = await applyToStore(
      (
        await observeReplaySubagents({
          subagents: [{ agentId: AGENT_ID, meta: null, entries: [] }],
          parent: {
            toolCalls: new Map([[TOOL_USE_ID, { title: "Explore" }]]),
            linksByAgentId: new Map([[AGENT_ID, { toolCallId: TOOL_USE_ID }]]),
            outcomesByToolCallId: new Map([[TOOL_USE_ID, { status: "failed" }]]),
          },
          convertEntry: () => [],
        })
      ).observations,
    );

    expect(descriptor).toMatchObject({ id: TOOL_USE_ID, status: "failed" });
  });

  it("drops a non-terminal linkless subagent", async () => {
    const observations = (
      await observeReplaySubagents({
        subagents: [
          {
            agentId: AGENT_ID,
            meta: { agentType: "general-purpose" },
            entries: [
              {
                type: "assistant",
                timestamp: "2026-07-31T03:41:00.000Z",
                message: { stop_reason: null },
              },
            ],
          },
        ],
        parent: emptyParent(),
        convertEntry: () => [],
      })
    ).observations;

    expect(observations).toEqual([]);
  });

  it("finishes a terminal Task child when the parent has not recorded its outcome", async () => {
    const descriptor = await applyToStore(
      (
        await observeReplaySubagents({
          subagents: [
            {
              agentId: AGENT_ID,
              meta: { toolUseId: TOOL_USE_ID },
              entries: [
                {
                  type: "assistant",
                  timestamp: "2026-07-31T03:41:00.000Z",
                  message: { stop_reason: "end_turn" },
                },
              ],
            },
          ],
          parent: { ...parentWithTaskCall(), outcomesByToolCallId: new Map() },
          convertEntry: () => [],
        })
      ).observations,
    );

    expect(descriptor).toMatchObject({ status: "completed" });
  });

  it("leaves a subagent with no recorded outcome running", async () => {
    const observations = (
      await observeReplaySubagents({
        subagents: [{ agentId: AGENT_ID, meta: { toolUseId: TOOL_USE_ID }, entries: [] }],
        parent: { ...parentWithTaskCall(), outcomesByToolCallId: new Map() },
        convertEntry: () => [],
      })
    ).observations;
    expect(observations.some((o) => o.kind === "status")).toBe(false);
  });

  it("reports a failed outcome as failed", async () => {
    const observations = (
      await observeReplaySubagents({
        subagents: [{ agentId: AGENT_ID, meta: { toolUseId: TOOL_USE_ID }, entries: [] }],
        parent: parentWithTaskCall(true),
        convertEntry: () => [],
      })
    ).observations;
    expect(observations.at(-1)).toMatchObject({ kind: "status", status: "failed" });
  });

  it("carries entry timestamps onto timeline observations", async () => {
    const observations = (
      await observeReplaySubagents({
        subagents: [
          {
            agentId: AGENT_ID,
            meta: { toolUseId: TOOL_USE_ID },
            entries: [{ type: "assistant", timestamp: "2026-07-26T06:27:47.034Z" }],
          },
        ],
        parent: parentWithTaskCall(),
        convertEntry: () => [{ type: "reasoning", text: "thinking" }],
      })
    ).observations;

    expect(observations.find((observation) => observation.kind === "timeline")).toMatchObject({
      kind: "timeline",
      id: TOOL_USE_ID,
      timestamp: "2026-07-26T06:27:47.034Z",
    });
  });
});

describe("replay runtime", () => {
  it("reads the model and effort off the subagent's own transcript", async () => {
    const observations = (
      await observeReplaySubagents({
        subagents: [
          {
            agentId: AGENT_ID,
            meta: { toolUseId: TOOL_USE_ID },
            entries: [{ type: "assistant", effort: "high", message: { model: "claude-opus-5" } }],
          },
        ],
        parent: parentWithTaskCall(),
        convertEntry: () => [],
      })
    ).observations;

    expect(observations.find((o) => o.kind === "subtitle")).toEqual({
      kind: "subtitle",
      id: TOOL_USE_ID,
      subtitle: "general-purpose · Opus 5 · High",
    });
  });

  it("takes the last observed values when the model changes mid-transcript", async () => {
    const observations = (
      await observeReplaySubagents({
        subagents: [
          {
            agentId: AGENT_ID,
            meta: { toolUseId: TOOL_USE_ID },
            entries: [
              { type: "assistant", effort: "high", message: { model: "claude-opus-5" } },
              { type: "assistant", effort: "low", message: { model: "claude-sonnet-5" } },
            ],
          },
        ],
        parent: parentWithTaskCall(),
        convertEntry: () => [],
      })
    ).observations;

    expect(observations.find((o) => o.kind === "subtitle")).toMatchObject({
      subtitle: "general-purpose · Sonnet 5 · Low",
    });
  });

  it("reports nothing when the transcript never names a model or effort", async () => {
    const observations = (
      await observeReplaySubagents({
        subagents: [{ agentId: AGENT_ID, meta: { toolUseId: TOOL_USE_ID }, entries: [] }],
        parent: parentWithTaskCall(),
        convertEntry: () => [],
      })
    ).observations;
    expect(observations.some((o) => o.kind === "subtitle")).toBe(false);
  });

  it("passes through a model the manifest does not know", async () => {
    // Claude Code is an Anthropic-compatible client; subagents legitimately report other models.
    const observations = (
      await observeReplaySubagents({
        subagents: [
          {
            agentId: AGENT_ID,
            meta: { toolUseId: TOOL_USE_ID },
            entries: [{ type: "assistant", message: { model: "glm-5.1" } }],
          },
        ],
        parent: parentWithTaskCall(),
        convertEntry: () => [],
      })
    ).observations;
    expect(observations.find((o) => o.kind === "subtitle")).toMatchObject({
      subtitle: "general-purpose · glm-5.1",
    });
  });
});

describe("replay usage", () => {
  async function subtitleOf(
    entries: ClaudeReplayEntry[],
  ): Promise<SubagentObservation | undefined> {
    return (
      await observeReplaySubagents({
        subagents: [{ agentId: AGENT_ID, meta: { toolUseId: TOOL_USE_ID }, entries }],
        parent: parentWithTaskCall(),
        convertEntry: () => [],
      })
    ).observations.find((observation) => observation.kind === "subtitle");
  }

  it("derives the counters Claude Code itself reports, from a real transcript's shape", async () => {
    // Shape and numbers taken from an on-disk subagent transcript. Claude Code finalizes a
    // subagent from the LAST assistant entry's usage, so the earlier, smaller turn must not win
    // and must not be added in.
    expect(
      await subtitleOf([
        {
          type: "assistant",
          timestamp: "2026-07-23T23:18:43.023Z",
          message: {
            model: "claude-opus-5",
            content: [
              { type: "tool_use", name: "Read" },
              { type: "text", text: "hi" },
            ],
            usage: {
              input_tokens: 4,
              cache_creation_input_tokens: 15_000,
              cache_read_input_tokens: 0,
              output_tokens: 120,
            },
          },
        },
        { type: "user", timestamp: "2026-07-23T23:20:00.000Z", message: { content: [] } },
        {
          type: "assistant",
          timestamp: "2026-07-23T23:49:05.068Z",
          message: {
            model: "claude-opus-5",
            content: [{ type: "tool_use", name: "Grep" }],
            usage: {
              input_tokens: 2293,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 65_024,
              output_tokens: 1376,
            },
          },
        },
      ]),
    ).toEqual({
      kind: "subtitle",
      id: TOOL_USE_ID,
      // 2293 + 0 + 65024 + 1376 — the last turn's context, matching the live path's total_tokens.
      subtitle: "general-purpose · Opus 5 · 68.7k tokens",
      timestamp: "2026-07-23T23:49:05.068Z",
    });
  });

  it("formats tokens for a child that only answered", async () => {
    expect(
      await subtitleOf([
        {
          type: "assistant",
          timestamp: "2026-07-27T16:42:14.698Z",
          message: { content: [{ type: "text", text: "done" }], usage: { input_tokens: 16_434 } },
        },
        {
          type: "user",
          timestamp: "2026-07-27T16:42:16.926Z",
          message: { content: "ignored" },
        },
      ]),
    ).toMatchObject({ subtitle: "general-purpose · 16.4k tokens" });
  });

  it("emits nothing for a transcript with no entries", async () => {
    expect(await subtitleOf([])).toBeUndefined();
  });

  it("keeps duration out of the compact subtitle", async () => {
    const observation = await subtitleOf([
      {
        type: "assistant",
        timestamp: "2026-07-27T16:42:14.698Z",
        message: { content: [], usage: { input_tokens: 10 } },
      },
    ]);
    expect(observation).toMatchObject({ subtitle: "general-purpose · 10 tokens" });
  });

  it("omits totalTokens when no entry carries a usage block", async () => {
    const observation = await subtitleOf([
      { type: "assistant", timestamp: "2026-07-27T16:42:14.698Z", message: { content: [] } },
      {
        type: "assistant",
        timestamp: "2026-07-27T16:42:20.000Z",
        message: { content: [{ type: "tool_use", name: "Bash" }], usage: "not-an-object" },
      },
    ]);
    expect(observation).toBeUndefined();
  });

  it("keeps the last usage-bearing entry when the final assistant entry has none", async () => {
    expect(
      await subtitleOf([
        {
          type: "assistant",
          timestamp: "2026-07-27T16:42:14.698Z",
          message: { content: [], usage: { input_tokens: 900, output_tokens: 100 } },
        },
        { type: "assistant", timestamp: "2026-07-27T16:42:20.000Z", message: { content: [] } },
      ]),
    ).toMatchObject({ subtitle: "general-purpose · 1k tokens" });
  });

  it("only reports counters the transcript actually shows", async () => {
    // A user-only transcript says nothing about cost: no assistant turn, so no tool count either.
    const observation = await subtitleOf([
      { type: "user", timestamp: "2026-07-27T16:42:14.698Z", message: { content: "prompt" } },
      { type: "user", timestamp: "2026-07-27T16:42:20.000Z", message: { content: "more" } },
    ]);
    expect(observation).toBeUndefined();
  });

  it("lands the complete provider-owned subtitle on the descriptor", async () => {
    const store = new ProviderSubagentStore(new AgentTimeline());
    const observations = (
      await observeReplaySubagents({
        subagents: [
          {
            agentId: AGENT_ID,
            meta: { toolUseId: TOOL_USE_ID },
            entries: [
              {
                type: "assistant",
                timestamp: "2026-07-27T16:42:14.698Z",
                message: { content: [], usage: { input_tokens: 7 } },
              },
            ],
          },
        ],
        parent: parentWithTaskCall(),
        convertEntry: () => [],
      })
    ).observations;
    for (const event of foldSubagentObservations(observations)) {
      await store.apply("parent", "claude", event);
    }

    expect((await store.get("parent", TOOL_USE_ID))?.subtitle).toBe("general-purpose · 7 tokens");
  });
});

describe("live and replay agree", () => {
  // The property the design exists to guarantee: one session, two sources, one descriptor.
  // This is inexpressible against the inference implementation, where the paths share no
  // vocabulary and each derives identity and status its own way.
  it("produces identical descriptor state from the wire and from disk", async () => {
    const live = new ClaudeTaskProtocolSource();
    const liveObservations = [
      ...live.observe({
        type: "system",
        subtype: "task_started",
        task_id: AGENT_ID,
        tool_use_id: TOOL_USE_ID,
        description: "Summarize hover and unistyles docs",
        subagent_type: "general-purpose",
        task_type: "local_agent",
      } as unknown as SDKMessage),
      ...live.observe({
        type: "system",
        subtype: "task_updated",
        task_id: AGENT_ID,
        patch: { status: "completed" },
      } as unknown as SDKMessage),
    ];

    const replayObservations = (
      await observeReplaySubagents({
        subagents: [
          {
            agentId: AGENT_ID,
            meta: {
              toolUseId: TOOL_USE_ID,
              agentType: "general-purpose",
              description: "Summarize hover and unistyles docs",
            },
            entries: [],
          },
        ],
        parent: parentWithTaskCall(),
        convertEntry: () => [],
      })
    ).observations;

    const fromWire = await applyToStore(liveObservations);
    const fromDisk = await applyToStore(replayObservations);

    const identity = (descriptor: ProviderSubagentDescriptor | null) => ({
      id: descriptor?.id,
      title: descriptor?.title,
      description: descriptor?.description,
      status: descriptor?.status,
      toolCallId: descriptor?.toolCallId,
    });

    expect(identity(fromWire)).toEqual(identity(fromDisk));
    expect(identity(fromWire)).toEqual({
      id: TOOL_USE_ID,
      title: "general-purpose",
      description: "Summarize hover and unistyles docs",
      status: "completed",
      toolCallId: TOOL_USE_ID,
    });
  });
});

it("awaits image materialization before publishing replay observations", async () => {
  const bytes = Buffer.from("async replay image fixture");
  const convertEntry = async () => {
    const item = await renderProviderImageOutputAsAssistantMarkdown(
      { data: bytes.toString("base64"), mimeType: "image/png" },
      { materialize: materializeProviderImage },
    );
    return item ? [item] : [];
  };
  const { observations } = await observeReplaySubagents({
    parent: parentWithTaskCall(),
    subagents: [
      {
        agentId: AGENT_ID,
        meta: { toolUseId: TOOL_USE_ID },
        entries: [{ type: "assistant", message: { content: [] } }],
      },
    ],
    convertEntry,
  });
  const image = observations.find(
    (observation) =>
      observation.kind === "timeline" && observation.item.type === "assistant_message",
  );
  if (!image || image.kind !== "timeline" || image.item.type !== "assistant_message")
    throw new Error("Expected replay image");
  const source = image.item.text.match(/!\[Image\]\(([^)]+)\)/)?.[1];
  expect(source).toBeTruthy();
  expect(await readFile(fileURLToPath(source!))).toEqual(bytes);
});

describe("observeReplaySubagents indexed resolution equivalence", () => {
  interface BaselineParentLink {
    id: string;
    toolCallId: string;
    status: "completed" | "failed" | "canceled" | "running" | null;
  }

  function baselineResolveParentLink(
    subagent: { agentId: string; meta: { toolUseId?: string } | null },
    parent: ClaudeReplayParentFacts,
  ): BaselineParentLink | null {
    const metaToolUseId = subagent.meta?.toolUseId?.trim();
    const toolCallId =
      metaToolUseId && parent.toolCalls.has(metaToolUseId)
        ? metaToolUseId
        : parent.linksByAgentId.get(subagent.agentId)?.toolCallId;
    if (!toolCallId || !parent.toolCalls.has(toolCallId)) return null;
    const status = parent.outcomesByToolCallId.get(toolCallId)?.status ?? null;
    return { id: toolCallId, toolCallId, status };
  }

  function baselineResolveReplayOwner(
    subagent: { agentId: string; meta: { toolUseId?: string } | null },
    rootParent: ClaudeReplayParentFacts,
    resolvedParents: ReadonlyMap<string, ClaudeReplayParentFacts>,
  ): { ownerId?: string; parent: ClaudeReplayParentFacts; link: BaselineParentLink } | null {
    const rootLink = baselineResolveParentLink(subagent, rootParent);
    if (rootLink) return { parent: rootParent, link: rootLink };
    for (const [ownerId, parent] of resolvedParents) {
      const link = baselineResolveParentLink(subagent, parent);
      if (link) return { ownerId, parent, link };
    }
    return null;
  }

  /** Reference implementation of the pre-optimization backwards-sweep algorithm. */
  async function baselineObserveReplaySubagents(input: {
    subagents: Parameters<typeof observeReplaySubagents>[0]["subagents"];
    parent: ClaudeReplayParentFacts;
    convertEntry: Parameters<typeof observeReplaySubagents>[0]["convertEntry"];
  }) {
    const observations: SubagentObservation[] = [];
    const toolOwners = new Map<string, string>();
    const restored: Array<{
      taskId: string;
      id: string;
      presentation: { title?: string };
    }> = [];
    const unresolved = [...input.subagents].sort(
      (left, right) => (left.meta?.spawnDepth ?? 1) - (right.meta?.spawnDepth ?? 1),
    );
    const resolvedParents = new Map<string, ClaudeReplayParentFacts>();

    let madeProgress = true;
    while (unresolved.length > 0 && madeProgress) {
      madeProgress = false;
      for (let index = unresolved.length - 1; index >= 0; index--) {
        const subagent = unresolved[index];
        if (!subagent) continue;
        const resolved = baselineResolveReplayOwner(subagent, input.parent, resolvedParents);
        if (!resolved) continue;
        const { ownerId, parent, link } = resolved;

        // Delegate single-subagent observation by invoking observeReplaySubagents on a 1-element
        // slice against the resolved parent, then attach parentSubagentId to match baseline.
        const single = await observeReplaySubagents({
          subagents: [{ ...subagent, parentFacts: undefined }],
          parent,
          convertEntry: input.convertEntry,
        });
        for (const obs of single.observations) {
          if (obs.kind === "declared" && ownerId) {
            observations.push({ ...obs, parentSubagentId: ownerId });
          } else {
            observations.push(obs);
          }
        }
        for (const [toolId, subId] of single.toolOwners) {
          toolOwners.set(toolId, subId);
        }
        for (const r of single.restored) {
          restored.push(r);
        }
        if (subagent.parentFacts) resolvedParents.set(link.id, subagent.parentFacts);
        unresolved.splice(index, 1);
        madeProgress = true;
      }
    }
    return { observations, toolOwners, restored };
  }

  async function expectMatchesBaseline(input: {
    subagents: Parameters<typeof observeReplaySubagents>[0]["subagents"];
    parent: ClaudeReplayParentFacts;
  }) {
    const convertEntry = () => [];
    const actual = await observeReplaySubagents({ ...input, convertEntry });
    const expected = await baselineObserveReplaySubagents({ ...input, convertEntry });
    expect(actual.observations).toEqual(expected.observations);
    expect([...actual.toolOwners.entries()]).toEqual([...expected.toolOwners.entries()]);
    expect(actual.restored).toEqual(expected.restored);
    return actual;
  }

  it("handles empty and all-ambient inputs", async () => {
    const empty = await expectMatchesBaseline({ subagents: [], parent: emptyParent() });
    expect(empty.observations).toEqual([]);
    expect(empty.restored).toEqual([]);

    const ambient = await expectMatchesBaseline({
      subagents: [
        { agentId: "amb-1", meta: { toolUseId: "missing-1", spawnDepth: 1 }, entries: [] },
        { agentId: "amb-2", meta: null, entries: [] },
      ],
      parent: emptyParent(),
    });
    expect(ambient.observations).toEqual([]);
  });

  it("matches baseline on wide fanout with mixed meta, legacy links, and ambient sidecars", async () => {
    const toolCalls = new Map<string, { title?: string; description?: string }>();
    const linksByAgentId = new Map<string, { toolCallId: string }>();
    const outcomesByToolCallId = new Map<string, { status: "completed" | "failed" }>();
    const subagents: Array<Parameters<typeof observeReplaySubagents>[0]["subagents"][number]> = [];

    for (let i = 0; i < 60; i++) {
      const toolId = `toolu_wide_${i}`;
      const agentId = `agent_wide_${i}`;
      toolCalls.set(toolId, { title: `Worker-${i}`, description: `Task ${i}` });
      outcomesByToolCallId.set(toolId, { status: i % 5 === 0 ? "failed" : "completed" });
      if (i % 3 === 0) {
        linksByAgentId.set(agentId, { toolCallId: toolId });
        subagents.push({
          agentId,
          meta: i % 6 === 0 ? null : { toolUseId: "   ", spawnDepth: 1 },
          entries: [
            {
              type: "assistant",
              message: { content: [{ type: "tool_use", id: `nested_tool_${i}` }] },
            },
          ],
        });
      } else {
        subagents.push({
          agentId,
          meta: { toolUseId: i % 4 === 0 ? `  ${toolId}  ` : toolId, spawnDepth: 1 },
          entries: [
            {
              type: "assistant",
              message: { content: [{ type: "tool_use", id: `nested_tool_${i}` }] },
            },
          ],
        });
      }
      if (i % 4 === 0) {
        subagents.push({
          agentId: `ambient_${i}`,
          meta: { toolUseId: `unlinked_${i}`, spawnDepth: (i % 3) + 1 },
          entries: [],
        });
      }
    }

    const result = await expectMatchesBaseline({
      subagents,
      parent: { toolCalls, linksByAgentId, outcomesByToolCallId },
    });
    expect(result.restored).toHaveLength(60);
    expect(result.toolOwners.size).toBe(60);
  });

  it("matches baseline on deep multi-level chains with out-of-order and inverted spawnDepth", async () => {
    const depth = 20;
    const rootParent: ClaudeReplayParentFacts = {
      toolCalls: new Map([["toolu_chain_0", { title: "Level-0" }]]),
      linksByAgentId: new Map(),
      outcomesByToolCallId: new Map([["toolu_chain_0", { status: "completed" }]]),
    };

    const nodes: Array<Parameters<typeof observeReplaySubagents>[0]["subagents"][number]> = [];
    for (let level = 0; level < depth; level++) {
      const toolId = `toolu_chain_${level}`;
      const nextToolId = `toolu_chain_${level + 1}`;
      // Deliberately mix normal, missing, and inverted spawnDepths to exercise both
      // same-pass (childPos < currentPos) and next-pass (childPos > currentPos) unlocking.
      let spawnDepth: number | undefined;
      if (level % 4 === 0) {
        spawnDepth = depth - level;
      } else if (level % 3 !== 0) {
        spawnDepth = level + 1;
      }
      nodes.push({
        agentId: `agent_chain_${level}`,
        meta: { toolUseId: toolId, ...(spawnDepth !== undefined ? { spawnDepth } : {}) },
        entries: [],
        parentFacts:
          level < depth - 1
            ? {
                toolCalls: new Map([[nextToolId, { title: `Level-${level + 1}` }]]),
                linksByAgentId: new Map(),
                outcomesByToolCallId: new Map([[nextToolId, { status: "completed" }]]),
              }
            : undefined,
      });
    }

    // Add an orphan chain whose root is ambient (must be completely dropped).
    nodes.push(
      {
        agentId: "orphan_0",
        meta: { toolUseId: "toolu_orphan_0", spawnDepth: 1 },
        entries: [],
        parentFacts: {
          toolCalls: new Map([["toolu_orphan_1", { title: "Orphan-1" }]]),
          linksByAgentId: new Map(),
          outcomesByToolCallId: new Map(),
        },
      },
      {
        agentId: "orphan_1",
        meta: { toolUseId: "toolu_orphan_1", spawnDepth: 2 },
        entries: [],
      },
    );

    // Deterministic permutation so children appear before parents in input order.
    const shuffled = nodes.toReversed();
    const result = await expectMatchesBaseline({ subagents: shuffled, parent: rootParent });
    expect(result.restored).toHaveLength(depth);
    expect(result.restored.some((r) => r.taskId.startsWith("orphan_"))).toBe(false);
  });

  it("preserves exact tie-breaking for duplicate and ambiguous parent links", async () => {
    const rootParent: ClaudeReplayParentFacts = {
      toolCalls: new Map([
        ["toolu_p1", { title: "P1" }],
        ["toolu_p2", { title: "P2" }],
        ["toolu_root_wins", { title: "RootWins" }],
      ]),
      linksByAgentId: new Map(),
      outcomesByToolCallId: new Map(),
    };

    // P2 has higher index in sorted order (same spawnDepth=1), so P2 resolves BEFORE P1.
    // P2 links child_ambiguous via legacy linksByAgentId; P1 links it via meta.toolUseId.
    // Because P2 enters resolvedParents first, P2 MUST win!
    // Also P2 has a dangling linksByAgentId entry whose toolCallId is NOT in toolCalls (must be ignored).
    const subagents: Array<Parameters<typeof observeReplaySubagents>[0]["subagents"][number]> = [
      {
        agentId: "agent_p1",
        meta: { toolUseId: "toolu_p1", spawnDepth: 1 },
        entries: [],
        parentFacts: {
          toolCalls: new Map([
            ["toolu_shared", { title: "From-P1" }],
            ["toolu_meta_link", { title: "Meta-From-P1" }],
            ["toolu_root_wins", { title: "Shadow-Root" }],
            ["toolu_dangling_fallback", { title: "Valid-Fallback-P1" }],
          ]),
          linksByAgentId: new Map([["agent_dangling", { toolCallId: "toolu_dangling_fallback" }]]),
          outcomesByToolCallId: new Map(),
        },
      },
      {
        agentId: "agent_p2",
        meta: { toolUseId: "toolu_p2", spawnDepth: 1 },
        entries: [],
        parentFacts: {
          toolCalls: new Map([
            ["toolu_shared", { title: "From-P2" }],
            ["toolu_legacy_link", { title: "Legacy-From-P2" }],
          ]),
          linksByAgentId: new Map([
            ["agent_ambiguous", { toolCallId: "toolu_legacy_link" }],
            ["agent_dangling", { toolCallId: "toolu_not_in_tool_calls" }],
          ]),
          outcomesByToolCallId: new Map(),
        },
      },
      {
        agentId: "agent_shared_child",
        meta: { toolUseId: "toolu_shared", spawnDepth: 2 },
        entries: [],
      },
      {
        agentId: "agent_ambiguous",
        meta: { toolUseId: "toolu_meta_link", spawnDepth: 2 },
        entries: [],
      },
      {
        agentId: "agent_root_wins",
        meta: { toolUseId: "toolu_root_wins", spawnDepth: 2 },
        entries: [],
      },
      {
        agentId: "agent_dangling",
        meta: null,
        entries: [],
      },
    ];

    const result = await expectMatchesBaseline({ subagents, parent: rootParent });
    const declared = result.observations.filter((o) => o.kind === "declared");
    expect(declared.find((d) => d.id === "toolu_shared")).toMatchObject({
      parentSubagentId: "toolu_p2",
      title: "From-P2",
    });
    expect(declared.find((d) => d.id === "toolu_legacy_link")).toMatchObject({
      parentSubagentId: "toolu_p2",
      title: "Legacy-From-P2",
    });
    expect(declared.find((d) => d.id === "toolu_root_wins")).toMatchObject({
      title: "RootWins",
    });
    expect(declared.find((d) => d.id === "toolu_root_wins")?.parentSubagentId).toBeUndefined();
    expect(declared.find((d) => d.id === "toolu_dangling_fallback")).toMatchObject({
      parentSubagentId: "toolu_p1",
      title: "Valid-Fallback-P1",
    });
  });

  it("matches baseline when a duplicate ownerId overwrites parentFacts and removes a toolCall", async () => {
    const rootParent: ClaudeReplayParentFacts = {
      toolCalls: new Map([["toolu_dup", { title: "Dup" }]]),
      linksByAgentId: new Map(),
      outcomesByToolCallId: new Map(),
    };

    // Sorted order (all depth 1 except child_c at depth 2 and helper_d at depth 2):
    // index 0: dup_b (resolves SECOND in pass 1, overwrites toolu_dup's parentFacts, removing toolu_c and adding toolu_d)
    // index 1: dup_a (resolves FIRST in pass 1, advertises toolu_c)
    // index 2: helper_d (resolved in pass 2 by toolu_d, advertises toolu_c)
    // index 3: child_c (visited first in pass 2 -> cannot resolve yet because dup_b removed toolu_c; resolves in pass 3 via helper_d!)
    const subagents: Array<Parameters<typeof observeReplaySubagents>[0]["subagents"][number]> = [
      {
        agentId: "dup_b",
        meta: { toolUseId: "toolu_dup", spawnDepth: 1 },
        entries: [],
        parentFacts: {
          toolCalls: new Map([["toolu_d", { title: "HelperD" }]]),
          linksByAgentId: new Map(),
          outcomesByToolCallId: new Map(),
        },
      },
      {
        agentId: "dup_a",
        meta: { toolUseId: "toolu_dup", spawnDepth: 1 },
        entries: [],
        parentFacts: {
          toolCalls: new Map([["toolu_c", { title: "StaleC" }]]),
          linksByAgentId: new Map(),
          outcomesByToolCallId: new Map(),
        },
      },
      {
        agentId: "helper_d",
        meta: { toolUseId: "toolu_d", spawnDepth: 2 },
        entries: [],
        parentFacts: {
          toolCalls: new Map([["toolu_c", { title: "FreshC" }]]),
          linksByAgentId: new Map(),
          outcomesByToolCallId: new Map(),
        },
      },
      {
        agentId: "child_c",
        meta: { toolUseId: "toolu_c", spawnDepth: 2 },
        entries: [],
      },
    ];

    const result = await expectMatchesBaseline({ subagents, parent: rootParent });
    const childC = result.observations.find((o) => o.kind === "declared" && o.id === "toolu_c");
    expect(childC).toMatchObject({ parentSubagentId: "toolu_d", title: "FreshC" });
  });
});

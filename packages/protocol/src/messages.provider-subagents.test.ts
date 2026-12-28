import { describe, expect, test } from "vitest";
import { SessionInboundMessageSchema, SessionOutboundMessageSchema } from "./messages.js";

describe("provider subagent protocol", () => {
  test("accepts a scoped timeline request and structured live update", () => {
    expect(
      SessionInboundMessageSchema.parse({
        type: "agent.provider_subagents.timeline.get.request",
        parentAgentId: "parent-1",
        subagentId: "child-1",
        requestId: "request-1",
      }),
    ).toMatchObject({ parentAgentId: "parent-1", subagentId: "child-1" });

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.provider_subagents.update",
        payload: {
          kind: "timeline",
          parentAgentId: "parent-1",
          subagentId: "child-1",
          provider: "claude",
          epoch: "epoch-1",
          seq: 4,
          timestamp: "2026-07-12T10:00:00.000Z",
          item: { type: "assistant_message", text: "Found it." },
        },
      }),
    ).toMatchObject({
      payload: {
        kind: "timeline",
        parentAgentId: "parent-1",
        subagentId: "child-1",
        seq: 4,
      },
    });
  });

  test("accepts a provider child working directory while remaining compatible when absent", () => {
    const descriptor = {
      id: "child-1",
      parentAgentId: "parent-1",
      provider: "opencode",
      title: "Explore",
      description: null,
      status: "running",
      createdAt: "2026-07-12T10:00:00.000Z",
      updatedAt: "2026-07-12T10:00:00.000Z",
      toolCallId: null,
    };

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.provider_subagents.list.response",
        payload: {
          requestId: "request-1",
          parentAgentId: "parent-1",
          subagents: [{ ...descriptor, cwd: "/workspace/child" }],
          error: null,
        },
      }),
    ).toMatchObject({ payload: { subagents: [{ cwd: "/workspace/child" }] } });

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.provider_subagents.list.response",
        payload: {
          requestId: "request-2",
          parentAgentId: "parent-1",
          subagents: [descriptor],
          error: null,
        },
      }),
    ).toMatchObject({ payload: { subagents: [{ id: "child-1" }] } });
  });

  test("accepts provider subagent archive request/response, includeArchived, and timeline descriptor", () => {
    expect(
      SessionInboundMessageSchema.parse({
        type: "agent.provider_subagents.list.request",
        parentAgentId: "parent-1",
        requestId: "req-list",
        includeArchived: true,
      }),
    ).toMatchObject({ includeArchived: true });

    expect(
      SessionInboundMessageSchema.parse({
        type: "agent.provider_subagents.archive.request",
        parentAgentId: "parent-1",
        subagentIds: ["child-1"],
        parentSubagentId: null,
        requestId: "req-archive",
      }),
    ).toMatchObject({
      parentAgentId: "parent-1",
      subagentIds: ["child-1"],
      parentSubagentId: null,
    });

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.provider_subagents.archive.response",
        payload: {
          requestId: "req-archive",
          parentAgentId: "parent-1",
          archived: [{ subagentId: "child-1", archivedAt: "2026-12-16T00:00:00.000Z" }],
          skippedIds: ["child-2"],
          error: null,
        },
      }),
    ).toMatchObject({
      payload: {
        archived: [{ subagentId: "child-1", archivedAt: "2026-12-16T00:00:00.000Z" }],
        skippedIds: ["child-2"],
      },
    });

    const descriptor = {
      id: "child-1",
      parentAgentId: "parent-1",
      provider: "claude",
      title: "Explore",
      description: null,
      status: "completed",
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:01:00.000Z",
      toolCallId: null,
      archivedAt: "2026-12-16T00:02:00.000Z",
    };

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.provider_subagents.timeline.get.response",
        payload: {
          requestId: "req-tl",
          parentAgentId: "parent-1",
          subagentId: "child-1",
          provider: "claude",
          direction: "tail",
          epoch: "e1",
          reset: false,
          staleCursor: false,
          gap: false,
          window: { minSeq: 0, maxSeq: 0, nextSeq: 1 },
          hasOlder: false,
          hasNewer: false,
          descriptor,
          rows: [],
          error: null,
        },
      }),
    ).toMatchObject({
      payload: { descriptor: { id: "child-1", archivedAt: "2026-12-16T00:02:00.000Z" } },
    });
  });
});

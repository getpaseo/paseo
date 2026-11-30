import { describe, expect, test } from "vitest";

import {
  AgentQueueResource,
  QueuedAgentMessagePayloadSchema,
  QueuedMessageSenderSchema,
  SendAgentMessageResponseMessageSchema,
  ServerInfoStatusPayloadSchema,
  SessionEventSubscriptionSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
} from "./messages.js";

const USER_ITEM = {
  id: "msg-1",
  seq: 1,
  enqueuedAt: "2026-11-30T08:00:00.000Z",
  text: "Follow up on the build",
  sender: { kind: "user" as const },
  held: false,
  state: "queued" as const,
};

const AGENT_ITEM = {
  id: "msg-2",
  seq: 2,
  enqueuedAt: "2026-11-30T08:00:01.000Z",
  text: "Worker finished",
  attachments: [
    {
      type: "uploaded_file" as const,
      id: "up-1",
      fileName: "shot.png",
      mimeType: "image/png",
      size: 123,
      path: "/tmp/uploads/up-1/shot.png",
      role: "image" as const,
    },
  ],
  sender: {
    kind: "agent_message" as const,
    agentId: "agent-worker",
    serverId: "server-1",
    title: "Worker",
  },
  held: true,
  state: "dispatching" as const,
};

describe("agent message queue protocol", () => {
  test("parses all queued message sender variants and payloads", () => {
    for (const sender of [
      { kind: "user" },
      { kind: "agent_message", agentId: "agent-1", serverId: "srv-1", title: "Worker" },
      { kind: "agent_notification", agentId: "agent-2", event: "finished" },
      { kind: "change_request_update", url: "https://github.com/org/repo/pull/42" },
    ]) {
      expect(QueuedMessageSenderSchema.parse(sender)).toEqual(sender);
    }

    expect(QueuedAgentMessagePayloadSchema.parse(USER_ITEM)).toEqual(USER_ITEM);
    expect(QueuedAgentMessagePayloadSchema.parse(AGENT_ITEM)).toEqual(AGENT_ITEM);
  });

  test("accepts queue list, withdraw, and promote requests and responses", () => {
    expect(
      SessionInboundMessageSchema.parse({
        type: "agent.queue.list.request",
        agentId: "agent-1",
        requestId: "req-list",
        subscribe: {},
        sync: { generation: "gen-1", afterSeq: 2 },
      }),
    ).toMatchObject({
      agentId: "agent-1",
      requestId: "req-list",
      subscribe: {},
      sync: { generation: "gen-1", afterSeq: 2 },
    });

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.queue.list.response",
        payload: {
          requestId: "req-list",
          subscriptionId: "sub-1",
          agentId: "agent-1",
          sync: { mode: "snapshot", generation: "gen-1", seq: 3 },
          data: { held: false, items: [USER_ITEM, AGENT_ITEM] },
          error: null,
        },
      }),
    ).toMatchObject({
      payload: {
        sync: { mode: "snapshot", generation: "gen-1", seq: 3 },
        data: { held: false, items: [USER_ITEM, AGENT_ITEM] },
      },
    });

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.queue.list.response",
        payload: {
          requestId: "req-unchanged",
          subscriptionId: "sub-1",
          agentId: "agent-1",
          sync: { mode: "unchanged", generation: "gen-1", seq: 3 },
          error: null,
        },
      }),
    ).toMatchObject({
      payload: {
        sync: { mode: "unchanged", generation: "gen-1", seq: 3 },
        error: null,
      },
    });

    expect(
      SessionInboundMessageSchema.parse({
        type: "agent.queue.withdraw.request",
        agentId: "agent-1",
        messageId: "msg-1",
        requestId: "req-withdraw",
      }),
    ).toMatchObject({ agentId: "agent-1", messageId: "msg-1", requestId: "req-withdraw" });

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.queue.withdraw.response",
        payload: {
          requestId: "req-withdraw",
          agentId: "agent-1",
          messageId: "msg-1",
          withdrawn: true,
          item: USER_ITEM,
          reason: null,
          error: null,
        },
      }),
    ).toMatchObject({ payload: { withdrawn: true, item: USER_ITEM } });

    for (const reason of ["not_found", "already_dispatching"] as const) {
      expect(
        SessionOutboundMessageSchema.parse({
          type: "agent.queue.withdraw.response",
          payload: {
            requestId: "req-withdraw",
            agentId: "agent-1",
            messageId: "msg-1",
            withdrawn: false,
            item: null,
            reason,
            error: null,
          },
        }),
      ).toMatchObject({ payload: { withdrawn: false, reason } });
    }

    expect(
      SessionInboundMessageSchema.parse({
        type: "agent.queue.promote.request",
        agentId: "agent-1",
        messageId: "msg-1",
        activeTurnBehavior: "steer",
        requestId: "req-promote",
      }),
    ).toMatchObject({ activeTurnBehavior: "steer" });

    expect(
      SessionInboundMessageSchema.safeParse({
        type: "agent.queue.promote.request",
        agentId: "agent-1",
        messageId: "msg-1",
        activeTurnBehavior: "queue",
        requestId: "req-promote",
      }).success,
    ).toBe(false);

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.queue.promote.response",
        payload: {
          requestId: "req-promote",
          agentId: "agent-1",
          messageId: "msg-1",
          promoted: true,
          reason: null,
          error: null,
        },
      }),
    ).toMatchObject({ payload: { promoted: true } });
  });

  test("accepts synced queue updates and excludes agent.queue.update from session events", () => {
    expect(AgentQueueResource.prefix).toBe("agent.queue");
    for (const payload of [
      { agentId: "agent-1", generation: "gen-1", seq: 1, data: { held: false, items: [] } },
      {
        subscriptionId: "sub-1",
        agentId: "agent-1",
        generation: "gen-1",
        seq: 2,
        data: { held: true, items: [USER_ITEM] },
      },
    ]) {
      expect(
        SessionOutboundMessageSchema.parse({ type: "agent.queue.update", payload }),
      ).toMatchObject({ payload });
    }

    expect(SessionEventSubscriptionSchema.safeParse("agent.queue.update").success).toBe(false);
  });

  test("keeps send_agent_message_response.messageId and server_info.features.agentMessageQueue optional", () => {
    expect(
      SendAgentMessageResponseMessageSchema.parse({
        type: "send_agent_message_response",
        payload: {
          requestId: "req-1",
          agentId: "agent-1",
          accepted: true,
          deliveryStatus: "queued",
          messageId: "msg-1",
          error: null,
        },
      }).payload.messageId,
    ).toBe("msg-1");

    expect(
      SendAgentMessageResponseMessageSchema.parse({
        type: "send_agent_message_response",
        payload: {
          requestId: "req-1",
          agentId: "agent-1",
          accepted: true,
          error: null,
        },
      }).payload.messageId,
    ).toBeUndefined();

    expect(
      ServerInfoStatusPayloadSchema.parse({
        status: "server_info",
        serverId: "server-1",
        features: {},
      }).features?.agentMessageQueue,
    ).toBeUndefined();
  });
});

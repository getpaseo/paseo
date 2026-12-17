import { describe, expect, test } from "vitest";

import {
  AgentQueueCollection,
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
      { kind: "system", label: "load-watch" },
    ]) {
      expect(QueuedMessageSenderSchema.parse(sender)).toEqual(sender);
    }

    expect(QueuedAgentMessagePayloadSchema.parse(USER_ITEM)).toEqual(USER_ITEM);
    expect(QueuedAgentMessagePayloadSchema.parse(AGENT_ITEM)).toEqual(AGENT_ITEM);
  });

  test("accepts queue sync, withdraw, and promote requests and responses", () => {
    expect(
      SessionInboundMessageSchema.parse({
        type: "agent.queue.sync.request",
        requestId: "req-sync",
        args: { agentId: "agent-1" },
        subscribe: {},
        sync: { epoch: "epoch-1", afterSeq: 2 },
      }),
    ).toMatchObject({
      args: { agentId: "agent-1" },
      requestId: "req-sync",
      subscribe: {},
      sync: { epoch: "epoch-1", afterSeq: 2 },
    });
    expect(
      SessionInboundMessageSchema.safeParse({
        type: "agent.queue.sync.request",
        requestId: "req-flat",
        agentId: "agent-1",
      }).success,
    ).toBe(false);

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.queue.sync.response",
        payload: {
          requestId: "req-sync",
          subscriptionId: "sub-1",
          sync: { mode: "snapshot", epoch: "epoch-1", headSeq: 3, reason: "no_cursor" },
          snapshot: {
            items: [
              { seq: 1, value: USER_ITEM },
              { seq: 3, value: AGENT_ITEM },
            ],
            meta: { held: false },
          },
          error: null,
        },
      }),
    ).toMatchObject({
      payload: {
        sync: { mode: "snapshot", epoch: "epoch-1", headSeq: 3 },
        snapshot: { items: [{ value: USER_ITEM }, { value: AGENT_ITEM }], meta: { held: false } },
      },
    });

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.queue.sync.response",
        payload: {
          requestId: "req-changes",
          subscriptionId: "sub-1",
          sync: { mode: "changes", epoch: "epoch-1", headSeq: 5 },
          delta: { upserts: [], removals: [{ id: "msg-1", seq: 5 }] },
          error: null,
        },
      }),
    ).toMatchObject({
      payload: { delta: { upserts: [], removals: [{ id: "msg-1", seq: 5 }] }, error: null },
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
    expect(AgentQueueCollection).toMatchObject({
      kind: "collection",
      prefix: "agent.queue",
      requestType: "agent.queue.sync.request",
      responseType: "agent.queue.sync.response",
      updateType: "agent.queue.update",
    });
    expect(AgentQueueCollection.key({ agentId: "agent-1" })).toBe("agent-1");
    expect(AgentQueueCollection.itemId(USER_ITEM)).toBe("msg-1");
    expect(AgentQueueCollection.compare?.(AGENT_ITEM, USER_ITEM)).toBeGreaterThan(0);

    for (const payload of [
      {
        epoch: "epoch-1",
        prevSeq: 0,
        seq: 1,
        event: { upserts: [{ seq: 1, value: USER_ITEM }], removals: [] },
      },
      {
        subscriptionId: "sub-1",
        epoch: "epoch-1",
        prevSeq: 1,
        seq: 2,
        event: { upserts: [], removals: [{ id: "msg-1", seq: 2 }], meta: { held: true } },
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

  test("accepts optional soft-steer delivery class, wait, origin transport, and queue readiness metadata", () => {
    const readiness = {
      isRunning: true,
      isCompacting: false,
      canSteer: true,
      pendingPermissionsCount: 0,
      turnStartedAt: "2026-11-30T08:00:00.000Z",
      nosteerUntil: null,
      steerBlockedReason: null,
    };
    const softSteerItem = {
      ...AGENT_ITEM,
      deliveryClass: 1 as const,
      maxQueueWaitMs: 120_000,
      steerEligibleAt: "2026-11-30T08:02:01.000Z",
      originTransport: "local" as const,
    };

    expect(QueuedAgentMessagePayloadSchema.parse(softSteerItem)).toEqual(softSteerItem);
    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.queue.sync.response",
        payload: {
          requestId: "req-sync-readiness",
          subscriptionId: "sub-1",
          sync: { mode: "snapshot", epoch: "epoch-1", headSeq: 1, reason: "no_cursor" },
          snapshot: {
            items: [{ seq: 1, value: softSteerItem }],
            meta: { held: false, readiness },
          },
          error: null,
        },
      }),
    ).toMatchObject({
      payload: {
        snapshot: {
          items: [{ value: softSteerItem }],
          meta: { held: false, readiness },
        },
      },
    });

    expect(
      SessionInboundMessageSchema.parse({
        type: "send_agent_message_request",
        requestId: "req-send-soft-steer",
        agentId: "agent-1",
        text: "BLOCKED: need input",
        sourceAgentId: "agent-worker",
        activeTurnBehavior: "queue",
        deliveryClass: 1,
        maxQueueWaitMs: 120_000,
        originTransport: "local",
      }),
    ).toMatchObject({
      deliveryClass: 1,
      maxQueueWaitMs: 120_000,
      originTransport: "local",
    });

    expect(
      SessionInboundMessageSchema.safeParse({
        type: "send_agent_message_request",
        requestId: "req-send-invalid-class",
        agentId: "agent-1",
        text: "bad",
        deliveryClass: 4,
      }).success,
    ).toBe(false);
    expect(
      ServerInfoStatusPayloadSchema.parse({
        status: "server_info",
        serverId: "server-1",
        features: { queueReadinessApi: true },
      }).features?.queueReadinessApi,
    ).toBe(true);
    expect(
      ServerInfoStatusPayloadSchema.parse({
        status: "server_info",
        serverId: "server-1",
        features: {},
      }).features?.queueReadinessApi,
    ).toBeUndefined();
  });
});
